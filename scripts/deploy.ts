/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Deploy the ember_vaults program to localnet, devnet, testnet or mainnet.
 *
 *   yarn deploy --cluster localnet
 *   yarn deploy --cluster devnet --wallet ~/.config/solana/devnet.json
 *   yarn deploy --cluster mainnet --dry-run
 *
 * `--cluster` is required and never inferred. The Solana CLI's own default
 * comes from ~/.config/solana/cli/config.yml, which on a developer machine is
 * frequently mainnet-beta; nothing here reads it, so a forgotten flag is an
 * error rather than a production deploy.
 *
 * Chain state is read over JSON-RPC rather than by scraping `solana program
 * show`, so the upgrade-authority check below is a real account read. Only the
 * build and the deploy itself shell out to the Anchor CLI.
 *
 * The program id is `declare_id!`. The program keypair is needed only for the
 * first deploy to a cluster; upgrades are authorised by the upgrade authority
 * alone, so anyone holding that key can build and upgrade from a fresh clone.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";

import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  PROGRAM_NAME,
  rpcUrlFor,
  WORKSPACE_DIR,
  bold,
  die,
  dim,
  expandTilde,
  fmtSol,
  green,
  info,
  loadEnvFile,
  loadKeypair,
  ok,
  parseCluster,
  programDataAddress,
  readAnchorToml,
  resolveWallet,
  red,
  runMain,
  step,
  warn,
  withKeypairFile,
} from "./common";
import { MIN_EXTEND_BYTES, VERIFIABLE_ARCH, VERIFIABLE_IMAGE } from "./verifiable";
import { nowIso, readManifest, updateManifest } from "./deployments";
import {
  compareIdls,
  dirtyProgramSources,
  headCommit,
  idlAtRef,
  printFindings,
  readIdl,
  resolveCommit,
} from "./upgrade-compat";

const LIB_RS = join(WORKSPACE_DIR, "programs", "ember-vaults", "src", "lib.rs");
const SO_PATH = join(WORKSPACE_DIR, "target", "deploy", `${PROGRAM_NAME}.so`);

const IDL_PATH = join(WORKSPACE_DIR, "target", "idl", `${PROGRAM_NAME}.json`);
const DEFAULT_PROGRAM_KEYPAIR = join(
  WORKSPACE_DIR,
  "target",
  "deploy",
  `${PROGRAM_NAME}-keypair.json`,
);

/** The upgradeable loader owns every deployed program account. */
const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

/** Bytes of ProgramData before the binary: tag, last-deployed slot, authority. */
const PROGRAMDATA_HEADER = 45;

// --- CLI ---------------------------------------------------------------------

interface Options {
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  programKeypair?: string;
  skipBuild: boolean;
  noVerifiable: boolean;
  noIdl: boolean;
  dryRun: boolean;
  assumeYes: boolean;
  allowNewProgramId: boolean;
  upgradeBase?: string;
  accept: string[];
  skipUpgradeCheck: boolean;
  allowDirty: boolean;
}

const USAGE = `Deploy the ember_vaults Solana program.

Usage
  yarn deploy --cluster <localnet|devnet|testnet|mainnet> [options]

Required
  -c, --cluster <name>       Target cluster. Never defaulted: the Solana CLI's
                             own default is often mainnet-beta, so this script
                             refuses to guess.
  -e, --env-file <path>      Env file to load. Default: solana/.env if it
                             exists. Real environment variables win.

Options
  -w, --wallet <path>        Payer / upgrade authority keypair.
                             Default: the [provider] wallet in Anchor.toml.
  -k, --program-keypair <p>  Program keypair. Needed only for a first deploy;
                             upgrades ignore it.
                             Default: target/deploy/${PROGRAM_NAME}-keypair.json
      --skip-build           Deploy the existing .so without rebuilding.
      --no-verifiable        Build with the local toolchain instead of the
                             pinned container. Faster, but the result cannot
                             be verified by anyone else. Localnet always does
                             this.
      --no-idl               Skip publishing the IDL on-chain.
      --dry-run              Run every check and print the plan, deploy nothing.
  -y, --yes                  Skip the confirmation prompt. Ignored on mainnet,
                             which always requires typed confirmation.
      --allow-new-program-id Permit generating a program keypair if none
                             exists. Changes the program id, so it is off by
                             default and never allowed on mainnet.

Upgrade compatibility (upgrades only; see yarn check-upgrade)
      --upgrade-base <ref>   Commit to compare against. Default: the commit
                             deployments/<cluster>.json records as deployed.
      --accept <id>          Acknowledge a deliberate breaking finding.
                             Repeatable.
      --skip-upgrade-check   Upgrade without checking. Never on mainnet.
      --allow-dirty          Deploy with uncommitted program sources, making the
                             build unverifiable. Never on mainnet.
  -h, --help                 Show this help.

Examples
  # local validator, in another terminal: solana-test-validator
  yarn deploy --cluster localnet

  # devnet with a dedicated wallet
  yarn deploy --cluster devnet --wallet ~/.config/solana/devnet.json

  # see exactly what a mainnet deploy would do, without doing it
  yarn deploy --cluster mainnet --dry-run

Exit codes
  0 success    1 error or aborted by the operator`;

function parseArgs(argv: string[]): Options {
  let cluster: string | undefined;
  let envFile: string | undefined;
  let wallet: string | undefined;
  let programKeypair: string | undefined;
  let skipBuild = false;
  let noVerifiable = false;
  let noIdl = false;
  let dryRun = false;
  let assumeYes = false;
  let allowNewProgramId = false;
  let upgradeBase: string | undefined;
  const accept: string[] = [];
  let skipUpgradeCheck = false;
  let allowDirty = false;

  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c": case "--cluster": cluster = next(i, arg); i++; break;
      case "-e": case "--env-file": envFile = next(i, arg); i++; break;
      case "-w": case "--wallet": wallet = next(i, arg); i++; break;
      case "-k": case "--program-keypair": programKeypair = next(i, arg); i++; break;
      case "--skip-build": skipBuild = true; break;
      case "--no-verifiable": noVerifiable = true; break;
      case "--no-idl": noIdl = true; break;
      case "--dry-run": dryRun = true; break;
      case "-y": case "--yes": assumeYes = true; break;
      case "--allow-new-program-id": allowNewProgramId = true; break;
      case "--upgrade-base": upgradeBase = next(i, arg); i++; break;
      case "--accept": accept.push(next(i, arg)); i++; break;
      case "--skip-upgrade-check": skipUpgradeCheck = true; break;
      case "--allow-dirty": allowDirty = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }

  if (!cluster) {
    info(USAGE);
    info("");
    die("--cluster is required");
  }

  return {
    cluster: parseCluster(cluster as string),
    envFile,
    wallet,
    programKeypair,
    skipBuild,
    noVerifiable,
    noIdl,
    dryRun,
    assumeYes,
    allowNewProgramId,
    upgradeBase,
    accept,
    skipUpgradeCheck,
    allowDirty,
  };
}

// --- small utilities ---------------------------------------------------------

function run(cmd: string, args: string[], cwd = WORKSPACE_DIR): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.error) die(`failed to run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) die(`${cmd} ${args.join(" ")} exited with code ${r.status}`);
}

/**
 * A verifiable build is a Docker build, and Docker Desktop installs its CLI
 * outside the default PATH on macOS, so "not found" here usually means the
 * shell cannot see it rather than that it is missing.
 */
function requireDocker(): void {
  if (capture("solana-verify", ["--version"]) === null) {
    die(
      "a verifiable build needs solana-verify, which is not on PATH.\n" +
        "       Install it with:  cargo install solana-verify --locked\n" +
        "       Or pass --no-verifiable to build locally (not reproducible).",
    );
  }
  if (capture("docker", ["version", "--format", "{{.Server.Version}}"]) !== null) return;
  die(
    "a verifiable build needs Docker, and `docker version` did not answer.\n" +
      "       Start Docker Desktop, or add its CLI to PATH:\n" +
      '         export PATH="$HOME/.docker/bin:$PATH"\n' +
      "       To build without it, pass --no-verifiable (the bytecode is then\n" +
      "       not reproducible, so it cannot be verified).",
  );
}

function capture(cmd: string, args: string[]): string | null {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim();
}

/**
 * Upgrade authority, read straight off the chain.
 *
 * A deployed program is two accounts. The Program account holds the address of
 * its ProgramData account, which holds the authority. Both are bincode enums
 * from the upgradeable loader, with a 4-byte little-endian discriminant:
 *
 *   Program      { tag 2, programdata_address: Pubkey }
 *   ProgramData  { tag 3, slot: u64, upgrade_authority: Option<Pubkey> }
 *
 * Returns `null` for `deployed` when the program is not on this cluster yet,
 * and a `null` authority when the program has been made immutable.
 */
async function readProgramState(
  connection: Connection,
  programId: PublicKey,
): Promise<{
  deployed: boolean;
  authority: PublicKey | null;
  immutable: boolean;
  /** `lastDeployedSlot` from ProgramData: it advances on every upload. */
  slot: number;
  /** Largest binary ProgramData can hold without `solana program extend`. */
  capacity: number;
  /** Lamports held by ProgramData, for pricing an extension. */
  programDataLamports: number;
}> {
  const program = await connection.getAccountInfo(programId);
  if (program === null) {
    return { deployed: false, authority: null, immutable: false, slot: 0, capacity: 0, programDataLamports: 0 };
  }

  if (!program.owner.equals(BPF_UPGRADEABLE_LOADER)) {
    die(
      `${programId.toBase58()} exists but is owned by ${program.owner.toBase58()}, ` +
        `not the upgradeable loader. It cannot be upgraded.`,
    );
  }
  if (program.data.length < 36 || program.data.readUInt32LE(0) !== 2) {
    die(`${programId.toBase58()} is not a Program account`);
  }

  const programDataAddress = new PublicKey(program.data.subarray(4, 36));
  const programData = await connection.getAccountInfo(programDataAddress);
  if (programData === null) die(`ProgramData account ${programDataAddress.toBase58()} is missing`);

  const data = (programData as { data: Buffer }).data;
  if (data.length < 13 || data.readUInt32LE(0) !== 3) {
    die(`${programDataAddress.toBase58()} is not a ProgramData account`);
  }

  // ProgramData is: tag u32 | last_deployed_slot u64 | Option<Pubkey> authority,
  // a 45-byte header, then the binary padded to the account's length.
  const slot = Number(data.readBigUInt64LE(4));
  const capacity = data.length - PROGRAMDATA_HEADER;
  const programDataLamports = (programData as { lamports: number }).lamports;

  // Byte 12 is the Option tag for the authority; 0 means the program is final.
  const hasAuthority = data.readUInt8(12) === 1;
  if (!hasAuthority) return { deployed: true, authority: null, immutable: true, slot, capacity, programDataLamports };

  return {
    deployed: true,
    authority: new PublicKey(data.subarray(13, 45)),
    immutable: false,
    slot,
    capacity,
    programDataLamports,
  };
}

async function confirm(cluster: Cluster, mode: string, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      // Typed confirmation always, even with --yes: this spends real SOL and
      // publishes code that real funds will flow through.
      info(red(bold("This deploys to MAINNET and spends real SOL.")));
      const reply = await rl.question(`Type ${bold("deploy to mainnet")} to continue: `);
      if (reply.trim() !== "deploy to mainnet") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`Proceed with ${mode} on ${cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

// --- main --------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { cluster } = opts;
  const rpcUrl = rpcUrlFor(cluster);
  const isMainnet = cluster === "mainnet";

  loadEnvFile(opts.envFile);

  step("Preflight");

  for (const bin of ["anchor", "solana-keygen"]) {
    if (capture(bin, ["--version"]) === null) die(`'${bin}' not found on PATH`);
  }
  ok(`toolchain: anchor ${capture("anchor", ["--version"])?.split(" ")[1] ?? "?"}`);

  if (!existsSync(LIB_RS)) die(`lib.rs not found at ${LIB_RS}`);
  const anchorToml = readAnchorToml();

  // Wallet: explicit flag, else $EMBER_WALLET, else Anchor.toml's [provider].
  // The Solana CLI default is deliberately not consulted.
  const { wallet, walletPath, source: walletSource } = resolveWallet(opts.wallet, anchorToml);
  ok(`wallet: ${wallet.publicKey.toBase58()}`);
  info(`       ${dim(walletSource)}`);

  // The program id is declare_id!, which is compiled into the binary.
  // Anchor.toml must agree, or anchor and the other scripts target a
  // different address than the binary expects.
  const declaredId = /declare_id!\("([^"]+)"\)/.exec(readFileSync(LIB_RS, "utf8"))?.[1];
  if (!declaredId) die(`could not read declare_id! from ${LIB_RS}`);
  const programId = new PublicKey(declaredId as string);

  const tomlId = anchorToml.programs?.[cluster]?.[PROGRAM_NAME];
  if (!tomlId) {
    die(
      `Anchor.toml has no [programs.${cluster}] entry for ${PROGRAM_NAME}.\n` +
        `       Add:  [programs.${cluster}]\n` +
        `             ${PROGRAM_NAME} = "${programId.toBase58()}"`,
    );
  }
  if (tomlId !== programId.toBase58()) {
    die(`Anchor.toml [programs.${cluster}] says ${tomlId} but declare_id! is ${programId.toBase58()}`);
  }
  ok(`program id: ${programId.toBase58()} (declare_id! and Anchor.toml agree)`);

  // The commit this deploy builds from. Recorded in the manifest, so the next
  // upgrade knows exactly what it is replacing and can check compatibility.
  const commit = headCommit();
  const short = (c: string) => c.slice(0, 7);
  const dirty = dirtyProgramSources();
  if (dirty.length) {
    const files = dirty.map((f) => `         ${f}`).join("\n");
    // Localnet is exempt on purpose: `tests/run.ts` repoints `declare_id!` and
    // Anchor.toml at a throwaway keypair before every run, so the suite always
    // deploys from a tree this check would call dirty.
    if (cluster !== "localnet" && !opts.dryRun && !(opts.allowDirty && !isMainnet)) {
      die(
        `program sources have uncommitted changes:\n${files}\n` +
          `       Commit them first. The manifest records the commit a binary was\n` +
          `       built from, and a dirty tree has no commit that reproduces it:\n` +
          `       nobody, including us later, can rebuild that bytecode or verify\n` +
          `       it against source.` +
          (isMainnet ? "" : "\n       --allow-dirty overrides this off mainnet."),
      );
    }
    warn(`program sources have uncommitted changes, so commit ${short(commit)} is only approximately what gets deployed:\n${files}`);
    if (opts.allowDirty) warn("--allow-dirty: this deploy will not be verifiable against any commit");
  } else {
    ok(`source: commit ${short(commit)}`);
  }
  if (opts.skipUpgradeCheck && isMainnet) die("--skip-upgrade-check is not allowed on mainnet");
  if (opts.allowDirty && isMainnet) die("--allow-dirty is not allowed on mainnet");

  // Reachability, checked before the build so "forgot to start the validator"
  // fails in a second rather than after a full compile.
  const connection = new Connection(rpcUrl, "confirmed");
  try {
    await connection.getVersion();
  } catch (e) {
    if (cluster === "localnet") {
      die(
        `no local validator responding at ${rpcUrl}\n` +
          `       Start one in another terminal:  solana-test-validator`,
      );
    }
    die(`cannot reach ${cluster} at ${rpcUrl}: ${(e as Error).message}`);
  }
  ok(`cluster: ${cluster} (${rpcUrl}) reachable`);

  // --- plan ---

  step("Checking on-chain state");

  const state = await readProgramState(connection, programId);
  const mode = state.deployed ? "upgrade" : "initial deploy";

  if (state.deployed) {
    ok("program already deployed - this will be an UPGRADE");
    if (state.immutable) {
      die(
        `${programId.toBase58()} was deployed as final and has no upgrade authority.\n` +
          `       It can never be upgraded; deploy under a new program id.`,
      );
    }
    if (state.authority && !state.authority.equals(wallet.publicKey)) {
      die(
        `upgrade authority is ${state.authority.toBase58()} but the wallet is ` +
          `${wallet.publicKey.toBase58()}.\n` +
          `       Deploy with the authority's keypair via --wallet, or the upgrade is rejected.`,
      );
    }
  } else {
    ok(`program not yet on ${cluster} - this will be an INITIAL deploy`);
  }

  // The program keypair is only needed to create the program: its signature
  // claims the address. An upgrade is authorised by the upgrade authority
  // alone, so it deploys by id and needs no program keypair at all. Resolved
  // here, before the build, so a missing key still fails fast.
  const programKeypairPath = expandTilde(opts.programKeypair ?? DEFAULT_PROGRAM_KEYPAIR);
  if (state.deployed) {
    if (existsSync(programKeypairPath)) {
      const local = loadKeypair(programKeypairPath).publicKey;
      if (!local.equals(programId)) {
        warn(
          `ignoring ${programKeypairPath}: it is for ${local.toBase58()}, not ${programId.toBase58()}.\n` +
            `         Upgrades don't need the program keypair, so this is harmless here.`,
        );
      }
    }
  } else {
    if (!existsSync(programKeypairPath)) {
      if (isMainnet) {
        die(
          `program keypair not found: ${programKeypairPath}\n` +
            `       A first deploy needs the keypair for ${programId.toBase58()}.\n` +
            `       Refusing to generate one for mainnet. Restore the real keypair first.`,
        );
      }
      if (!opts.allowNewProgramId) {
        die(
          `program keypair not found: ${programKeypairPath}\n` +
            `       A first deploy needs the keypair for ${programId.toBase58()}. It lives\n` +
            `       under target/, which is gitignored, so a clean checkout will not have\n` +
            `       it. Restore it from your key store, or pass --allow-new-program-id to\n` +
            `       generate a fresh one (this changes the program id and requires\n` +
            `       updating declare_id! and Anchor.toml).`,
        );
      }
      warn("generating a new program keypair - this creates a NEW program id");
      mkdirSync(dirname(programKeypairPath), { recursive: true });
      run("solana-keygen", [
        "new", "--no-bip39-passphrase", "--silent", "--outfile", programKeypairPath,
      ]);
    }
    const keypairId = loadKeypair(programKeypairPath).publicKey;
    if (!keypairId.equals(programId)) {
      die(
        `program id mismatch.\n` +
          `       keypair     ${keypairId.toBase58()}  (${programKeypairPath})\n` +
          `       declare_id! ${programId.toBase58()}\n\n` +
          `       A first deploy creates the program at the keypair's address, but the\n` +
          `       binary only accepts calls at declare_id!. Either restore the keypair\n` +
          `       for ${programId.toBase58()}, or, to deploy under a new id, set\n` +
          `       declare_id! and every [programs.*] entry in Anchor.toml to\n` +
          `       ${keypairId.toBase58()} and rerun.`,
      );
    }
    ok(`program keypair: ${programKeypairPath}`);
  }

  // --- build ---

  if (opts.skipBuild) {
    if (!existsSync(SO_PATH)) die(`--skip-build given but ${SO_PATH} does not exist`);
    warn(`skipping build, deploying the existing ${PROGRAM_NAME}.so`);
  } else {
    // A local build is only reproducible on the machine that ran it: the
    // compiler version is an input to the bytecode, so anyone checking the
    // program against its source gets a different hash and the program reads
    // as unverified. Off localnet the deployed .so comes out of a container.
    const verifiable = cluster !== "localnet" && !opts.noVerifiable;
    if (!verifiable && cluster !== "localnet") {
      warn(
        "--no-verifiable: building with the local toolchain.\n" +
          "         The deployed bytecode will not be reproducible, so\n" +
          "         solana-verify cannot confirm it against the source.",
      );
    }

    step("Building");
    // --ignore-keys: anchor otherwise refuses to build unless
    // target/deploy/<name>-keypair.json matches declare_id!. That file is
    // gitignored and only the key holder has the real one, so without this a
    // fresh clone could never build. The id check that matters is done above.
    run("anchor", ["build", "--ignore-keys"]);

    if (verifiable) {
      // `anchor build --verifiable` is not the same build: it uses its own
      // image, so its output would not match what solana-verify reproduces.
      // The deployed artifact has to come from the tool that will later check
      // it, so solana-verify builds the .so and overwrites anchor's. The IDL
      // anchor just produced is kept - it is not part of the bytecode.
      requireDocker();
      step(`Rebuilding the binary in ${VERIFIABLE_IMAGE}`);
      run("solana-verify", [
        "build",
        "--library-name", PROGRAM_NAME,
        "--base-image", VERIFIABLE_IMAGE,
        "--arch", VERIFIABLE_ARCH,
      ]);
    }
    ok("built");
  }
  if (!existsSync(SO_PATH)) die(`build produced no ${SO_PATH}`);
  const soBytes = readFileSync(SO_PATH).length;

  // --- upgrade compatibility ---
  //
  // The runtime will happily install code that can't read the accounts the
  // old code wrote. Compare the deployed commit's IDL with the one just built
  // and stop here, before anything is confirmed or spent, if it would break.

  let upgradeCheck = "n/a (initial deploy)";
  if (state.deployed) {
    if (opts.skipUpgradeCheck) {
      warn("skipping the upgrade compatibility check (--skip-upgrade-check)");
      upgradeCheck = "skipped";
    } else {
      const recorded = readManifest(cluster).program;
      const recordedCommit = recorded?.programId === programId.toBase58() ? recorded.gitCommit : undefined;
      const baseRef = opts.upgradeBase ?? recordedCommit;
      if (!baseRef) {
        die(
          `can't check upgrade compatibility: deployments/${cluster}.json doesn't record\n` +
            `       which commit is deployed (it predates commit recording). Pass\n` +
            `       --upgrade-base <the commit deployed on ${cluster}>` +
            (isMainnet ? "." : ",\n       or --skip-upgrade-check."),
        );
      }
      const base = resolveCommit(baseRef as string);
      step(`Checking upgrade compatibility with ${short(base)}${opts.upgradeBase ? "" : " (recorded as deployed)"}`);
      if (!opts.upgradeBase && recorded?.gitDirty) {
        warn(`that build had uncommitted changes, so ${short(base)} is only approximately what is deployed`);
      }
      if (base === commit && !dirty.length) {
        ok("same commit as deployed - nothing to compare");
        upgradeCheck = "same commit as deployed";
      } else {
        if (opts.skipBuild) warn(`--skip-build: comparing against target/idl as it is, which may not match the .so`);
        const baseIdl = idlAtRef(base);
        if (baseIdl === null) {
          ok(`${short(base)} carries no program - nothing to compare`);
          upgradeCheck = `no program at ${short(base)}`;
        } else {
          const findings = compareIdls(baseIdl, readIdl(IDL_PATH));
          const failing = printFindings(findings, opts.accept);
          info("");
          if (failing) {
            die(
              `${failing} finding(s) would break this upgrade, so nothing was deployed.\n` +
                `       Fix them, or acknowledge deliberate ones with --accept <id>.`,
            );
          }
          ok(`compatible with ${short(base)}`);
          upgradeCheck = `passed against ${short(base)}`;
        }
      }
    }
  }

  // Costs. Every upload first writes the binary into a buffer account, whose
  // rent is refunded to the payer once the deploy or upgrade completes. A
  // first deploy also funds ProgramData, permanently. An upgrade costs nothing
  // permanent unless the binary outgrew ProgramData, which is then extended:
  // `anchor program upgrade` does not do that itself and fails with
  // "ProgramData account not large enough".
  const shortBy = state.deployed ? Math.max(0, soBytes - state.capacity) : 0;
  // The loader refuses a smaller growth than this, so an upgrade that overruns
  // by less still extends by the minimum - and pays rent on the whole of it.
  const extendBytes = shortBy > 0 ? Math.max(shortBy, MIN_EXTEND_BYTES) : 0;
  const finalBytes = state.deployed ? state.capacity + extendBytes : soBytes;
  const rentLamports = await connection.getMinimumBalanceForRentExemption(
    PROGRAMDATA_HEADER + finalBytes,
  );
  const balanceLamports = await connection.getBalance(wallet.publicKey);
  // The buffer holding the upload is rented at the binary's own size, and
  // refunded when the upgrade completes.
  const bufferLamports = await connection.getMinimumBalanceForRentExemption(
    PROGRAMDATA_HEADER + soBytes,
  );
  const extendLamports = extendBytes > 0 ? Math.max(0, rentLamports - state.programDataLamports) : 0;
  const feeAllowance = 0.01 * LAMPORTS_PER_SOL;
  const neededLamports = state.deployed
    ? bufferLamports + extendLamports + feeAllowance
    : rentLamports + bufferLamports + feeAllowance;

  // Anchor skips IDL publication on localnet regardless of the flag.
  const idlPlanned = !opts.noIdl && cluster !== "localnet";

  info("");
  info(bold("  Deployment plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(20)} ${v}`);
  row("cluster", `${cluster}  (${rpcUrl})`);
  row("mode", mode);
  row("program id", programId.toBase58());
  row("binary", `${soBytes.toLocaleString("en-US")} bytes`);
  row("source", `${short(commit)}${dirty.length ? "  (+ uncommitted changes)" : ""}`);
  row("upgrade check", upgradeCheck);
  row("payer", wallet.publicKey.toBase58());
  row("balance", `${fmtSol(balanceLamports)} SOL`);
  if (state.deployed) {
    row("upload buffer", `${fmtSol(rentLamports)} SOL  (refunded when the upgrade completes)`);
    row(
      "extend program",
      extendBytes > 0
        ? `+${extendBytes.toLocaleString("en-US")} bytes, ${fmtSol(extendLamports)} SOL  (permanent)`
        : `not needed (fits ${state.capacity.toLocaleString("en-US")} bytes)`,
    );
  } else {
    row("program rent", `${fmtSol(rentLamports)} SOL  (permanent)`);
    row("upload buffer", `${fmtSol(rentLamports)} SOL  (refunded when the deploy completes)`);
  }
  row(
    "upgrade auth",
    state.deployed
      ? (state.authority?.toBase58() ?? "none (immutable)")
      : `${wallet.publicKey.toBase58()}  (set by this deploy)`,
  );
  row("publish IDL", idlPlanned ? "yes" : cluster === "localnet" ? "no (localnet)" : "no");
  info("");

  if (balanceLamports < neededLamports) {
    warn(`balance ${fmtSol(balanceLamports)} SOL may be below the ~${fmtSol(neededLamports)} SOL this needs`);
    if (cluster === "devnet" || cluster === "localnet") {
      info(`       top up with:  solana airdrop 2 ${wallet.publicKey.toBase58()} --url ${rpcUrl}`);
    }
  }

  if (opts.dryRun) {
    step("Dry run - nothing deployed");
    return;
  }

  await confirm(cluster, mode, opts.assumeYes);

  // --- deploy ---

  step(`Deploying to ${cluster}`);

  // `anchor deploy` takes a path, not a key. When the wallet came from the
  // environment there is no file, so write one to a private temp file for the
  // subprocess and remove it afterwards, whatever happens.
  const temporaryWallet = walletPath === null ? withKeypairFile(wallet, "wallet") : null;
  const walletFileForAnchor = walletPath ?? (temporaryWallet as { path: string }).path;

  const provider = ["--provider.cluster", cluster, "--provider.wallet", walletFileForAnchor];

  // A first deploy signs with the program keypair to claim the address, and
  // `anchor program deploy` publishes the IDL with it. An upgrade targets the
  // existing program by id with `anchor program upgrade`, which needs no
  // program keypair but also skips the IDL, so that is upgraded as a second
  // step. (`anchor program deploy --program-id` would still demand the keypair.)
  const commands: [string, string[]][] = state.deployed
    ? [
        ...(extendBytes > 0
          ? [["solana", [
              "program", "extend", programId.toBase58(), String(extendBytes),
              "--url", rpcUrl, "--keypair", walletFileForAnchor,
            ]] as [string, string[]]]
          : []),
        ["anchor", ["program", "upgrade", programId.toBase58(), "--program-filepath", SO_PATH, ...provider]],
        ...(idlPlanned
          ? [["anchor", ["idl", "upgrade", programId.toBase58(), "--filepath", IDL_PATH, ...provider]] as [string, string[]]]
          : []),
      ]
    : [
        ["anchor", [
          "program", "deploy", "--program-name", PROGRAM_NAME,
          "--program-keypair", programKeypairPath, ...provider,
          ...(opts.noIdl ? ["--no-idl"] : []),
        ]],
      ];

  // `anchor deploy` uploads the binary and then, unless --no-idl, publishes
  // the IDL in a separate transaction. The second failing does not undo the
  // first — the program is on chain and paid for. Judge the two separately by
  // reading the chain back, rather than trusting the exit code: anything that
  // fails after the upload would otherwise look like a total failure and skip
  // recording a deploy that really happened.
  let deployError: unknown = null;
  try {
    for (const [cmd, args] of commands) run(cmd, args);
  } catch (e) {
    deployError = e;
  } finally {
    temporaryWallet?.cleanup();
  }

  step("Verifying");
  const after = await readProgramState(connection, programId);

  // The upload landed if the program is now on chain (initial), or if its
  // last-deployed slot advanced (upgrade).
  const uploaded = after.deployed && (mode === "initial deploy" || after.slot > state.slot);
  if (!uploaded) {
    // A failure after the binary was written leaves the upload buffer behind,
    // still holding its rent. It is not lost, but nothing reclaims it unless
    // someone closes it.
    warn(
      `nothing was deployed, but an upload buffer may be left holding about ${fmtSol(rentLamports)} SOL.\n` +
        `         List and reclaim it with:\n` +
        `           solana program show --buffers --buffer-authority ${wallet.publicKey.toBase58()} --url ${rpcUrl}\n` +
        `           solana program close <BUFFER_ADDRESS> --url ${rpcUrl} --keypair <wallet>`,
    );
    if (deployError !== null) throw deployError;
    die("deploy reported success but the program account is not on chain");
  }
  if (deployError !== null) {
    warn("the binary is deployed, but a later step failed — usually the IDL publish.");
    warn(`retry just that step with:`);
    info(
      `         anchor idl ${mode === "initial deploy" ? "init" : "upgrade"} ${programId.toBase58()} \\\n` +
        `           --filepath target/idl/${PROGRAM_NAME}.json --provider.cluster ${cluster}`,
    );
    info("       Nothing else reads the on-chain IDL, so the rest of the sequence works without it.");
  }
  info(`  program id    ${programId.toBase58()}`);
  info(`  upgrade auth  ${after.authority?.toBase58() ?? "none (immutable)"}`);
  info(`  binary        ${soBytes.toLocaleString("en-US")} bytes`);

  // Record it. `deployedAt`/`deploySlot` are written once and never rewritten:
  // the listener backfills from the first deploy, so an upgrade must not move
  // its START_SLOT. Upgrades land in the `lastUpgraded*` fields instead.
  //
  // Only carried over when the program id is unchanged. A new id is a new
  // program with its own history, and inheriting the old one's first-deploy
  // slot would point the listener at a slot before this program existed.
  // ProgramData's `lastDeployedSlot`, not the wall-clock slot. `currentSlot`
  // is read after the upload confirms, which lands tens of slots later - 62 on
  // testnet, 89 on devnet - and `deploySlot` is documented as where an indexer
  // backfills from. Starting there would skip the deploy itself.
  const slot = after.slot;
  const manifest = updateManifest(cluster, (m) => {
    const existing = m.program?.programId === programId.toBase58() ? m.program : undefined;
    m.program = {
      programId: programId.toBase58(),
      programDataAddress: programDataAddress(programId).toBase58(),
      upgradeAuthority: after.authority?.toBase58() ?? null,
      programSize: soBytes,
      deployedAt: existing?.deployedAt ?? nowIso(),
      deploySlot: existing?.deploySlot ?? slot,
      ...(existing ? { lastUpgradedAt: nowIso(), lastUpgradeSlot: slot } : {}),
      gitCommit: commit,
      ...(dirty.length ? { gitDirty: true } : {}),
    };
  });
  ok(`recorded in ${manifest.replace(WORKSPACE_DIR + "/", "")}`);

  info("");
  info(`${green(bold("  Deployed"))} ${programId.toBase58()} to ${cluster}`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) {
    info(`  https://explorer.solana.com/address/${programId.toBase58()}${suffix}`);
  }

  if (mode === "initial deploy") {
    info(`
  Next: the program is deployed but has no ProtocolConfig yet. Nothing else
  works until initialize_protocol runs once against this cluster:

    yarn initialize-protocol --cluster ${cluster}`);
  }
  info(`
  Upgrades need only the upgrade authority, not the program keypair. Keep the
  upgrade authority's key safe: losing it means this program can never be
  upgraded again.`);
}

runMain(main);
