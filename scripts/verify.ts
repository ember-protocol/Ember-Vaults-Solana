/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The verified-build side of a deployment: size the program account for a
 * container-built binary, prove the deployed bytes are the ones that were
 * built, and record and submit the claim that they came from a commit.
 *
 *   yarn verify status  --cluster mainnet
 *   yarn verify check   --cluster mainnet
 *   yarn verify extend  --cluster mainnet
 *   yarn verify record  --cluster mainnet --commit <mirror sha>
 *   yarn verify submit  --cluster mainnet
 *
 * `yarn deploy` already builds in VERIFIABLE_IMAGE. What it cannot do is the
 * part that happens around it, and the part that goes wrong:
 *
 *   - A container build is larger than a local one, and a program account has
 *     no room to spare after a tight deploy. `extend` sizes that from the
 *     chain rather than from a guess.
 *   - Any `anchor build`, `yarn build` or `cargo build-sbf` between building
 *     and deploying silently replaces the artifact with one nothing can
 *     reproduce. `check` is the guard, and it reads the chain, not a log.
 *   - `record` writes a claim; only `submit` tests it. Writing one without
 *     the other leaves an unproven claim on chain, and submitting one that
 *     fails leaves a program publicly marked as mismatched, which reads worse
 *     to an explorer than one that was never submitted.
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

import { Connection, PublicKey } from "@solana/web3.js";

import {
  type Cluster,
  PROGRAM_NAME,
  rpcUrlFor,
  WORKSPACE_DIR,
  bold,
  connect,
  die,
  dim,
  expandTilde,
  fmtSol,
  green,
  info,
  loadEnvFile,
  ok,
  parseCluster,
  programDataAddress,
  readAnchorToml,
  redactUrl,
  red,
  resolveProgramId,
  runMain,
  step,
  warn,
  yellow,
} from "./common";
import {
  MIN_EXTEND_BYTES,
  PUBLIC_MIRROR,
  VERIFIABLE_ARCH,
  VERIFIABLE_IMAGE,
  VERIFY_STATUS_URL,
} from "./verifiable";

const SO_PATH = join(WORKSPACE_DIR, "target", "deploy", `${PROGRAM_NAME}.so`);

/** Tag, last-deployed slot and the Option<Pubkey> authority, before the binary. */
const PROGRAM_DATA_HEADER = 45;

/** Spare capacity `extend` leaves beyond what the current binary needs. */
const DEFAULT_HEADROOM = 32_768;

const COMMANDS = ["status", "check", "extend", "record", "submit", "job"] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `Verified-build steps around a deployment.

Usage
  yarn verify status --cluster <name>
  yarn verify check  --cluster <name> [--so <path>]
  yarn verify extend --cluster <name> [--headroom <bytes>] [options]
  yarn verify record --cluster <name> --commit <mirror sha> [options]
  yarn verify submit --cluster <name> [options]
  yarn verify job    --cluster <name> --job-id <id>

Commands
  status   What the chain and the verifier currently say about the program.
  check    Whether the local binary is the one that is deployed. Run it
           immediately before an upgrade, and again after.
  extend   Grow the program account to fit the local binary plus headroom.
           A container build is bigger than a local one, and a tight deploy
           leaves no room, so the upgrade fails partway without this.
  record   Write the verify PDA: "this program came from this commit". A
           claim only; submit is what tests it.
  submit   Queue the remote build that checks the claim. Mainnet only:
           the remote builder verifies no other cluster.
  job      Progress of a submitted build.

Options
  -c, --cluster <name>    Target cluster. Never defaulted.
      --commit <sha>      Commit on the public mirror. (record)
      --job-id <id>       Job returned by submit. (job)
      --so <path>         Binary to compare. Default: target/deploy/${PROGRAM_NAME}.so
      --headroom <bytes>  Spare capacity to leave. Default: ${DEFAULT_HEADROOM}. (extend)
  -k, --keypair <path>    Upgrade authority. Signs extend and record.
  -u, --url <rpc-url>     RPC endpoint.
  -e, --env-file <path>   Env file. Default: solana/.env if it exists.
      --dry-run           Print the command that would be sent, send nothing.
  -y, --yes               Skip the confirmation prompt. Ignored on mainnet.
  -h, --help              Show this help.

Exit codes
  0 success    1 error, aborted, or a mismatch`;

interface Options {
  command: Command;
  cluster: Cluster;
  commit?: string;
  jobId?: string;
  so: string;
  headroom: number;
  keypair?: string;
  url?: string;
  envFile?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

function parseArgs(argv: string[]): Options {
  const command = argv[0];
  if (command === undefined || command === "-h" || command === "--help") {
    info(USAGE);
    process.exit(command === undefined ? 1 : 0);
  }
  if (!COMMANDS.includes(command as Command)) {
    info(USAGE);
    info("");
    die(`unknown command: ${command}`);
  }

  let cluster: string | undefined;
  let commit: string | undefined;
  let jobId: string | undefined;
  let so = SO_PATH;
  let headroom = DEFAULT_HEADROOM;
  let keypair: string | undefined;
  let url: string | undefined;
  let envFile: string | undefined;
  let dryRun = false;
  let assumeYes = false;

  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c": case "--cluster": cluster = next(i, arg); i++; break;
      case "--commit": commit = next(i, arg); i++; break;
      case "--job-id": jobId = next(i, arg); i++; break;
      case "--so": so = expandTilde(next(i, arg)); i++; break;
      case "--headroom": headroom = Number(next(i, arg)); i++; break;
      case "-k": case "--keypair": keypair = expandTilde(next(i, arg)); i++; break;
      case "-u": case "--url": url = next(i, arg); i++; break;
      case "-e": case "--env-file": envFile = next(i, arg); i++; break;
      case "--dry-run": dryRun = true; break;
      case "-y": case "--yes": assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }

  if (cluster === undefined) die("--cluster is required and is never defaulted");
  if (!Number.isInteger(headroom) || headroom < 0) die("--headroom must be a whole number of bytes");
  if (command === "job" && jobId === undefined) die("job needs --job-id <id>");
  // The remote builder only verifies mainnet, so a PDA written anywhere else
  // is a transaction that buys nothing.
  if ((command === "record" || command === "submit") && parseCluster(cluster) !== "mainnet") {
    die(`${command} is mainnet only; the remote builder verifies no other cluster`);
  }
  if (command === "record" && commit === undefined) {
    die(
      "record needs --commit <sha>, the commit on the public mirror.\n" +
        `       The remote builder clones ${PUBLIC_MIRROR}, which has its own\n` +
        "       history, so this is not the hash from this repository.",
    );
  }

  if (commit !== undefined && !/^[0-9a-f]{7,40}$/i.test(commit)) {
    die(`--commit ${commit} is not a commit hash; a wrong one records a claim the build will fail`);
  }

  return {
    command: command as Command,
    cluster: parseCluster(cluster),
    commit,
    jobId,
    so,
    headroom,
    keypair,
    url,
    envFile,
    dryRun,
    assumeYes,
  };
}

// --- small utilities ---------------------------------------------------------

/** Runs a command, returning its trimmed stdout, or null if it failed. */
function capture(cmd: string, args: string[]): string | null {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.error !== undefined || r.status !== 0) return null;
  return r.stdout.trim();
}

function requireSolanaVerify(): void {
  if (capture("solana-verify", ["--version"]) !== null) return;
  die(
    "solana-verify is not on PATH.\n" +
      "       Install it with:  cargo install solana-verify --locked",
  );
}

/**
 * Prints what would be sent, or sends it. Every signing path goes through
 * here so --dry-run means the same thing everywhere.
 */
function send(opts: Options, cmd: string, args: string[]): void {
  if (opts.dryRun) {
    step("Dry run - would run");
    info(`  ${cmd} ${args.map(redactUrl).join(" ")}`);
    return;
  }
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status !== 0) die(`${cmd} exited ${r.status ?? "on a signal"}`);
}

async function confirm(opts: Options, what: string): Promise<void> {
  if (opts.dryRun) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (opts.cluster === "mainnet") {
      info(red(bold(`This ${what} on MAINNET.`)));
      const phrase = `${opts.command} on mainnet`;
      const reply = await rl.question(`Type ${bold(phrase)} to continue: `);
      if (reply.trim() !== phrase) die("aborted");
      return;
    }
    if (opts.assumeYes) return;
    const reply = await rl.question(`${what[0]?.toUpperCase()}${what.slice(1)} on ${opts.cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

/** The RPC the sub-commands that shell out to the CLI should be given. */
const rpcUrl = (opts: Options): string => opts.url ?? rpcUrlFor(opts.cluster);

function requireKeypair(opts: Options): string {
  if (opts.keypair === undefined) {
    die(`${opts.command} signs as the upgrade authority; pass -k <keypair>`);
  }
  if (!existsSync(opts.keypair)) die(`keypair not found: ${opts.keypair}`);
  return opts.keypair;
}

// --- chain reads ---------------------------------------------------------------

interface ProgramAccount {
  programData: PublicKey;
  /** Bytes the account can hold, excluding the header. */
  capacity: number;
  lamports: number;
}

async function readProgramAccount(
  connection: Connection,
  programId: PublicKey,
): Promise<ProgramAccount> {
  const address = programDataAddress(programId);
  const account = await connection.getAccountInfo(address);
  if (account === null) {
    die(`ProgramData ${address.toBase58()} does not exist; is ${programId.toBase58()} deployed?`);
  }
  const { data, lamports } = account as { data: Buffer; lamports: number };
  if (data.length < 13 || data.readUInt32LE(0) !== 3) {
    die(`${address.toBase58()} is not a ProgramData account`);
  }
  return { programData: address, capacity: data.length - PROGRAM_DATA_HEADER, lamports };
}

/** The hash of what is deployed, as solana-verify computes it. */
function programHash(opts: Options, programId: PublicKey): string {
  const out = capture("solana-verify", [
    "get-program-hash",
    programId.toBase58(),
    "-u", rpcUrl(opts),
  ]);
  if (out === null) die("solana-verify get-program-hash failed");
  return out.split("\n").pop()?.trim() ?? die("solana-verify printed no hash");
}

/** A local binary's size, or a message naming how to produce one. */
function requireBinary(path: string): number {
  if (!existsSync(path)) {
    die(
      `no binary at ${path.replace(`${WORKSPACE_DIR}/`, "")}.\n` +
        `       Build one with:  yarn deploy --cluster <name> --dry-run\n` +
        "       or pass --so <path>.",
    );
  }
  return statSync(path).size;
}

/** The hash of a local binary, as solana-verify computes it. */
function executableHash(path: string): string {
  requireBinary(path);
  const out = capture("solana-verify", ["get-executable-hash", path]);
  if (out === null) die(`solana-verify get-executable-hash failed for ${path}`);
  return out.split("\n").pop()?.trim() ?? die("solana-verify printed no hash");
}

// --- commands ------------------------------------------------------------------

async function status(opts: Options, programId: PublicKey): Promise<void> {
  const connection = await connect(opts.cluster, rpcUrl(opts));
  const account = await readProgramAccount(connection, programId);

  step(`Program ${programId.toBase58()} on ${opts.cluster}`);
  info(`  ProgramData     ${account.programData.toBase58()}`);
  info(`  capacity        ${account.capacity.toLocaleString("en-US")} bytes`);
  info(`  rent            ${fmtSol(account.lamports)}`);
  info(`  on-chain hash   ${programHash(opts, programId)}`);
  if (existsSync(opts.so)) {
    const size = statSync(opts.so).size;
    info(`  local binary    ${size.toLocaleString("en-US")} bytes, ${executableHash(opts.so)}`);
  }

  let body: string;
  try {
    const r = await fetch(`${VERIFY_STATUS_URL}/${programId.toBase58()}`);
    body = await r.text();
  } catch (e) {
    warn(`could not reach ${VERIFY_STATUS_URL}: ${(e as Error).message}`);
    return;
  }
  let report: Record<string, unknown>;
  try {
    report = JSON.parse(body) as Record<string, unknown>;
  } catch {
    warn(`${VERIFY_STATUS_URL} did not return JSON`);
    return;
  }

  info("");
  step("Verifier");
  const verified = report["is_verified"] === true;
  info(`  verified        ${verified ? green("yes") : yellow("no")}`);
  // An empty executable_hash means no build has run, which is a different
  // state from one that ran and disagreed - and only the second is alarming.
  const executable = String(report["executable_hash"] ?? "");
  info(`  built hash      ${executable === "" ? dim("(no build has run)") : executable}`);
  const repo = String(report["repo_url"] ?? "");
  info(`  claimed source  ${repo === "" ? dim("(no claim recorded)") : repo}`);
  const commit = String(report["commit"] ?? "");
  if (commit !== "") info(`  claimed commit  ${commit}`);
}

async function check(opts: Options, programId: PublicKey): Promise<void> {
  const local = executableHash(opts.so);
  const chain = programHash(opts, programId);
  const size = statSync(opts.so).size;

  step("Comparing the local binary with the deployed program");
  info(`  local     ${local}  (${size.toLocaleString("en-US")} bytes)`);
  info(`  on chain  ${chain}`);
  if (local === chain) {
    ok("they match: the deployed bytes are the ones in target/deploy");
    return;
  }
  die(
    "they differ.\n" +
      "       Before an upgrade this is expected - it is the change you are about\n" +
      "       to deploy. After one it means the artifact was rebuilt between the\n" +
      "       build and the deploy, and nothing will reproduce what is on chain.",
  );
}

async function extend(opts: Options, programId: PublicKey): Promise<void> {
  // Named, not defaulted: `solana` falls back to ~/.config/solana/id.json,
  // which on a developer machine is very often a mainnet key nobody meant to
  // spend. The rent lands in ProgramData and does not come back.
  const keypair = requireKeypair(opts);
  const connection = await connect(opts.cluster, rpcUrl(opts));
  const account = await readProgramAccount(connection, programId);
  const size = requireBinary(opts.so);
  const want = size + opts.headroom;

  step("Sizing the program account");
  info(`  capacity   ${account.capacity.toLocaleString("en-US")} bytes`);
  info(`  binary     ${size.toLocaleString("en-US")} bytes`);
  info(`  headroom   ${opts.headroom.toLocaleString("en-US")} bytes`);

  if (account.capacity >= want) {
    ok(`already fits; nothing to extend`);
    return;
  }
  // Below the loader's minimum the CLI refuses outright, so ask for at least
  // that rather than for exactly what is short.
  const additional = Math.max(want - account.capacity, MIN_EXTEND_BYTES);
  if (account.capacity < size) {
    warn(`the binary does not fit at all: ${(size - account.capacity).toLocaleString("en-US")} bytes short`);
  }
  info(`  extend by  ${additional.toLocaleString("en-US")} bytes`);

  await confirm(opts, `extends ${programId.toBase58()} by ${additional} bytes`);
  send(opts, "solana", [
    "program", "extend", programId.toBase58(), String(additional),
    "-u", rpcUrl(opts),
    "-k", keypair,
  ]);
  if (!opts.dryRun) ok(`extended to ${want.toLocaleString("en-US")} bytes`);
}

async function record(opts: Options, programId: PublicKey): Promise<void> {
  requireSolanaVerify();
  const keypair = requireKeypair(opts);

  step("Recording the claim");
  info(`  mirror     ${PUBLIC_MIRROR}`);
  info(`  commit     ${opts.commit}`);
  info(`  image      ${VERIFIABLE_IMAGE}`);
  info(`  arch       ${VERIFIABLE_ARCH}`);
  warn("this records a claim; `yarn verify submit` is what tests it.");

  await confirm(opts, `writes the verify PDA for ${programId.toBase58()}`);
  send(opts, "solana-verify", [
    "verify-from-repo",
    "-u", rpcUrl(opts),
    "--program-id", programId.toBase58(),
    PUBLIC_MIRROR,
    "--library-name", PROGRAM_NAME,
    "--commit-hash", opts.commit as string,
    "--base-image", VERIFIABLE_IMAGE,
    "--arch", VERIFIABLE_ARCH,
    "-k", keypair,
    "--skip-build",
  ]);
}

async function submit(opts: Options, programId: PublicKey): Promise<void> {
  requireSolanaVerify();
  const keypair = requireKeypair(opts);
  const uploader = capture("solana-keygen", ["pubkey", keypair]);
  if (uploader === null) die(`could not read a public key from ${keypair}`);

  // A job that fails leaves the program publicly marked mismatched, which is
  // worse than never having submitted one, so the local artifact has to agree
  // with the chain before this is worth sending. An absent binary is "cannot
  // tell", not "agrees" - a fresh clone would otherwise skip the check.
  requireBinary(opts.so);
  const local = executableHash(opts.so);
  if (local !== programHash(opts, programId)) {
    die(
      "the local binary does not match what is deployed, so a remote build of\n" +
        "       this source would report a mismatch and record it on chain.\n" +
        "       Run `yarn verify check` and deploy the built artifact first.",
    );
  }

  step("Submitting the remote build");
  info(`  uploader   ${uploader}`);
  await confirm(opts, `submits a verification job for ${programId.toBase58()}`);
  send(opts, "solana-verify", [
    "remote", "submit-job",
    "-u", rpcUrl(opts),
    "--program-id", programId.toBase58(),
    "--uploader", uploader,
  ]);
  if (opts.dryRun) return;
  info("");
  info(`  Check it with:  yarn verify status --cluster ${opts.cluster}`);
}

function job(opts: Options): void {
  requireSolanaVerify();
  send(opts, "solana-verify", ["remote", "get-job", "--job-id", opts.jobId as string]);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const envPath = loadEnvFile(opts.envFile);
  if (envPath !== null) info(dim(`env: ${envPath}`));

  const programId = resolveProgramId(undefined, readAnchorToml(), opts.cluster);

  switch (opts.command) {
    case "status": return status(opts, programId);
    case "check": return check(opts, programId);
    case "extend": return extend(opts, programId);
    case "record": return record(opts, programId);
    case "submit": return submit(opts, programId);
    case "job": return job(opts);
    default: die(`unhandled command: ${opts.command as string}`);
  }
}

runMain(main);
