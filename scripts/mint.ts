/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Mint a test collateral token to someone, so they can use a vault.
 *
 *   yarn mint --cluster testnet --to <pubkey> --amount 10000
 *   yarn mint --cluster testnet --to <pubkey> --amount 10000 --dry-run
 *
 * The companion to `create-collateral-mint`: that creates the mint and its
 * first supply, this tops anyone up afterwards. The wallet must still hold the
 * mint authority — `create-collateral-mint --mint-authority` may have moved or
 * revoked it, and a revoked one can never be restored.
 *
 * Recipients are usually fresh wallets, so the destination token account is
 * created here when missing and paid for by the wallet. Note the recipient is
 * then holding tokens with no SOL: they cannot transact until someone funds
 * them, which on testnet means a rate-limited airdrop.
 *
 * REFUSED ON MAINNET. Minting a collateral token on mainnet is not a thing
 * this tooling should make easy — real collateral is bridged or bought, and a
 * mint authority that can print it is a property of test deployments only.
 */

import { createInterface } from "node:readline/promises";

import { PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  MINT_SIZE,
  rpcUrlFor,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  bold,
  connect,
  createAssociatedTokenAccountIdempotent,
  decodeMint,
  die,
  dim,
  expandTilde,
  formatUnits,
  green,
  info,
  loadEnvFile,
  mintToChecked,
  ok,
  parseCluster,
  parseUnits,
  printTxLogs,
  readAnchorToml,
  resolveWallet,
  runMain,
  step,
  warn,
} from "./common";
import { readManifest } from "./deployments";

interface Options {
  cluster: Cluster;
  to: string;
  amount: string;
  envFile?: string;
  wallet?: string;
  mint?: string;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Mint a test collateral token to an address.

Usage
  yarn mint --cluster <name> --to <pubkey> --amount <tokens> [options]

Required
  -c, --cluster <name>     Target cluster. Never defaulted. Not mainnet.
  -t, --to <pubkey>        Who receives the tokens. Their associated token
                           account is created if it does not exist.
  -a, --amount <tokens>    How much, in whole tokens.

Options
  -e, --env-file <path>    Env file. Default: solana/.env if it exists.
  -w, --wallet <path>      Mint authority / payer. Default: the Anchor.toml
                           wallet.
  -m, --mint <pubkey>      The token to mint. Default: the only token in
                           deployments/<cluster>.json.
  -u, --url <rpc-url>      RPC endpoint. Default: the cluster's public one.
      --dry-run            Validate and simulate, send nothing.
  -y, --yes                Skip the confirmation prompt.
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
      case "-t": case "--to": o.to = next(i, arg); i++; break;
      case "-a": case "--amount": o.amount = next(i, arg); i++; break;
      case "-e": case "--env-file": o.envFile = expandTilde(next(i, arg)); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, arg); i++; break;
      case "-m": case "--mint": o.mint = next(i, arg); i++; break;
      case "-u": case "--url": o.url = next(i, arg); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }
  if (!cluster) { info(USAGE); info(""); die("--cluster is required"); }
  if (o.to === undefined) { info(USAGE); info(""); die("--to is required"); }
  if (o.amount === undefined) { info(USAGE); info(""); die("--amount is required"); }
  return { ...o, cluster: parseCluster(cluster as string) } as Options;
}

/** The mint to use: the flag, else the single token the manifest records. */
function resolveMint(cluster: Cluster, flag: string | undefined): PublicKey {
  if (flag !== undefined) {
    try {
      return new PublicKey(flag);
    } catch {
      return die(`--mint is not a valid address: ${flag}`);
    }
  }
  const tokens = Object.values(readManifest(cluster).tokens ?? {});
  if (tokens.length === 0) {
    return die(
      `no token recorded for ${cluster}. Create one with:\n` +
        `       yarn create-collateral-mint --cluster ${cluster}\n` +
        `       or name an existing one with --mint <pubkey>`,
    );
  }
  if (tokens.length > 1) {
    return die(
      `${cluster} has ${tokens.length} tokens recorded; name one with --mint <pubkey>:\n` +
        tokens.map((t) => `       ${t.symbol.padEnd(8)} ${t.mint}`).join("\n"),
    );
  }
  return new PublicKey((tokens[0] as { mint: string }).mint);
}

async function confirm(cluster: Cluster, what: string, assumeYes: boolean): Promise<void> {
  if (assumeYes) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const reply = await rl.question(`Mint ${what} on ${cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { cluster } = opts;
  if (cluster === "mainnet") {
    die(
      "refusing to mint on mainnet.\n" +
        "       This script exists to hand out test collateral. Real collateral is\n" +
        "       not minted by this tooling.",
    );
  }
  const rpcUrl = opts.url ?? rpcUrlFor(cluster);
  loadEnvFile(opts.envFile);

  step("Preflight");
  const anchorToml = readAnchorToml();
  const { wallet, source } = resolveWallet(opts.wallet, anchorToml);
  ok(`mint authority: ${wallet.publicKey.toBase58()}`);
  info(`       ${dim(source)}`);

  let recipient: PublicKey;
  try {
    recipient = new PublicKey(opts.to);
  } catch {
    return die(`--to is not a valid address: ${opts.to}`);
  }

  const connection = await connect(cluster, rpcUrl);
  const mint = resolveMint(cluster, opts.mint);
  const mintAccount = await connection.getAccountInfo(mint);
  if (mintAccount === null) die(`${mint.toBase58()} does not exist on ${cluster}`);

  // The token program that owns the mint, not an assumption: it is part of the
  // ATA's seeds, so guessing derives a different address.
  //
  // Checked before decoding, not after: `decodeMint` reads fixed offsets and
  // throws a raw RangeError on anything shorter, which is a stack trace rather
  // than an answer when someone mistypes --mint into another live account.
  const tokenProgram = (mintAccount as { owner: PublicKey }).owner;
  const data = (mintAccount as { data: Buffer }).data;
  if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
    die(
      `${mint.toBase58()} is not a token mint: it is owned by\n` +
        `       ${tokenProgram.toBase58()}, not a token program.`,
    );
  }

  // A classic SPL mint is exactly 82 bytes. A Token-2022 mint is 82 plus its
  // extensions, and carries AccountType::Mint (1) at offset 165 once extended.
  // Length alone is not enough: a token ACCOUNT is 165 bytes, which passes any
  // ">= 82" test and then decodes as nonsense - the clearest symptom of pasting
  // one here would be a mint-authority mismatch on garbage bytes.
  const ACCOUNT_TYPE_OFFSET = 165;
  const ACCOUNT_TYPE_MINT = 1;
  const isMint = tokenProgram.equals(TOKEN_PROGRAM_ID)
    ? data.length === MINT_SIZE
    : data.length === MINT_SIZE ||
      (data.length > ACCOUNT_TYPE_OFFSET &&
        data.readUInt8(ACCOUNT_TYPE_OFFSET) === ACCOUNT_TYPE_MINT);
  if (!isMint) {
    die(
      `${mint.toBase58()} is owned by a token program but is not a mint\n` +
        `       (${data.length} bytes). A token account is 165; did you pass one?`,
    );
  }
  const { decimals, mintAuthority } = decodeMint(data);
  if (mintAuthority === null) {
    die(`${mint.toBase58()} has no mint authority: its supply is fixed for good`);
  }
  if (!mintAuthority.equals(wallet.publicKey)) {
    die(
      `the mint authority is ${mintAuthority.toBase58()},\n` +
        `       but the wallet is ${wallet.publicKey.toBase58()}.\n` +
        `       Pass --wallet <keypair>, or set EMBER_WALLET.`,
    );
  }
  ok(`mint: ${mint.toBase58()}  ${dim(`${decimals} decimals`)}`);

  const amount = parseUnits(opts.amount, decimals, "amount");
  if (amount <= 0n) die("amount must be above 0");

  const destination = associatedTokenAddress(recipient, mint, tokenProgram);
  const existed = (await connection.getAccountInfo(destination)) !== null;
  if (!existed && !PublicKey.isOnCurve(recipient.toBytes())) {
    warn(
      `${recipient.toBase58()} is off the ed25519 curve, so it is a PDA rather than\n` +
        `         a wallet. Its token account is still created, but only its owning\n` +
        `         program can move the tokens.`,
    );
  }

  const tx = new Transaction()
    .add(createAssociatedTokenAccountIdempotent(wallet.publicKey, recipient, mint, tokenProgram))
    .add(mintToChecked(mint, destination, wallet.publicKey, amount, decimals, tokenProgram));
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  info("");
  info(bold("  Mint plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(22)} ${v}`);
  row("cluster", `${cluster}  (${rpcUrl})`);
  row("mint", mint.toBase58());
  row("recipient", recipient.toBase58());
  row(
    "token account",
    existed ? destination.toBase58() : `${destination.toBase58()}  ${dim("(created here)")}`,
  );
  row("amount", `${formatUnits(amount, decimals)}  ${dim(`(${amount} raw)`)}`);
  row("payer", wallet.publicKey.toBase58());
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
  await confirm(cluster, `${formatUnits(amount, decimals)} to ${recipient.toBase58()}`, opts.assumeYes);

  step(`Minting on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, [wallet]);
  } catch (e) {
    printTxLogs(e);
    return die(`mint failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const balance = await connection.getTokenAccountBalance(destination);
  ok(`recipient holds ${balance.value.uiAmountString}`);

  info("");
  info(`${green(bold("  Minted"))} ${formatUnits(amount, decimals)} to ${recipient.toBase58()}`);
  if (!existed) {
    info(
      dim(
        "  The recipient holds tokens but no SOL: they cannot transact until the\n" +
          "  address is funded.",
      ),
    );
  }
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) info(`  https://explorer.solana.com/tx/${signature}${suffix}`);
}

runMain(main);
