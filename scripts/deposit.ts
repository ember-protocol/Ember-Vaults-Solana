/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Deposit collateral into a vault and receive share tokens.
 *
 *   yarn deposit --cluster devnet --amount 10000
 *   yarn deposit --cluster devnet --amount 10000 --dry-run
 *
 * Port of `vault::deposit_asset`. Shares are minted to the depositor at the
 * vault's current rate; `--min-shares` is the slippage floor, which matters
 * only if the rate manager moves the rate between building and landing.
 *
 * The share token account is created here if it does not exist, so a first
 * deposit is still one transaction.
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
  rpcUrlFor,
  assertProgramDeployed,
  associatedTokenAddress,
  bold,
  connect,
  createAssociatedTokenAccountIdempotent,
  decodeMint,
  die,
  dim,
  eventCpiAccounts,
  expandTilde,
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
  resolveProgramId,
  resolveWallet,
  runMain,
  step,
  u64le,
  depositUserPda,
  isListed,
  vaultAccountPda,
} from "./common";
import { loadVault, resolveShareMint } from "./vault";

interface Options {
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  vault?: string;
  amount?: string;
  minShares?: string;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Deposit collateral into an ember_vaults vault.

Usage
  yarn deposit --cluster <name> --amount <tokens> [options]

Required
  -c, --cluster <name>     Target cluster. Never defaulted.
  -a, --amount <tokens>    Collateral to deposit, in whole tokens.

Options
  -e, --env-file <path>    Env file. Default: solana/.env if it exists.
  -w, --wallet <path>      Depositor / payer. Default: the Anchor.toml wallet.
  -v, --vault <vault>      The vault: its name, its share mint, or its vault
                           account. Default: the only vault in
                           deployments/<cluster>.json.
  -m, --min-shares <n>     Slippage floor, in whole share tokens.
                           Default: what the current rate quotes.
  -u, --url <rpc-url>      RPC endpoint. Default: the cluster's public one.
      --dry-run            Validate and simulate, send nothing.
  -y, --yes                Skip the confirmation prompt. Ignored on mainnet.
  -h, --help               Show this help.

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  const o: Partial<Options> & { dryRun: boolean; assumeYes: boolean } = {
    dryRun: false,
    assumeYes: false,
  };
  let cluster: string | undefined;
  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c": case "--cluster": cluster = next(i, arg); i++; break;
      case "-e": case "--env-file": o.envFile = expandTilde(next(i, arg)); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, arg); i++; break;
      case "-v": case "--vault": o.vault = next(i, arg); i++; break;
      case "-a": case "--amount": o.amount = next(i, arg); i++; break;
      case "-m": case "--min-shares": o.minShares = next(i, arg); i++; break;
      case "-u": case "--url": o.url = next(i, arg); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }
  if (!cluster) { info(USAGE); info(""); die("--cluster is required"); }
  if (o.amount === undefined) { info(USAGE); info(""); die("--amount is required"); }
  return { ...o, cluster: parseCluster(cluster as string) } as Options;
}

async function confirm(cluster: Cluster, what: string, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This deposits ${what} on MAINNET.`)));
      const reply = await rl.question(`Type ${bold("deposit on mainnet")} to continue: `);
      if (reply.trim() !== "deposit on mainnet") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`Deposit ${what} on ${cluster}? [y/N] `);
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
  ok(`depositor: ${wallet.publicKey.toBase58()}`);
  info(`       ${dim(source)}`);

  const programId = resolveProgramId(undefined, anchorToml, cluster);
  const connection = await connect(cluster, rpcUrl);
  await assertProgramDeployed(connection, programId, cluster);

  const shareMint = resolveShareMint(cluster, opts.vault);
  const { pdas, state } = await loadVault(connection, programId, shareMint);
  ok(`vault: ${state.name}  ${dim(pdas.vault.toBase58())}`);

  // Mirror the program's own gates, so a rejection is legible here rather than
  // an error code out of simulation.
  if (state.paused || state.pausedDeposits) die("deposits are paused on this vault");
  if (state.blacklisted.some((a) => a.equals(wallet.publicKey))) die("the depositor is blacklisted");
  if (state.subAccounts.some((a) => a.equals(wallet.publicKey))) {
    die("the depositor is a sub-account of this vault, which cannot deposit");
  }
  const depositUserEntry = depositUserPda(programId, pdas.vault, wallet.publicKey);
  const listed = await isListed(connection, programId, depositUserEntry);
  if (!state.parkingLot.equals(PublicKey.default)) {
    // Move's `enforce_deposit_gate`: a bound lot closes the direct path to
    // everyone not explicitly listed.
    if (!listed) {
      die(
        `this vault has a parking lot bound (${state.parkingLot.toBase58()}),\n` +
          `       so direct deposits are closed to everyone not on its deposit_user_list.\n` +
          `       Park the deposit instead, or have the operator add this address.`,
      );
    }
  } else if (state.depositUserCount > 0n && !listed) {
    die("this vault's deposit_user_list does not include the depositor");
  }

  const collateralAccount = await connection.getAccountInfo(state.collateralMint);
  if (collateralAccount === null) die("the vault's collateral mint is missing");
  const collateralProgram = (collateralAccount as { owner: PublicKey }).owner;
  const decimals = decodeMint((collateralAccount as { data: Buffer }).data).decimals;

  const shareAccount = await connection.getAccountInfo(shareMint);
  if (shareAccount === null) die("the vault's share mint is missing");
  const shareProgram = (shareAccount as { owner: PublicKey }).owner;
  const shareSupply = decodeMint((shareAccount as { data: Buffer }).data).supply;

  const amount = parseUnits(opts.amount as string, decimals, "amount");
  if (amount <= 0n) die("amount must be above 0");

  // shares = amount * rate / 1e9, floored, as `calculate_shares_from_amount`.
  const RATE_ONE = 1_000_000_000n;
  const quoted = (amount * state.rate) / RATE_ONE;
  if (quoted === 0n) die("this amount mints 0 shares at the current rate");
  const minShares =
    opts.minShares === undefined ? quoted : parseUnits(opts.minShares, decimals, "min-shares");

  // Mirrors the post-deposit check in `deposit_asset`, which ceils:
  // ceil((supply + minted) / rate), with rate in 1e9 fixed point.
  const tvlAfter = ((shareSupply + quoted) * RATE_ONE + state.rate - 1n) / state.rate;
  if (tvlAfter > state.maxTvl) {
    die(
      `this deposit would put TVL at ${formatUnits(tvlAfter, decimals)}, over the cap ` +
        `${formatUnits(state.maxTvl, decimals)}`,
    );
  }

  const depositorCollateral = associatedTokenAddress(wallet.publicKey, state.collateralMint, collateralProgram);
  const depositorShares = associatedTokenAddress(wallet.publicKey, shareMint, shareProgram);
  const held = await connection.getAccountInfo(depositorCollateral);
  if (held === null) die(`the depositor has no ${state.collateralMint.toBase58()} token account`);
  const balance = await connection.getTokenAccountBalance(depositorCollateral);
  if (BigInt(balance.value.amount) < amount) {
    die(
      `the depositor holds ${balance.value.uiAmountString} but is depositing ` +
        `${formatUnits(amount, decimals)}`,
    );
  }
  const sharesExist = (await connection.getAccountInfo(depositorShares)) !== null;
  ok("deposit allowed and funded");

  const ix = new TransactionInstruction({
    programId,
    // Order must match `DepositAsset` in instructions/deposit.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: pdas.vault, isSigner: false, isWritable: true },
      { pubkey: state.collateralMint, isSigner: false, isWritable: false },
      { pubkey: shareMint, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: vaultAccountPda(programId, pdas.vault, wallet.publicKey), isSigner: false, isWritable: true },
      { pubkey: depositUserEntry, isSigner: false, isWritable: false },
      { pubkey: depositorCollateral, isSigner: false, isWritable: true },
      { pubkey: depositorShares, isSigner: false, isWritable: true },
      { pubkey: collateralProgram, isSigner: false, isWritable: false },
      { pubkey: shareProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([instructionDiscriminator("deposit_asset"), u64le(amount), u64le(minShares)]),
  });

  const tx = new Transaction();
  if (!sharesExist) {
    tx.add(createAssociatedTokenAccountIdempotent(wallet.publicKey, wallet.publicKey, shareMint, shareProgram));
  }
  tx.add(ix);
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  info("");
  info(bold("  Deposit plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(24)} ${v}`);
  row("cluster", `${cluster}  (${rpcUrl})`);
  row("vault", `${state.name}  ${dim(pdas.vault.toBase58())}`);
  row("depositing", `${formatUnits(amount, decimals)}  ${dim(`(${amount} raw)`)}`);
  row("rate", fmtPercent(state.rate));
  row("shares quoted", `${formatUnits(quoted, decimals)}`);
  row("min shares", `${formatUnits(minShares, decimals)}`);
  row("share account", sharesExist ? depositorShares.toBase58() : `${depositorShares.toBase58()}  ${dim("(created here)")}`);
  row("TVL after", `${formatUnits(tvlAfter, decimals)} / ${formatUnits(state.maxTvl, decimals)}`);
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
  await confirm(cluster, `${formatUnits(amount, decimals)} into "${state.name}"`, opts.assumeYes);

  step(`Depositing on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, [wallet]);
  } catch (e) {
    printTxLogs(e);
    return die(`deposit failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const after = await connection.getTokenAccountBalance(depositorShares);
  const custody = await connection.getTokenAccountBalance(pdas.vaultCollateral);
  ok(`shares held: ${after.value.uiAmountString}`);
  ok(`vault custody: ${custody.value.uiAmountString}`);

  info("");
  info(`${green(bold("  Deposited"))} ${formatUnits(amount, decimals)} into "${state.name}"`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
}

runMain(main);
