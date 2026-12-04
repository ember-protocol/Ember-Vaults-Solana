/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Withdrawals, which are asynchronous: redeeming queues a request, and the
 * operator settles the queue in FIFO order later.
 *
 *   yarn withdraw redeem  --cluster devnet --shares 5000
 *   yarn withdraw list    --cluster devnet
 *   yarn withdraw process --cluster devnet --count 4
 *
 * `redeem` is `vault::redeem_shares`: it moves the shares into the vault's
 * escrow and appends a request. Nothing is paid out and no shares are burned
 * until `process` runs, so the redeemer's collateral arrives in a later
 * transaction, signed by the operator.
 *
 * Request accounts are keyed by owner and nonce, so `process` cannot derive
 * the queue: it lists the program's `WithdrawalRequestAccount`s and sorts by
 * queue index. Each is checked against the queue head on chain, so a wrong
 * order is rejected rather than settled out of turn.
 */

import { createInterface } from "node:readline/promises";

import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  rpcUrlFor,
  assertProgramDeployed,
  associatedTokenAddress,
  createAssociatedTokenAccountIdempotent,
  bold,
  connect,
  decodeMint,
  die,
  dim,
  eventCpiAccounts,
  expandTilde,
  fmtPercent,
  formatUnits,
  green,
  GROUP_LEN,
  info,
  LIST_ENTRIES_LEN,
  maxGroupsFor,
  SETTLEMENT_COMPUTE_UNITS,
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
  isListed,
  u64le,
  vaultAccountPda,
  warn,
  withdrawalRequestPda,
  withdrawalUserPda,
  yellow,
} from "./common";
import {
  custodyBalance,
  fetchVaultAccount,
  fetchWithdrawalRequests,
  loadVault,
  resolveShareMint,
  type VaultState,
} from "./vault";

type Command = "redeem" | "list" | "process";

interface Options {
  command: Command;
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  operator?: string;
  vault?: string;
  shares?: string;
  receiver?: string;
  count: number;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

/**
 * Accounts per request in `process_withdrawal_requests`: five, plus the
 * owner's and receiver's withdrawal-list entries while that list is non-empty.
 */

const USAGE = `Redeem vault shares, inspect the queue, or settle it.

Usage
  yarn withdraw redeem  --cluster <name> --shares <n> [options]
  yarn withdraw list    --cluster <name> [options]
  yarn withdraw process --cluster <name> [--count <n>] [options]

Commands
  redeem    Queue a withdrawal request. Moves shares into escrow; pays out
            nothing until the operator settles.
  list      Show the vault's open requests in queue order.
  process   Settle the head of the queue. Operator-signed.

Options
  -c, --cluster <name>     Target cluster. Never defaulted.
  -e, --env-file <path>    Env file. Default: solana/.env if it exists.
  -w, --wallet <path>      Redeemer / payer. Default: the Anchor.toml wallet.
  -o, --operator <path>    Operator keypair, for the process command.
                           Default: $EMBER_OPERATOR, else the wallet.
  -v, --vault <vault>      The vault: its name, its share mint, or its vault
                           account. Default: the only vault in
                           deployments/<cluster>.json.
  -s, --shares <n>         Shares to redeem, in whole tokens. (redeem)
  -r, --receiver <pubkey>  Who receives the collateral. Default: the redeemer.
  -n, --count <n>          Requests to settle in one call. (process)
  -u, --url <rpc-url>      RPC endpoint. Default: the cluster's public one.
      --dry-run            Validate and simulate, send nothing.
  -y, --yes                Skip the confirmation prompt. Ignored on mainnet.
  -h, --help               Show this help.

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  const first = argv[0];
  if (first === undefined || first === "-h" || first === "--help") {
    info(USAGE);
    process.exit(first === undefined ? 1 : 0);
  }
  const command = first as Command;
  if (!["redeem", "list", "process"].includes(command)) {
    info(USAGE);
    info("");
    die(`unknown command: ${command}`);
  }
  const o: Partial<Options> & { dryRun: boolean; assumeYes: boolean; count: number } = {
    dryRun: false,
    assumeYes: false,
    count: 0,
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
      case "-o": case "--operator": o.operator = next(i, arg); i++; break;
      case "-v": case "--vault": o.vault = next(i, arg); i++; break;
      case "-s": case "--shares": o.shares = next(i, arg); i++; break;
      case "-r": case "--receiver": o.receiver = next(i, arg); i++; break;
      case "-n": case "--count": o.count = Number(next(i, arg)); i++; break;
      case "-u": case "--url": o.url = next(i, arg); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }
  if (!cluster) { info(USAGE); info(""); die("--cluster is required"); }
  if (command === "redeem" && o.shares === undefined) {
    info(USAGE); info(""); die("--shares is required for redeem");
  }
  return { ...o, command, cluster: parseCluster(cluster as string) } as Options;
}

async function confirm(cluster: Cluster, what: string, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This ${what} on MAINNET.`)));
      const reply = await rl.question(`Type ${bold("yes on mainnet")} to continue: `);
      if (reply.trim() !== "yes on mainnet") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`${what[0]?.toUpperCase()}${what.slice(1)} on ${cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

/** Shared setup: wallet, program, vault. */
async function setup(opts: Options) {
  const rpcUrl = opts.url ?? rpcUrlFor(opts.cluster);
  const anchorToml = readAnchorToml();
  const { wallet, source } = resolveWallet(opts.wallet, anchorToml);
  const programId = resolveProgramId(undefined, anchorToml, opts.cluster);
  const connection = await connect(opts.cluster, rpcUrl);
  await assertProgramDeployed(connection, programId, opts.cluster);
  const shareMint = resolveShareMint(opts.cluster, opts.vault);
  const { pdas, state } = await loadVault(connection, programId, shareMint);
  const mint = await connection.getAccountInfo(state.collateralMint);
  if (mint === null) die("the vault's collateral mint is missing");
  const decimals = decodeMint((mint as { data: Buffer }).data).decimals;
  const collateralProgram = (mint as { owner: PublicKey }).owner;
  const share = await connection.getAccountInfo(shareMint);
  const shareProgram = (share as { owner: PublicKey }).owner;
  return { rpcUrl, wallet, source, programId, connection, shareMint, pdas, state, decimals, collateralProgram, shareProgram };
}

// --- redeem ----------------------------------------------------------------------

async function redeem(opts: Options): Promise<void> {
  const s = await setup(opts);
  const { connection, programId, pdas, state, decimals } = s;

  step("Preflight");
  ok(`redeemer: ${s.wallet.publicKey.toBase58()}`);
  info(`       ${dim(s.source)}`);
  ok(`vault: ${state.name}  ${dim(pdas.vault.toBase58())}`);

  if (state.paused || state.pausedWithdrawals) die("withdrawals are paused on this vault");
  const receiver = opts.receiver ? new PublicKey(opts.receiver) : s.wallet.publicKey;
  for (const [label, who] of [["redeemer", s.wallet.publicKey], ["receiver", receiver]] as const) {
    if (state.blacklisted.some((a) => a.equals(who))) die(`the ${label} is blacklisted`);
    if (state.withdrawalUserCount > 0n) {
      const entry = withdrawalUserPda(s.programId, pdas.vault, who);
      if (!(await isListed(connection, s.programId, entry))) {
        die(`this vault's withdrawal allow list does not include the ${label}`);
      }
    }
  }
  if (receiver.equals(pdas.vault)) die("the receiver cannot be the vault itself");

  const shares = parseUnits(opts.shares as string, decimals, "shares");
  if (shares < state.minWithdrawalShares) {
    die(
      `${formatUnits(shares, decimals)} is below this vault's minimum ` +
        `${formatUnits(state.minWithdrawalShares, decimals)}`,
    );
  }

  const ownerShares = associatedTokenAddress(s.wallet.publicKey, s.shareMint, s.shareProgram);
  const held = await connection.getTokenAccountBalance(ownerShares).catch(() => null);
  if (held === null) die("the redeemer has no share token account");
  if (BigInt(held.value.amount) < shares) {
    die(`the redeemer holds ${held.value.uiAmountString} shares but is redeeming ${formatUnits(shares, decimals)}`);
  }

  // The request PDA is seeded by the owner's next nonce, so read it first.
  const accountPda = vaultAccountPda(programId, pdas.vault, s.wallet.publicKey);
  const account = await fetchVaultAccount(connection, accountPda);
  const nonce = account?.nextRequestNonce ?? 0n;
  const requestPda = withdrawalRequestPda(programId, pdas.vault, s.wallet.publicKey, nonce);

  // `redeem_shares` requires the payout account up front, so the requester
  // pays its rent rather than the operator, who cannot reclaim it. Closing it
  // before settlement skips the request and returns the shares.
  const receiverCollateral = associatedTokenAddress(receiver, state.collateralMint, s.collateralProgram);
  const payoutExists = (await connection.getAccountInfo(receiverCollateral)) !== null;

  const RATE_ONE = 1_000_000_000n;
  const estimated = (shares * RATE_ONE) / state.rate;

  const ix = new TransactionInstruction({
    programId,
    // Order must match `RedeemShares` in instructions/withdraw.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: pdas.vault, isSigner: false, isWritable: true },
      { pubkey: s.shareMint, isSigner: false, isWritable: false },
      { pubkey: pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: accountPda, isSigner: false, isWritable: true },
      { pubkey: s.wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: requestPda, isSigner: false, isWritable: true },
      { pubkey: ownerShares, isSigner: false, isWritable: true },
      { pubkey: withdrawalUserPda(programId, pdas.vault, s.wallet.publicKey), isSigner: false, isWritable: false },
      { pubkey: withdrawalUserPda(programId, pdas.vault, receiver), isSigner: false, isWritable: false },
      { pubkey: state.collateralMint, isSigner: false, isWritable: false },
      { pubkey: receiverCollateral, isSigner: false, isWritable: false },
      { pubkey: s.shareProgram, isSigner: false, isWritable: false },
      { pubkey: s.collateralProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([
      instructionDiscriminator("redeem_shares"),
      u64le(shares),
      receiver.toBuffer(),
    ]),
  });

  const tx = new Transaction();
  if (!payoutExists) {
    // Created here, paid for by the redeemer. Left to settlement it is the
    // operator who funds it, and the rent is reclaimable by the receiver.
    tx.add(
      createAssociatedTokenAccountIdempotent(
        s.wallet.publicKey,
        receiver,
        state.collateralMint,
        s.collateralProgram,
      ),
    );
  }
  tx.add(ix);
  tx.feePayer = s.wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  info("");
  info(bold("  Redemption plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(24)} ${v}`);
  row("cluster", `${opts.cluster}  (${s.rpcUrl})`);
  row("vault", `${state.name}  ${dim(pdas.vault.toBase58())}`);
  row("redeeming", `${formatUnits(shares, decimals)} shares  ${dim(`(${shares} raw)`)}`);
  row("receiver", receiver.toBase58());
  row("rate", fmtPercent(state.rate));
  row("estimated payout", `${formatUnits(estimated, decimals)}  ${dim("at today's rate")}`);
  row("request account", `${requestPda.toBase58()}  ${dim(`nonce ${nonce}`)}`);
  info("");
  warn("this only queues the request. The operator must settle it before any collateral moves.");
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
  await confirm(opts.cluster, `redeems ${formatUnits(shares, decimals)} shares`, opts.assumeYes);

  step(`Redeeming on ${opts.cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, [s.wallet]);
  } catch (e) {
    printTxLogs(e);
    return die(`redeem_shares failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const escrow = await connection.getTokenAccountBalance(pdas.vaultPendingShares);
  const left = await connection.getTokenAccountBalance(ownerShares);
  ok(`shares in escrow: ${escrow.value.uiAmountString}`);
  ok(`shares still held: ${left.value.uiAmountString}`);

  info("");
  info(`${green(bold("  Queued"))} a withdrawal of ${formatUnits(shares, decimals)} shares`);
  const suffix = EXPLORER_SUFFIX[opts.cluster];
  if (suffix !== null) info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
  info(`
  Settle it with:  yarn withdraw process --cluster ${opts.cluster}`);
}

// --- list ------------------------------------------------------------------------

function describe(state: VaultState, decimals: number, custody: bigint): void {
  const row = (k: string, v: string) => info(`  ${k.padEnd(24)} ${v}`);
  row("rate", fmtPercent(state.rate));
  row("vault balance", formatUnits(custody, decimals));
  row("shares pending burn", formatUnits(state.pendingSharesToBurn, decimals));
}

async function list(opts: Options): Promise<void> {
  const s = await setup(opts);
  const requests = await fetchWithdrawalRequests(s.connection, s.programId, s.pdas.vault);

  step(`Withdrawal queue for "${s.state.name}"`);
  describe(s.state, s.decimals, await custodyBalance(s.connection, s.pdas.vaultCollateral));
  info("");
  if (requests.length === 0) {
    info("  the queue is empty");
    return;
  }
  info(bold(`  ${requests.length} open request(s), in queue order`));
  for (const r of requests) {
    info(
      `  #${String(r.queueIndex).padEnd(4)} ${formatUnits(r.request.shares, s.decimals).padStart(14)} shares` +
        `  owner ${r.request.owner.toBase58().slice(0, 8)}…` +
        `  receiver ${r.request.receiver.toBase58().slice(0, 8)}…` +
        `  ${dim(new Date(Number(r.request.timestamp)).toISOString())}`,
    );
  }
}

// --- process ---------------------------------------------------------------------

async function process_(opts: Options): Promise<void> {
  const s = await setup(opts);
  const { connection, programId, pdas, state, decimals } = s;

  step("Preflight");
  const operator =
    opts.operator ?? process.env["EMBER_OPERATOR"]
      ? resolveKeypair({ flagPath: opts.operator, envName: "EMBER_OPERATOR", what: "operator" }).keypair
      : s.wallet;
  ok(`operator: ${operator.publicKey.toBase58()}`);
  if (!operator.publicKey.equals(state.operator)) {
    die(
      `this vault's operator is ${state.operator.toBase58()},\n` +
        `       but the signer is ${operator.publicKey.toBase58()}.\n` +
        `       Pass --operator <keypair>, or set EMBER_OPERATOR.`,
    );
  }
  if (state.paused || state.pausedPrivileged) die("privileged operations are paused on this vault");

  const all = await fetchWithdrawalRequests(connection, programId, pdas.vault);
  if (all.length === 0) {
    ok("the queue is empty, nothing to settle");
    return;
  }
  const listActive = state.withdrawalUserCount > 0n;
  const groupLen = listActive ? GROUP_LEN + LIST_ENTRIES_LEN : GROUP_LEN;
  const maxGroups = maxGroupsFor(groupLen);

  const asked = opts.count > 0 ? Math.min(opts.count, all.length) : all.length;
  const count = Math.min(asked, maxGroups);
  const batch = all.slice(0, count);
  ok(
    `${all.length} open request(s); settling ${batch.length}` +
      (count < asked ? ` (capped at ${maxGroups} by the heap budget)` : ""),
  );

  // Five accounts per request, FIFO. Which of 2 and 3 a request uses depends
  // on state at settlement, so both go in for every request. While the
  // withdrawal allow list is non-empty, settlement re-checks it, so the
  // owner's and receiver's list entries follow (listed or not).
  const remaining = batch.flatMap((r) => [
    { pubkey: r.address, isSigner: false, isWritable: true },
    { pubkey: vaultAccountPda(programId, pdas.vault, r.request.owner), isSigner: false, isWritable: true },
    { pubkey: associatedTokenAddress(r.request.owner, s.shareMint, s.shareProgram), isSigner: false, isWritable: true },
    { pubkey: associatedTokenAddress(r.request.receiver, state.collateralMint, s.collateralProgram), isSigner: false, isWritable: true },
    { pubkey: r.request.owner, isSigner: false, isWritable: true },
    ...(listActive
      ? [
          { pubkey: withdrawalUserPda(programId, pdas.vault, r.request.owner), isSigner: false, isWritable: false },
          { pubkey: withdrawalUserPda(programId, pdas.vault, r.request.receiver), isSigner: false, isWritable: false },
        ]
      : []),
  ]);
  if (remaining.length !== batch.length * groupLen) die("internal: wrong account group length");

  const ix = new TransactionInstruction({
    programId,
    // Order must match `ProcessWithdrawalRequests` in instructions/process.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: pdas.vault, isSigner: false, isWritable: true },
      { pubkey: state.collateralMint, isSigner: false, isWritable: false },
      { pubkey: s.shareMint, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: operator.publicKey, isSigner: true, isWritable: false },
      { pubkey: s.collateralProgram, isSigner: false, isWritable: false },
      { pubkey: s.shareProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(programId),
      ...remaining,
    ],
    data: Buffer.concat([
      instructionDiscriminator("process_withdrawal_requests"),
      u64le(BigInt(batch.length)),
    ]),
  });

  // The default budget does not cover a full batch; see SETTLEMENT_COMPUTE_UNITS.
  const tx = new Transaction()
    .add(ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLEMENT_COMPUTE_UNITS }))
    .add(ix);
  tx.feePayer = operator.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  try {
    tx.serialize({ requireAllSignatures: false });
  } catch (e) {
    die(
      `the transaction is too large (${(e as Error).message}).\n` +
        `       Each request adds five accounts. Settle fewer with --count, or use an\n` +
        `       address lookup table for a full batch.`,
    );
  }

  info("");
  info(bold("  Settlement plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(24)} ${v}`);
  row("cluster", `${opts.cluster}  (${s.rpcUrl})`);
  row("vault", `${state.name}  ${dim(pdas.vault.toBase58())}`);
  row("settling", `${batch.length} of ${all.length} request(s)`);
  row("shares", formatUnits(batch.reduce((a, r) => a + r.request.shares, 0n), decimals));
  row("vault balance", formatUnits(await custodyBalance(connection, pdas.vaultCollateral), decimals));
  info("");
  for (const r of batch) {
    info(
      `  #${String(r.queueIndex).padEnd(4)} ${formatUnits(r.request.shares, decimals).padStart(14)} shares` +
        ` -> ${r.request.receiver.toBase58()}`,
    );
  }
  info("");
  info(dim("  a request whose receiver cannot be paid is skipped, not retried: its"));
  info(dim("  shares are returned and the queue moves on."));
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
  await confirm(opts.cluster, `settles ${batch.length} request(s)`, opts.assumeYes);

  step(`Settling on ${opts.cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, [operator]);
  } catch (e) {
    printTxLogs(e);
    return die(`process_withdrawal_requests failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const left = await fetchWithdrawalRequests(connection, programId, pdas.vault);
  const custody = await connection.getTokenAccountBalance(pdas.vaultCollateral);
  ok(`${left.length} request(s) still open`);
  ok(`vault custody: ${custody.value.uiAmountString}`);

  info("");
  info(`${green(bold("  Settled"))} ${batch.length} request(s)`);
  const suffix = EXPLORER_SUFFIX[opts.cluster];
  if (suffix !== null) info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
  if (left.length > 0) {
    info(yellow(`\n  ${left.length} still queued. Run again to continue.`));
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  loadEnvFile(opts.envFile);
  if (opts.command === "redeem") return redeem(opts);
  if (opts.command === "list") return list(opts);
  return process_(opts);
}

runMain(main);
