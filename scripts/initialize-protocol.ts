/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Run initialize_protocol once against a cluster, creating the ProtocolConfig
 * PDA that every other instruction reads.
 *
 *   yarn initialize-protocol --cluster localnet
 *   yarn initialize-protocol --cluster devnet --wallet ~/.config/solana/devnet.json
 *   yarn initialize-protocol --cluster mainnet --dry-run
 *
 * The signing wallet must be the program's **upgrade authority** — the program
 * checks this, so nobody else can claim the protocol by landing this call
 * first.
 *
 * The admin is a separate signer. By default it is the same wallet; pass
 * `--admin <keypair>` to make the protocol admin a different key from the
 * upgrade authority, which is the recommended split. The admin also becomes
 * the initial platform fee recipient.
 *
 * The admin signs because nothing can rotate the role except the admin
 * itself — an address typed wrong here would own the protocol forever. The
 * role can be handed over later with `transfer_protocol_admin` and
 * `accept_protocol_admin`.
 *
 * The instruction is built by hand (Anchor discriminator + five accounts)
 * rather than through an Anchor client, so this needs only @solana/web3.js and
 * no built IDL.
 */

import { createInterface } from "node:readline/promises";

import {
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  type ProtocolConfig,
  rpcUrlFor,
  assertProgramDeployed,
  bold,
  connect,
  decodeProtocolConfig,
  die,
  dim,
  fmtMs,
  fmtPercent,
  fmtSol,
  green,
  info,
  loadEnvFile,
  instructionDiscriminator,
  ok,
  parseCluster,
  printTxLogs,
  programDataAddress,
  protocolConfigPda,
  readAnchorToml,
  readUpgradeAuthority,
  red,
  resolveKeypair,
  resolveProgramId,
  resolveWallet,
  runMain,
  step,
  warn,
  WORKSPACE_DIR,
} from "./common";
import { currentSlot, nowIso, orNull, updateManifest } from "./deployments";

function printConfig(config: ProtocolConfig): void {
  const row = (k: string, v: string) => info(`  ${k.padEnd(26)} ${v}`);
  row("admin", config.admin.toBase58());
  row("guardian", config.guardian.equals(PublicKey.default) ? "(unset)" : config.guardian.toBase58());
  if (!config.pendingAdmin.equals(PublicKey.default)) {
    row("pending admin", `${config.pendingAdmin.toBase58()} (awaiting accept_protocol_admin)`);
  }
  row("fee recipient", config.platformFeeRecipient.toBase58());
  row("paused", String(config.pauseNonAdminOperations));
  row("rate min / default / max", [config.minRate, config.defaultRate, config.maxRate].map(fmtPercent).join(" / "));
  row("rate interval min / max", `${fmtMs(config.minRateInterval)} / ${fmtMs(config.maxRateInterval)}`);
  row("max fee", fmtPercent(config.maxFeePercentage));
}

// --- CLI ---------------------------------------------------------------------

interface Options {
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  admin?: string;
  programId?: string;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Initialize the ember_vaults ProtocolConfig on a cluster.

Usage
  yarn initialize-protocol --cluster <localnet|devnet|testnet|mainnet> [options]

Required
  -c, --cluster <name>       Target cluster. Never defaulted.
  -e, --env-file <path>      Env file to load. Default: solana/.env if it
                             exists. Real environment variables win.

Options
  -w, --wallet <path>        Signer and payer. Becomes the protocol admin and
                             the platform fee recipient, permanently for admin.
                             Default: the [provider] wallet in Anchor.toml.
  -a, --admin <path>         Keypair that becomes the protocol admin and the
                             platform fee recipient. It co-signs this
                             transaction. Default: the same wallet.
  -p, --program-id <pubkey>  Default: [programs.<cluster>] in Anchor.toml.
  -u, --url <rpc-url>        RPC endpoint. Default: the cluster's public endpoint.
      --dry-run              Run every check and print the plan, send nothing.
  -y, --yes                  Skip the confirmation prompt. Ignored on mainnet,
                             which always requires typed confirmation.
  -h, --help                 Show this help.

Examples
  yarn initialize-protocol --cluster localnet
  yarn initialize-protocol --cluster mainnet --wallet ~/keys/admin.json --dry-run

Exit codes
  0 success, or already initialized by this wallet
  1 error, aborted, or already initialized by a different admin`;

function parseArgs(argv: string[]): Options {
  let cluster: string | undefined;
  let envFile: string | undefined;
  let wallet: string | undefined;
  let admin: string | undefined;
  let programId: string | undefined;
  let url: string | undefined;
  let dryRun = false;
  let assumeYes = false;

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
      case "-a": case "--admin": admin = next(i, arg); i++; break;
      case "-p": case "--program-id": programId = next(i, arg); i++; break;
      case "-u": case "--url": url = next(i, arg); i++; break;
      case "--dry-run": dryRun = true; break;
      case "-y": case "--yes": assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }

  if (!cluster) {
    info(USAGE);
    info("");
    die("--cluster is required");
  }

  return { cluster: parseCluster(cluster as string), envFile, wallet, admin, programId, url, dryRun, assumeYes };
}

async function confirm(cluster: Cluster, admin: PublicKey, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This makes ${admin.toBase58()} the permanent mainnet protocol admin.`)));
      const reply = await rl.question(`Type ${bold("initialize mainnet")} to continue: `);
      if (reply.trim() !== "initialize mainnet") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`Initialize the protocol on ${cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

// --- main --------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { cluster } = opts;
  const rpcUrl = opts.url ?? rpcUrlFor(cluster);

  loadEnvFile(opts.envFile);

  step("Preflight");

  const anchorToml = readAnchorToml();
  const { wallet, source: walletSource } = resolveWallet(opts.wallet, anchorToml);
  ok(`wallet: ${wallet.publicKey.toBase58()}`);
  info(`       ${dim(walletSource)}`);

  // The admin defaults to the wallet. When they differ, both sign: the wallet
  // proves it is the upgrade authority, the admin proves its key exists.
  const admin =
    opts.admin === undefined && process.env["EMBER_ADMIN"] === undefined
      ? wallet
      : resolveKeypair({ flagPath: opts.admin, envName: "EMBER_ADMIN", what: "admin" }).keypair;
  const adminIsWallet = admin.publicKey.equals(wallet.publicKey);
  if (adminIsWallet) {
    ok(`admin: same as the wallet`);
  } else {
    ok(`admin: ${admin.publicKey.toBase58()}`);
    info(`       ${dim(opts.admin ?? "$EMBER_ADMIN")}`);
  }

  const programId = resolveProgramId(opts.programId, anchorToml, cluster);
  const connection = await connect(cluster, rpcUrl);
  ok(`cluster: ${cluster} (${rpcUrl}) reachable`);
  await assertProgramDeployed(connection, programId, cluster);
  ok(`program: ${programId.toBase58()} deployed`);

  // --- is this wallet the upgrade authority? ---
  //
  // The program enforces this, so checking here only turns an on-chain
  // `Unauthorized` into a readable local error before any SOL is spent.

  const upgradeAuthority = await readUpgradeAuthority(connection, programId);
  if (upgradeAuthority === null) {
    die(
      `program ${programId.toBase58()} is immutable (no upgrade authority), so it can never be\n` +
        `       initialized. Deploy a new program without --final.`,
    );
  }
  if (!upgradeAuthority.equals(wallet.publicKey)) {
    die(
      `this wallet (${wallet.publicKey.toBase58()}) is not the program's upgrade authority.\n` +
        `       The upgrade authority is ${upgradeAuthority.toBase58()}; only it can initialize.\n` +
        `       Re-run with --wallet pointing at that key.`,
    );
  }
  ok(`upgrade authority: ${upgradeAuthority.toBase58()} matches this wallet`);

  // --- already initialized? ---

  const configPda = protocolConfigPda(programId);
  const existing = await connection.getAccountInfo(configPda);
  if (existing !== null) {
    const config = decodeProtocolConfig(existing.data);
    info("");
    info(bold("  ProtocolConfig already exists"));
    info(`  ${"address".padEnd(26)} ${configPda.toBase58()}`);
    printConfig(config);
    info("");
    if (!config.admin.equals(admin.publicKey)) {
      die(
        `already initialized, and the admin is NOT ${admin.publicKey.toBase58()}.\n` +
          `       The on-chain admin is ${config.admin.toBase58()}.\n` +
          `       If you did not expect that, someone else initialized it first.`,
      );
    }
    ok("already initialized with this admin - nothing to do");
    return;
  }

  // --- plan ---

  const balance = await connection.getBalance(wallet.publicKey);

  info("");
  info(bold("  Initialization plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(26)} ${v}`);
  row("cluster", `${cluster}  (${rpcUrl})`);
  row("program id", programId.toBase58());
  row("protocol_config PDA", configPda.toBase58());
  // Both roles come from the admin signer, not the payer: `initialize_protocol`
  // sets `config.admin = ctx.accounts.admin.key()` and `platform_fee_recipient`
  // to the same. With --admin / $EMBER_ADMIN the two differ, and this is the
  // only plan --dry-run prints.
  row("admin", `${admin.publicKey.toBase58()}  (transferable, two-step)`);
  row("fee recipient", `${admin.publicKey.toBase58()}  (changeable later)`);
  if (!adminIsWallet) row("payer", `${wallet.publicKey.toBase58()}  ${dim("(fees only)")}`);
  row("payer balance", `${fmtSol(balance)} SOL`);
  info("");

  if (opts.dryRun) {
    step("Dry run - nothing sent");
    return;
  }

  await confirm(cluster, admin.publicKey, opts.assumeYes);

  // --- send ---

  step(`Initializing on ${cluster}`);

  // Account order must match `InitializeProtocol` in instructions/protocol.rs.
  // `program` + `programData` let the program verify that the signer is its
  // upgrade authority; without them the first caller after deploy would own
  // the protocol permanently.
  const programData = programDataAddress(programId);

  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: admin.publicKey, isSigner: true, isWritable: false },
      { pubkey: programId, isSigner: false, isWritable: false },
      { pubkey: programData, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: instructionDiscriminator("initialize_protocol"),
  });

  const initSlot = await currentSlot(connection);
  let signature: string;
  try {
    const signers = adminIsWallet ? [wallet] : [wallet, admin];
    signature = await sendAndConfirmTransaction(connection, new Transaction().add(ix), signers);
  } catch (e) {
    printTxLogs(e);
    if (balance === 0) {
      warn(`the wallet has no SOL. Top up with:  solana airdrop 1 ${wallet.publicKey.toBase58()} --url ${rpcUrl}`);
    }
    return die(`initialize_protocol failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const created = await connection.getAccountInfo(configPda);
  if (created === null) die("transaction confirmed but the protocol_config PDA is not on chain");
  const config = decodeProtocolConfig((created as { data: Buffer }).data);

  const recorded = updateManifest(cluster, (m) => {
    m.protocolConfig = {
      address: configPda.toBase58(),
      admin: config.admin.toBase58(),
      guardian: orNull(config.guardian),
      platformFeeRecipient: config.platformFeeRecipient.toBase58(),
      initializedAt: nowIso(),
      slot: initSlot,
    };
  });
  ok(`recorded in ${recorded.replace(`${WORKSPACE_DIR}/`, "")}`);
  if (!config.admin.equals(admin.publicKey)) {
    die(`protocol_config admin is ${config.admin.toBase58()}, expected ${admin.publicKey.toBase58()}`);
  }
  info(`  ${"address".padEnd(26)} ${configPda.toBase58()}`);
  printConfig(config);

  info("");
  info(`${green(bold("  Initialized"))} protocol on ${cluster}`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) {
    info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
  }
}

runMain(main);
