/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Show or move a vault's rate.
 *
 *   yarn rate show   --cluster devnet
 *   yarn rate set    --cluster devnet --rate 99
 *
 * Port of `vault::update_vault_rate`. The rate is shares per unit of
 * collateral, in 1e9 fixed point, so it runs *inverse* to share value: a
 * share redeems for `1 / rate`, and a vault that has earned yield lowers its
 * rate so each share buys back more collateral.
 *
 * Rate-manager-signed, and bounded three ways — the protocol's min and max,
 * the vault's `max_rate_change_per_update` against the current value, and
 * `rate_update_interval` since the last move. All three are checked here
 * before anything is sent.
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
  die,
  decodeMint,
  dim,
  eventCpiAccounts,
  expandTilde,
  fetchProtocolConfig,
  fmtMs,
  fmtPercent,
  formatUnits,
  green,
  info,
  instructionDiscriminator,
  loadEnvFile,
  ok,
  parseCluster,
  parseUnits,
  printTxLogs,
  protocolConfigPda,
  readAnchorToml,
  red,
  resolveKeypair,
  resolveProgramId,
  resolveWallet,
  runMain,
  step,
  u64le,
  warn,
} from "./common";
import { custodyBalance, loadVault, resolveShareMint } from "./vault";

/** 100% in the program's fixed point, and the divisor for every rate sum. */
const RATE_ONE = 1_000_000_000n;
/** `PERCENT_DECIMALS` in create-vault: 1% = 1e7. */
const PERCENT_DECIMALS = 7;

type Command = "show" | "set";

interface Options {
  command: Command;
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  rateManager?: string;
  vault?: string;
  rate?: string;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Show or move a vault's rate.

Usage
  yarn rate show --cluster <name> [options]
  yarn rate set  --cluster <name> --rate <percent> [options]

Commands
  show   Print the rate, its bounds, and when it may next move.
  set    Move the rate. Rate-manager-signed.

Options
  -c, --cluster <name>        Target cluster. Never defaulted.
  -e, --env-file <path>       Env file. Default: solana/.env if it exists.
  -w, --wallet <path>         Payer. Default: the Anchor.toml wallet.
  -R, --rate-manager <path>   Rate manager keypair.
                              Default: \$EMBER_RATE_MANAGER, else the wallet.
  -v, --vault <vault>         The vault: its name, its share mint, or its
                              vault account. Default: the only vault
                              in deployments/<cluster>.json.
  -r, --rate <percent>        New rate, as a percentage, e.g. 99 or 100.5.
  -u, --url <rpc-url>         RPC endpoint. Default: the cluster's public one.
      --dry-run               Validate and simulate, send nothing.
  -y, --yes                   Skip the confirmation prompt. Ignored on mainnet.
  -h, --help                  Show this help.

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  const first = argv[0];
  if (first === undefined || first === "-h" || first === "--help") {
    info(USAGE);
    process.exit(first === undefined ? 1 : 0);
  }
  const command = first as Command;
  if (!["show", "set"].includes(command)) {
    info(USAGE);
    info("");
    die(`unknown command: ${command}`);
  }
  const o: Partial<Options> & { dryRun: boolean; assumeYes: boolean } = {
    dryRun: false,
    assumeYes: false,
  };
  let cluster: string | undefined;
  const rest = argv.slice(1);
  const next = (i: number, flag: string): string => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    switch (arg) {
      case "-c": case "--cluster": cluster = next(i, arg); i++; break;
      case "-e": case "--env-file": o.envFile = expandTilde(next(i, arg)); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, arg); i++; break;
      case "-R": case "--rate-manager": o.rateManager = next(i, arg); i++; break;
      case "-v": case "--vault": o.vault = next(i, arg); i++; break;
      case "-r": case "--rate": o.rate = next(i, arg); i++; break;
      case "-u": case "--url": o.url = next(i, arg); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }
  if (!cluster) { info(USAGE); info(""); die("--cluster is required"); }
  if (command === "set" && o.rate === undefined) {
    info(USAGE); info(""); die("--rate is required for set");
  }
  return { ...o, command, cluster: parseCluster(cluster as string) } as Options;
}

/** What a share is worth, as collateral per share. The rate's reciprocal. */
const shareValue = (rate: bigint): string => (Number(RATE_ONE) / Number(rate)).toFixed(6);

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { cluster } = opts;
  const rpcUrl = opts.url ?? rpcUrlFor(cluster);
  loadEnvFile(opts.envFile);

  const anchorToml = readAnchorToml();
  const { wallet } = resolveWallet(opts.wallet, anchorToml);
  const programId = resolveProgramId(undefined, anchorToml, cluster);
  const connection = await connect(cluster, rpcUrl);
  await assertProgramDeployed(connection, programId, cluster);

  const shareMint = resolveShareMint(cluster, opts.vault);
  const { pdas, state } = await loadVault(connection, programId, shareMint);
  const protocol = await fetchProtocolConfig(connection, programId);
  if (protocol === null) die(`the protocol is not initialized on ${cluster}`);
  const config = protocol as NonNullable<typeof protocol>;

  // `rate_update_interval` is measured from the last move; a vault that has
  // never moved its rate has `last_updated_at == 0` and is free immediately.

  step(`Rate for "${state.name}"`);
  const row = (k: string, v: string) => info(`  ${k.padEnd(26)} ${v}`);
  row("vault", pdas.vault.toBase58());
  row("rate", `${fmtPercent(state.rate)}  ${dim(`(${state.rate} raw)`)}`);
  row("a share is worth", `${shareValue(state.rate)} collateral`);
  row("protocol bounds", `${fmtPercent(config.minRate)} - ${fmtPercent(config.maxRate)}`);
  row("max change per update", fmtPercent(state.maxRateChangePerUpdate));
  row("rate manager", state.rateManager.equals(PublicKey.default) ? red("unset") : state.rateManager.toBase58());
  info("");

  if (opts.command === "show") return;

  if (state.rateManager.equals(PublicKey.default)) {
    die("this vault has no rate manager, so its rate can never move");
  }
  const manager =
    opts.rateManager ?? process.env["EMBER_RATE_MANAGER"]
      ? resolveKeypair({ flagPath: opts.rateManager, envName: "EMBER_RATE_MANAGER", what: "rate manager" }).keypair
      : wallet;
  if (!manager.publicKey.equals(state.rateManager)) {
    die(
      `this vault's rate manager is ${state.rateManager.toBase58()},\n` +
        `       but the signer is ${manager.publicKey.toBase58()}.\n` +
        `       Pass --rate-manager <keypair>, or set EMBER_RATE_MANAGER.`,
    );
  }
  if (state.paused || state.pausedPrivileged) die("privileged operations are paused on this vault");

  const rate = parseUnits(opts.rate as string, PERCENT_DECIMALS, "rate");
  if (rate === state.rate) die("that is already the rate");
  if (rate < config.minRate || rate > config.maxRate) {
    die(
      `${fmtPercent(rate)} is outside the protocol bounds ` +
        `${fmtPercent(config.minRate)} - ${fmtPercent(config.maxRate)}`,
    );
  }
  // `percent_change_from(current, new)` = |new - current| / current.
  const diff = state.rate > rate ? state.rate - rate : rate - state.rate;
  const change = (diff * RATE_ONE) / state.rate;
  const cap = state.maxRateChangePerUpdate;
  if (change > cap) {
    const lo = state.rate - (state.rate * cap) / RATE_ONE;
    const hi = state.rate + (state.rate * cap) / RATE_ONE;
    die(
      `${fmtPercent(rate)} is a ${fmtPercent(change)} move, over this vault's ` +
        `${fmtPercent(cap)} cap.\n` +
        `       From ${fmtPercent(state.rate)} the reachable range is ` +
        `${fmtPercent(lo)} - ${fmtPercent(hi)}.`,
    );
  }

  const ix = new TransactionInstruction({
    programId,
    // Order must match `UpdateVaultRate` in instructions/rate.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: pdas.vault, isSigner: false, isWritable: true },
      { pubkey: shareMint, isSigner: false, isWritable: false },
      { pubkey: manager.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([instructionDiscriminator("update_vault_rate"), u64le(rate)]),
  });

  // --wallet is documented as the payer, so it pays even when the rate manager
  // is a separate key - which is the point of keeping the manager cold and
  // unfunded. Both sign when they differ.
  const managerIsWallet = manager.publicKey.equals(wallet.publicKey);
  const signers = managerIsWallet ? [manager] : [wallet, manager];

  const tx = new Transaction().add(ix);
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  info(bold("  Rate change"));
  row("from", `${fmtPercent(state.rate)}   a share buys ${shareValue(state.rate)}`);
  row("to", `${fmtPercent(rate)}   a share buys ${shareValue(rate)}`);
  row("move", `${fmtPercent(change)} of the current rate, cap ${fmtPercent(cap)}`);
  row("interval", fmtMs(state.rateUpdateInterval));
  info("");
  if (rate < state.rate) {
    info(dim("  a lower rate means each share redeems for more collateral: yield accruing."));
  } else {
    info(dim("  a higher rate means each share redeems for less collateral: a loss."));
  }
  info("");

  step("Simulating");
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err) {
    printTxLogs({ logs: sim.value.logs ?? [] });
    const logs = (sim.value.logs ?? []).join("\n");
    if (logs.includes("InvalidInterval")) {
      warn(
        `the rate can only move once every ${fmtMs(state.rateUpdateInterval)}; ` +
          `it has not been that long since the last move.`,
      );
    }
    die(`simulation failed: ${JSON.stringify(sim.value.err)}`);
  }
  ok(`simulation passed (${sim.value.unitsConsumed?.toLocaleString("en-US") ?? "?"} CU)`);
  if (opts.dryRun) {
    step("Dry run - nothing sent");
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This moves the rate of "${state.name}" on MAINNET.`)));
      const reply = await rl.question(`Type ${bold("move the rate on mainnet")} to continue: `);
      if (reply.trim() !== "move the rate on mainnet") die("aborted");
    } else if (!opts.assumeYes) {
      const reply = await rl.question(`Move the rate to ${fmtPercent(rate)} on ${cluster}? [y/N] `);
      if (!/^y$/i.test(reply.trim())) die("aborted");
    }
  } finally {
    rl.close();
  }

  step(`Updating the rate on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, signers);
  } catch (e) {
    printTxLogs(e);
    return die(`update_vault_rate failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const after = await loadVault(connection, programId, shareMint);
  if (after.state.rate !== rate) die(`the rate on chain is ${after.state.rate}, expected ${rate}`);
  ok(`rate is now ${fmtPercent(after.state.rate)}`);

  info("");
  info(`${green(bold("  Rate moved"))} ${fmtPercent(state.rate)} -> ${fmtPercent(rate)}`);
  const collateral = await connection.getAccountInfo(state.collateralMint);
  const collateralDecimals =
    collateral === null ? 6 : decodeMint((collateral as { data: Buffer }).data).decimals;
  const custody = await custodyBalance(connection, after.pdas.vaultCollateral);
  info(`  vault balance ${formatUnits(custody, collateralDecimals)} collateral`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
}

runMain(main);
