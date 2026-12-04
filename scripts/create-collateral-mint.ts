/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Create an SPL token to use as a vault's collateral, from a JSON config file.
 *
 *   yarn create-collateral-mint --cluster localnet
 *   yarn create-collateral-mint --cluster devnet --dry-run
 *
 * One transaction creates the mint, its Metaplex metadata (name, symbol,
 * URI), the recipient's associated token account, mints the initial supply,
 * and hands the mint authority to its final holder. Either all of it lands or
 * none of it does.
 *
 * The mint is a classic SPL Token mint, with its name and symbol in a Metaplex
 * Token Metadata account, which wallets and explorers read. --token-2022
 * creates it under Token-2022 instead, carrying them in its own metadata
 * extension (Metaplex's CreateMetadataAccountV3 refuses Token-2022 mints) and
 * no other extension.
 */

import { createInterface } from "node:readline/promises";

import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  type Cluster,
  WORKSPACE_DIR,
  EXPLORER_SUFFIX,
  MINT_SIZE,
  rpcUrlFor,
  TOKEN_2022_METADATA_MINT_SIZE,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  U64_MAX,
  associatedTokenAddress,
  bold,
  camelToEnv,
  configFromEnv,
  connect,
  createAssociatedTokenAccountIdempotent,
  decodeMint,
  decodeToken2022Metadata,
  die,
  dim,
  expandTilde,
  fmtSol,
  formatUnits,
  green,
  info,
  initializeMetadataPointer,
  initializeMint2,
  initializeTokenMetadata,
  loadEnvFile,
  mintToChecked,
  token2022AccountLen,
  tokenMetadataSize,
  ok,
  parseCluster,
  parsePubkey,
  parseUnits,
  printTxLogs,
  readAnchorToml,
  red,
  resolveKeypair,
  resolveWallet,
  runMain,
  setMintAuthority,
  step,
  warn,
  yellow,
} from "./common";
import { currentSlot, nowIso, updateManifest } from "./deployments";
import {
  MAX_NAME_LEN,
  MAX_SYMBOL_LEN,
  MAX_URI_LEN,
  assertMetadataProgram,
  checkLength,
  createMetadataAccountV3,
  decodeMetadata,
  metadataAddress,
} from "./metadata";

// --- token config file ---------------------------------------------------------

interface TokenConfigFile {
  name: string;
  symbol: string;
  decimals: number;
  uri?: string;
  initialSupply?: string | number;
  initialSupplyRecipient?: string;
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  updateAuthority?: string;
  isMutable?: boolean;
}

const REQUIRED_KEYS = ["name", "symbol", "decimals"] as const;
const OPTIONAL_KEYS = [
  "uri",
  "initialSupply",
  "initialSupplyRecipient",
  "mintAuthority",
  "freezeAuthority",
  "updateAuthority",
  "isMutable",
] as const;

/** Parsed and checked token parameters, with defaults resolved against the payer. */
interface TokenParams {
  name: string;
  symbol: string;
  uri: string;
  decimals: number;
  initialSupply: bigint;
  recipient: PublicKey;
  /** Final mint authority. `null` means revoked: the supply is fixed for good. */
  mintAuthority: PublicKey | null;
  freezeAuthority: PublicKey | null;
  updateAuthority: PublicKey;
  isMutable: boolean;
  metadata: boolean;
}

/**
 * The token config, entirely from the environment.
 *
 * Every key is `EMBER_TOKEN_<SCREAMING_SNAKE>`. Values come from `solana/.env`
 * (or `--env-file`) with the real environment winning.
 */
function readConfig(): TokenConfigFile {
  const known = [...REQUIRED_KEYS, ...OPTIONAL_KEYS] as const;
  const obj = configFromEnv("EMBER_TOKEN", known) as Record<string, unknown>;

  const missing = REQUIRED_KEYS.filter((k) => obj[k] === undefined);
  if (missing.length) {
    die(
      `missing ${missing.join(", ")}\n` +
        `       set ${missing.map((k) => `EMBER_TOKEN_${camelToEnv(k)}`).join(", ")}` +
        ` in solana/.env, or in the environment`,
    );
  }

  // Everything arrives as a string; these two are typed otherwise.
  if (typeof obj["decimals"] === "string") obj["decimals"] = Number(obj["decimals"]);
  if (typeof obj["isMutable"] === "string") obj["isMutable"] = obj["isMutable"] === "true";

  return obj as unknown as TokenConfigFile;
}

function parseTokenParams(file: TokenConfigFile, payer: PublicKey, metadata: boolean): TokenParams {
  const name = String(file.name);
  const symbol = String(file.symbol);
  const uri = String(file.uri ?? "");
  if (metadata) {
    checkLength(name, MAX_NAME_LEN, "name");
    checkLength(symbol, MAX_SYMBOL_LEN, "symbol");
    checkLength(uri, MAX_URI_LEN, "uri");
    if (!name.trim()) die("name must not be empty");
    if (!symbol.trim()) die("symbol must not be empty");
  }

  const decimals = file.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    die(`decimals must be a whole number from 0 to 255, got ${JSON.stringify(decimals)}`);
  }
  if (decimals > 18) warn(`decimals = ${decimals} is unusual; most tokens use 6 or 9`);

  const initialSupply = parseUnits(file.initialSupply ?? "0", decimals, "initialSupply");
  if (initialSupply > U64_MAX) die("initialSupply does not fit in a u64 at these decimals");

  // A missing authority defaults to the payer; an explicit null means none.
  const optionalKey = (v: string | null | undefined, what: string): PublicKey | null =>
    v === undefined ? payer : v === null ? null : parsePubkey(v, what);

  const mintAuthority = optionalKey(file.mintAuthority, "mintAuthority");
  if (mintAuthority === null && initialSupply === 0n) {
    die("mintAuthority is null and initialSupply is 0: the token could never have any supply");
  }

  const freezeAuthority =
    file.freezeAuthority === undefined ? null : optionalKey(file.freezeAuthority, "freezeAuthority");

  if (file.isMutable !== undefined && typeof file.isMutable !== "boolean") {
    die("isMutable must be true or false");
  }

  return {
    name,
    symbol,
    uri,
    decimals,
    initialSupply,
    recipient: file.initialSupplyRecipient ? parsePubkey(file.initialSupplyRecipient, "initialSupplyRecipient") : payer,
    mintAuthority,
    freezeAuthority,
    updateAuthority: file.updateAuthority ? parsePubkey(file.updateAuthority, "updateAuthority") : payer,
    isMutable: file.isMutable ?? true,
    metadata,
  };
}

// --- CLI ---------------------------------------------------------------------

interface Options {
  cluster: Cluster;
  envFile?: string;
  url?: string;
  wallet?: string;
  mintKeypair?: string;
  noMetadata: boolean;
  token2022: boolean;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Create an SPL token to use as vault collateral, from a JSON config file.

Usage
  yarn create-collateral-mint --cluster <localnet|devnet|testnet|mainnet> [options]

Required
  -c, --cluster <name>        Target cluster. Never defaulted.
  -e, --env-file <path>       Env file to load. Default: solana/.env if it
                              exists. Real environment variables win.

Options
  -u, --url <rpc-url>         RPC endpoint. Default: the cluster's public endpoint.
  -w, --wallet <path>         Payer, and the default for every authority the
                              config leaves out. Default: the [provider] wallet
                              in Anchor.toml.
  -m, --mint-keypair <path>   Keypair for the new mint, e.g. a vanity address.
                              Default: a fresh random keypair.
      --no-metadata           Skip the Metaplex metadata account (no on-chain
                              name, symbol or URI).
      --token-2022            Create the mint under Token-2022, with its metadata
                              in the mint itself and no other extension.
                              Default: classic SPL Token.
      --dry-run               Validate and simulate, send nothing.
  -y, --yes                   Skip the confirmation prompt. Ignored on mainnet,
                              which always requires typed confirmation.
  -h, --help                  Show this help.

Examples
  yarn create-collateral-mint --cluster localnet
  yarn create-collateral-mint --cluster devnet --dry-run

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  let cluster: string | undefined;
  let envFile: string | undefined;
  let url: string | undefined;
  let wallet: string | undefined;
  let mintKeypair: string | undefined;
  let noMetadata = false;
  let token2022 = false;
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
      case "-u": case "--url": url = next(i, arg); i++; break;
      case "-w": case "--wallet": wallet = next(i, arg); i++; break;
      case "-m": case "--mint-keypair": mintKeypair = next(i, arg); i++; break;
      case "--no-metadata": noMetadata = true; break;
      case "--token-2022": token2022 = true; break;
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

  return {
    cluster: parseCluster(cluster as string),
    envFile: envFile === undefined ? undefined : expandTilde(envFile),
    url,
    wallet,
    mintKeypair,
    noMetadata,
    token2022,
    dryRun,
    assumeYes,
  };
}

async function confirm(cluster: Cluster, symbol: string, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This creates the token ${symbol} on MAINNET.`)));
      const reply = await rl.question(`Type ${bold("create token on mainnet")} to continue: `);
      if (reply.trim() !== "create token on mainnet") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`Create this token on ${cluster}? [y/N] `);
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

  const envFile = loadEnvFile(opts.envFile);

  step("Preflight");

  const file = readConfig();
  const { wallet, source: walletSource } = resolveWallet(opts.wallet, readAnchorToml());
  const payer = wallet.publicKey;
  const params = parseTokenParams(file, payer, !opts.noMetadata);
  ok(envFile === null ? "config: from the environment" : `config: ${envFile.replace(`${WORKSPACE_DIR}/`, "")} + the environment`);
  ok(`payer: ${payer.toBase58()}`);
  info(`       ${dim(walletSource)}`);

  const connection = await connect(cluster, rpcUrl);
  ok(`cluster: ${cluster} (${rpcUrl}) reachable`);
  if (params.metadata && !opts.token2022) {
    await assertMetadataProgram(connection, cluster);
    ok("Metaplex Token Metadata program present");
  }
  if (params.metadata && opts.token2022 && !params.isMutable) {
    die("an immutable Token-2022 metadata is not supported here; leave EMBER_TOKEN_IS_MUTABLE unset");
  }

  const mint = opts.mintKeypair ?? process.env["EMBER_MINT_KEYPAIR"]
      ? resolveKeypair({ flagPath: opts.mintKeypair, envName: "EMBER_MINT_KEYPAIR", what: "mint" }).keypair
      : Keypair.generate();
  if ((await connection.getAccountInfo(mint.publicKey)) !== null) {
    die(`mint ${mint.publicKey.toBase58()} already exists; use a fresh keypair`);
  }

  const tokenProgram = opts.token2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;

  // --- transaction ---
  //
  // The payer is the mint authority while the transaction runs, because
  // creating metadata and minting both need the mint authority's signature.
  // The last instruction hands it to its final holder, or revokes it.

  // A Token-2022 mint holds its own metadata: the pointer must precede
  // InitializeMint2, the metadata follow it, and the account is funded up
  // front for the size the metadata grows it to.
  const inMintMetadata = opts.token2022 && params.metadata;
  const space = inMintMetadata ? TOKEN_2022_METADATA_MINT_SIZE : MINT_SIZE;
  const fundedFor = inMintMetadata
    ? token2022AccountLen(space + tokenMetadataSize(params.name, params.symbol, params.uri))
    : space;
  const tx = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: payer,
      newAccountPubkey: mint.publicKey,
      lamports: await connection.getMinimumBalanceForRentExemption(fundedFor),
      space,
      programId: tokenProgram,
    }),
  );
  if (inMintMetadata) {
    tx.add(initializeMetadataPointer(mint.publicKey, params.updateAuthority, mint.publicKey));
  }
  tx.add(initializeMint2(mint.publicKey, params.decimals, payer, params.freezeAuthority, tokenProgram));
  if (inMintMetadata) {
    tx.add(initializeTokenMetadata(mint.publicKey, params.updateAuthority, payer, params));
  } else if (params.metadata) {
    tx.add(createMetadataAccountV3(params, mint.publicKey, payer, payer));
  }
  const recipientAta = associatedTokenAddress(params.recipient, mint.publicKey, tokenProgram);
  if (params.initialSupply > 0n) {
    tx.add(
      createAssociatedTokenAccountIdempotent(payer, params.recipient, mint.publicKey, tokenProgram),
      mintToChecked(mint.publicKey, recipientAta, payer, params.initialSupply, params.decimals, tokenProgram),
    );
  }
  if (params.mintAuthority === null || !params.mintAuthority.equals(payer)) {
    tx.add(setMintAuthority(mint.publicKey, payer, params.mintAuthority, tokenProgram));
  }

  tx.feePayer = payer;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(wallet, mint);

  // --- plan ---

  const balance = await connection.getBalance(payer);
  const key = (k: PublicKey | null, none: string) => (k ? k.toBase58() : none);

  info("");
  info(bold("  Token plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(24)} ${v}`);
  row("cluster", `${cluster}  (${rpcUrl})`);
  row("mint (new)", mint.publicKey.toBase58());
  row(
    "token program",
    !opts.token2022
      ? "SPL Token (classic)"
      : params.metadata
        ? "Token-2022 (metadata pointer and metadata, no other extension)"
        : "Token-2022 (no extensions)",
  );
  if (params.metadata) {
    row("name", params.name);
    row("symbol", params.symbol);
    row("uri", params.uri || dim("(empty)"));
    row(
      "metadata account",
      opts.token2022 ? "the mint itself (Token-2022 metadata)" : metadataAddress(mint.publicKey).toBase58(),
    );
    row("update authority", params.updateAuthority.toBase58());
    row("metadata mutable", String(params.isMutable));
  } else {
    row("metadata", "none (--no-metadata)");
  }
  row("decimals", String(params.decimals));
  row(
    "initial supply",
    params.initialSupply > 0n
      ? `${formatUnits(params.initialSupply, params.decimals)}  ${dim(`(${params.initialSupply} raw)`)}`
      : "0",
  );
  if (params.initialSupply > 0n) {
    row("recipient", params.recipient.toBase58());
    row("recipient token account", recipientAta.toBase58());
  }
  row("mint authority", key(params.mintAuthority, "none - supply fixed for good"));
  row("freeze authority", key(params.freezeAuthority, "none"));
  row("payer balance", `${fmtSol(balance)} SOL`);
  info("");

  if (params.freezeAuthority) {
    warn(
      "a freeze authority can freeze ANY account holding this token, including a\n" +
        "         vault's collateral custody account, which would lock every deposit\n" +
        "         in that vault. Leave it null unless you need it.",
    );
  }
  if (params.metadata && params.isMutable) {
    info(`  ${yellow("note:")} the update authority can change the name, symbol and URI later.`);
    info("");
  }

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

  await confirm(cluster, params.symbol, opts.assumeYes);

  // --- send ---

  step(`Creating token on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, [wallet, mint]);
  } catch (e) {
    printTxLogs(e);
    if (balance === 0) {
      warn(`the payer has no SOL. Top up with:  solana airdrop 1 ${payer.toBase58()} --url ${rpcUrl}`);
    }
    return die(`token creation failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const mintAccount = await connection.getAccountInfo(mint.publicKey);
  if (mintAccount === null) die("transaction confirmed but the mint is not on chain");
  const onChain = decodeMint((mintAccount as { data: Buffer }).data);
  const sameKey = (a: PublicKey | null, b: PublicKey | null) => (a && b ? a.equals(b) : a === b);
  if (
    onChain.decimals !== params.decimals ||
    onChain.supply !== params.initialSupply ||
    !sameKey(onChain.mintAuthority, params.mintAuthority) ||
    !sameKey(onChain.freezeAuthority, params.freezeAuthority)
  ) {
    die("the mint on chain does not match the config that was sent");
  }
  if (params.metadata) {
    const metadataAccount = opts.token2022
      ? mintAccount
      : await connection.getAccountInfo(metadataAddress(mint.publicKey));
    if (metadataAccount === null) die("transaction confirmed but the metadata account is not on chain");
    const data = (metadataAccount as { data: Buffer }).data;
    const md = opts.token2022 ? decodeToken2022Metadata(data) : decodeMetadata(data);
    if (md === null) die("transaction confirmed but the mint carries no metadata");
    if (md.name !== params.name || md.symbol !== params.symbol || md.uri !== params.uri) {
      die("the metadata on chain does not match the config that was sent");
    }
  }
  ok(params.metadata ? "mint and metadata on chain match the config" : "mint on chain matches the config");

  const mintSlot = await currentSlot(connection);
  const recorded = updateManifest(cluster, (m) => {
    m.tokens ??= {};
    m.tokens[params.symbol] = {
      mint: mint.publicKey.toBase58(),
      symbol: params.symbol,
      name: params.name,
      decimals: params.decimals,
      mintAuthority: params.mintAuthority === null ? null : params.mintAuthority.toBase58(),
      freezeAuthority: params.freezeAuthority === null ? null : params.freezeAuthority.toBase58(),
      tokenProgram: tokenProgram.toBase58(),
      createdAt: nowIso(),
      slot: mintSlot,
    };
  });
  ok(`recorded in ${recorded.replace(`${WORKSPACE_DIR}/`, "")}`);

  info("");
  info(`${green(bold("  Created"))} ${params.metadata ? `${params.symbol} ` : ""}${mint.publicKey.toBase58()} on ${cluster}`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) {
    info(`  https://explorer.solana.com/address/${mint.publicKey.toBase58()}${suffix}`);
  }
  info(`
  To create a vault with it, set this in the vault config:

    "collateralMint": "${mint.publicKey.toBase58()}"`);
}

runMain(main);
