/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Read or set the protocol guardian.
 *
 *   yarn guardian show --cluster testnet
 *   yarn guardian set --cluster testnet --guardian <pubkey>
 *   yarn guardian set --cluster testnet --operator        # the vault's operator
 *   yarn guardian clear --cluster testnet
 *
 * The guardian is PROTOCOL-WIDE, not per vault: one address on `ProtocolConfig`
 * that every vault's guardian check reads. Admin-signed.
 *
 * WHAT THE GUARDIAN CAN DO. It is a second key for the emergency controls, so
 * an incident does not wait on the admin — which matters most once the admin
 * sits behind a timelock and the guardian does not:
 *
 *   * `guardian_pause_non_admin_operations` — the protocol-wide switch
 *   * `guardian_set_vault_paused_status`    — one vault, one operation
 *   * `guardian_set_blacklisted_account`    — block one account
 *
 * Each takes a boolean, so the guardian can UNPAUSE as well as pause. It is
 * not a one-way brake: whoever holds this key can also lift what they set, and
 * what the admin set. Treat it as a second admin for these three, not as a
 * lesser role.
 *
 * It cannot rotate itself — only the admin calls `set_guardian` — and it
 * cannot touch roles, rates, fees or funds.
 *
 * `PublicKey.default` (all ones, `11111111111111111111111111111111`) is the
 * sentinel for "no guardian", which `clear` sets. While it is unset every
 * guardian-gated call fails `Unauthorized`, so clearing is a real loss of the
 * emergency path, not a no-op.
 */

import { createInterface } from "node:readline/promises";

import {
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  rpcUrlFor,
  assertProgramDeployed,
  bold,
  connect,
  decodeProtocolConfig,
  die,
  dim,
  eventCpiAccounts,
  expandTilde,
  green,
  info,
  instructionDiscriminator,
  loadEnvFile,
  ok,
  parseCluster,
  printTxLogs,
  protocolConfigPda,
  readAnchorToml,
  red,
  resolveProgramId,
  resolveWallet,
  runMain,
  step,
  WORKSPACE_DIR,
  warn,
} from "./common";
import { orNull, readManifest, updateManifest } from "./deployments";

type Command = "show" | "set" | "clear";

interface Options {
  command: Command;
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  guardian?: string;
  useOperator: boolean;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Read or set the protocol guardian.

Usage
  yarn guardian show  --cluster <name> [options]
  yarn guardian set   --cluster <name> (--guardian <pubkey> | --operator) [options]
  yarn guardian clear --cluster <name> [options]

Commands
  show     Print the current guardian and what it can do.
  set      Set it. Admin-signed.
  clear    Unset it, disabling every guardian-gated call.

Required
  -c, --cluster <name>     Target cluster. Never defaulted.

Options
  -g, --guardian <pubkey>  The new guardian. (set)
      --operator           Use the vault's operator as the guardian, read from
                           deployments/<cluster>.json. (set)
  -e, --env-file <path>    Env file. Default: solana/.env if it exists.
  -w, --wallet <path>      Protocol admin / payer. Default: the Anchor.toml wallet.
  -u, --url <rpc-url>      RPC endpoint. Default: the cluster's public one.
      --dry-run            Validate and simulate, send nothing.
  -y, --yes                Skip the confirmation prompt. Ignored on mainnet.
  -h, --help               Show this help.

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  const o: Partial<Options> & {
    dryRun: boolean;
    assumeYes: boolean;
    useOperator: boolean;
  } = { dryRun: false, assumeYes: false, useOperator: false };
  let cluster: string | undefined;
  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };
  const first = argv[0];
  if (first === "show" || first === "set" || first === "clear") {
    o.command = first;
    argv = argv.slice(1);
  } else if (first !== undefined && !first.startsWith("-")) {
    info(USAGE);
    info("");
    die(`unknown command: ${first}`);
  } else {
    o.command = "show";
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c": case "--cluster": cluster = next(i, arg); i++; break;
      case "-g": case "--guardian": o.guardian = next(i, arg); i++; break;
      case "--operator": o.useOperator = true; break;
      case "-e": case "--env-file": o.envFile = expandTilde(next(i, arg)); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, arg); i++; break;
      case "-u": case "--url": o.url = next(i, arg); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }
  if (!cluster) { info(USAGE); info(""); die("--cluster is required"); }
  if (o.command === "set" && o.guardian === undefined && !o.useOperator) {
    info(USAGE);
    info("");
    die("set needs --guardian <pubkey> or --operator");
  }
  if (o.guardian !== undefined && o.useOperator) {
    die("--guardian and --operator are alternatives; pass one");
  }
  return { ...o, cluster: parseCluster(cluster as string) } as Options;
}

/** The vault's operator, when `--operator` stands in for an address. */
function operatorOf(cluster: Cluster): PublicKey {
  const vaults = Object.values(readManifest(cluster).vaults ?? {});
  if (vaults.length === 0) {
    return die(
      `no vault recorded for ${cluster}, so --operator has nothing to read.\n` +
        `       Pass --guardian <pubkey> instead.`,
    );
  }
  const operators = new Set(vaults.map((v) => (v as { operator: string }).operator));
  if (operators.size > 1) {
    return die(
      `${cluster}'s vaults do not share one operator, so --operator is ambiguous:\n` +
        [...operators].map((o) => `       ${o}`).join("\n") +
        `\n       Pass --guardian <pubkey>.`,
    );
  }
  return new PublicKey([...operators][0] as string);
}

async function confirm(
  cluster: Cluster,
  what: string,
  assumeYes: boolean,
): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This changes the guardian on MAINNET.`)));
      const reply = await rl.question(`Type ${bold("set the mainnet guardian")} to continue: `);
      if (reply.trim() !== "set the mainnet guardian") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`${what} on ${cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { cluster } = opts;
  const rpcUrl = opts.url ?? rpcUrlFor(cluster);
  loadEnvFile(opts.envFile);

  step("Preflight");
  const anchorToml = readAnchorToml();
  const { wallet, source } = resolveWallet(opts.wallet, anchorToml);
  const programId = resolveProgramId(undefined, anchorToml, cluster);
  const connection = await connect(cluster, rpcUrl);
  await assertProgramDeployed(connection, programId, cluster);

  const configPda = protocolConfigPda(programId);
  const account = await connection.getAccountInfo(configPda);
  if (account === null) {
    die(
      `the protocol is not initialized on ${cluster}.\n` +
        `       yarn initialize-protocol --cluster ${cluster}`,
    );
  }
  const config = decodeProtocolConfig((account as { data: Buffer }).data);
  const current = config.guardian;
  const unset = current.equals(PublicKey.default);

  step(`Guardian on ${cluster}`);
  const row = (k: string, v: string) => info(`  ${k.padEnd(22)} ${v}`);
  row("protocol config", configPda.toBase58());
  row("admin", config.admin.toBase58());
  row("guardian", unset ? red("unset") : current.toBase58());
  if (unset) {
    info(
      dim(
        "  Every guardian-gated call fails Unauthorized while this is unset:\n" +
          "  the protocol pause, per-vault pauses and the blacklist are\n" +
          "  admin-only until a guardian exists.",
      ),
    );
  }
  info("");

  if (opts.command === "show") return;

  const target =
    opts.command === "clear"
      ? PublicKey.default
      : opts.useOperator
        ? operatorOf(cluster)
        : (() => {
            try {
              return new PublicKey(opts.guardian as string);
            } catch {
              return die(`--guardian is not a valid address: ${opts.guardian}`);
            }
          })();

  // The program rejects a no-op rather than emitting a misleading event.
  if (target.equals(current)) {
    die(
      opts.command === "clear"
        ? "the guardian is already unset"
        : `the guardian is already ${target.toBase58()}`,
    );
  }
  if (!config.admin.equals(wallet.publicKey)) {
    die(
      `set_guardian is admin-gated. The admin is ${config.admin.toBase58()},\n` +
        `       but the wallet is ${wallet.publicKey.toBase58()}.\n` +
        `       Pass --wallet <keypair>, or set EMBER_WALLET.`,
    );
  }
  ok(`admin: ${wallet.publicKey.toBase58()}`);
  info(`       ${dim(source)}`);

  if (opts.command === "set" && target.equals(config.admin)) {
    warn(
      "the guardian would be the admin, which buys nothing: the point of the\n" +
        "         role is a SECOND key that can pause when the first is unavailable\n" +
        "         or timelocked.",
    );
  }

  const ix = new TransactionInstruction({
    programId,
    // Order must match `UpdateProtocolConfig` in instructions/protocol.rs.
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([instructionDiscriminator("set_guardian"), target.toBuffer()]),
  });

  const tx = new Transaction().add(ix);
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  info(bold(opts.command === "clear" ? "  Clearing the guardian" : "  Guardian change"));
  row("from", unset ? "unset" : current.toBase58());
  row("to", target.equals(PublicKey.default) ? red("unset") : green(target.toBase58()));
  if (opts.useOperator) info(dim("  (--operator, read from the deployment manifest)"));
  info("");

  step("Simulating");
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err) {
    printTxLogs({ logs: sim.value.logs ?? [] });
    die(`simulation failed: ${JSON.stringify(sim.value.err)}`);
  }
  ok(`simulation passed (${sim.value.unitsConsumed?.toLocaleString("en-US") ?? "?"} CU)`);

  if (opts.dryRun) {
    step("Dry run - nothing sent");
    return;
  }
  await confirm(
    cluster,
    opts.command === "clear"
      ? "Clear the guardian"
      : `Set the guardian to ${target.toBase58()}`,
    opts.assumeYes,
  );

  step(`Updating the guardian on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, [wallet]);
  } catch (e) {
    printTxLogs(e);
    return die(`set_guardian failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const after = await connection.getAccountInfo(configPda);
  const now = decodeProtocolConfig((after as { data: Buffer }).data).guardian;
  if (!now.equals(target)) {
    die(`the guardian on chain is ${now.toBase58()}, expected ${target.toBase58()}`);
  }
  ok(now.equals(PublicKey.default) ? "guardian is now unset" : `guardian is now ${now.toBase58()}`);

  // Recorded, or `deployment --verify` reports the change as drift forever:
  // it compares the manifest against the chain and the guardian is one of the
  // fields it checks.
  const recorded = updateManifest(cluster, (m) => {
    if (m.protocolConfig) m.protocolConfig.guardian = orNull(now);
  });
  if (readManifest(cluster).protocolConfig) {
    ok(`recorded in ${recorded.replace(`${WORKSPACE_DIR}/`, "")}`);
  } else {
    warn(
      `nothing recorded: ${cluster} has no protocolConfig in its manifest, so\n` +
        `         deployment --verify has nothing to compare against.`,
    );
  }

  info("");
  info(`${green(bold("  Guardian updated"))} on ${cluster}`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
}

runMain(main);
