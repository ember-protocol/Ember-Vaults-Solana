/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Create a vault from a JSON config file.
 *
 *   yarn create-vault --cluster localnet
 *   yarn create-vault --cluster mainnet --dry-run
 *
 * create_vault needs a receipt (share) mint whose mint authority is already
 * the vault PDA, and the vault PDA is derived from that mint's address. So
 * this script generates the share mint keypair, derives the PDA, and sends one
 * transaction that creates the mint, names it, and then creates the vault.
 * Either all of it lands or none of it does.
 *
 * The share mint is a classic SPL Token mint, which has no room for a name or
 * a symbol, so those go in a Metaplex Token Metadata account - the EVM
 * `__ERC20_init(params.name, params.receiptTokenSymbol)` equivalent. Writing
 * it needs the mint authority's signature, and the vault PDA can only sign
 * from inside the program, so the payer holds that authority across the
 * metadata instruction and hands it over immediately after, in the same
 * transaction.
 *
 * Vault parameters come from the environment rather than flags so the values
 * for a real cluster can be reviewed and kept in version control. See
 * .env.example and the README.
 */

import { createInterface } from "node:readline/promises";

import {
  type Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  type Cluster,
  WORKSPACE_DIR,
  EXPLORER_SUFFIX,
  rpcUrlFor,
  MINT_SIZE,
  SEEDS,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  U64_MAX,
  accountDiscriminator,
  assertProgramDeployed,
  bold,
  camelToEnv,
  configFromEnv,
  connect,
  decodeMint,
  decodeToken2022Metadata,
  eventCpiAccounts,
  die,
  dim,
  expandTilde,
  fetchProtocolConfig,
  fmtMs,
  fmtPercent,
  fmtSol,
  formatUnits,
  green,
  info,
  initializeMetadataPointer,
  initializeMint2,
  initializePermanentDelegate,
  initializeTokenMetadata,
  instructionDiscriminator,
  loadEnvFile,
  ok,
  parseCluster,
  permanentDelegateOf,
  parsePubkey,
  parseUnits,
  printTxLogs,
  protocolConfigPda,
  readAnchorToml,
  red,
  resolveKeypair,
  resolveProgramId,
  resolveWallet,
  runMain,
  setMintAuthority,
  token2022MintSize,
  token2022AccountLen,
  tokenMetadataSize,
  step,
  u32le,
  u64le,
  warn,
} from "./common";
import { currentSlot, matchVaults, nowIso, readManifest, updateManifest, vaultKey } from "./deployments";
import {
  type MetadataArgs,
  MAX_NAME_LEN as MAX_METADATA_NAME_LEN,
  assertMetadataProgram,
  checkMetadata,
  createMetadataAccountV3,
  decodeMetadata,
  metadataAddress,
} from "./metadata";

/** Capacity bounds and limits from constants.rs. */
const MAX_NAME_LEN = 64;
const MAX_SUB_ACCOUNTS = 16;
const PERCENT_DECIMALS = 7; // 1% = 1e7 in the program's 1e9 fixed-point

// --- vault config file ---------------------------------------------------------

interface VaultConfigFile {
  name: string;
  collateralMint: string;
  admin: string;
  operator: string;
  subAccounts?: string[];
  /** Optional. Omit or leave empty to set it later with update_vault_rate_manager. */
  rateManager?: string;
  feePercentage: string | number;
  maxRateChangePerUpdate: string | number;
  rateUpdateInterval: string | number;
  maxTvl: string | number;
  minWithdrawalShares: string | number;
  /** Share token name. Optional: defaults to `name`, when it fits in 32 bytes. */
  shareName?: string;
  /** Share token symbol, e.g. "emUSDC". Required unless --no-metadata. */
  shareSymbol?: string;
  /** Optional off-chain JSON holding the icon and description. */
  shareUri?: string;
  /** Who may later change the share token name, symbol and URI. Defaults to `admin`. */
  shareUpdateAuthority?: string;
  /** Whether that is possible at all. Defaults to true. */
  shareMutable?: boolean | string;
  /**
   * Make the shares a permissioned asset. Defaults to false.
   *
   * Requires the share mint to already name the vault PDA as its freeze
   * authority, which can only be arranged when the mint is created and never
   * afterwards. With a Token-2022 mint whose permanent delegate is also the
   * vault, shares can be seized as well as frozen.
   */
  permissioned?: boolean | string;
  /**
   * Also let the vault SEIZE shares, not only freeze them. Defaults to false.
   *
   * Requires `permissioned`. Seizure runs on a Token-2022 permanent delegate
   * that is the vault PDA, so the share mint is created on Token-2022 rather
   * than classic SPL. Like `permissioned`, this is fixed when the mint is
   * created: the extension can never be added afterwards.
   */
  seizable?: boolean | string;
}

const CONFIG_KEYS: (keyof VaultConfigFile)[] = [
  "name",
  "collateralMint",
  "admin",
  "operator",
  "subAccounts",
  "rateManager",
  "feePercentage",
  "maxRateChangePerUpdate",
  "rateUpdateInterval",
  "maxTvl",
  "minWithdrawalShares",
  "shareName",
  "shareSymbol",
  "shareUri",
  "shareUpdateAuthority",
  "shareMutable",
  "permissioned",
  "seizable",
];

/** Parsed and range-checked arguments, in the program's raw units. */
interface VaultParams {
  name: string;
  collateralMint: PublicKey;
  admin: PublicKey;
  operator: PublicKey;
  subAccounts: PublicKey[];
  /** `PublicKey.default` when unset; the admin can wire it up later. */
  rateManager: PublicKey;
  feePercentage: bigint;
  maxRateChangePerUpdate: bigint;
  rateUpdateInterval: bigint;
  maxTvl: bigint;
  minWithdrawalShares: bigint;
  /**
   * Whether the share mint names the vault PDA as its freeze authority, so
   * shares can be frozen, thawed and (with a permanent delegate) seized.
   * Fixed here forever: a mint with no freeze authority can never gain one.
   */
  permissioned: boolean;
  /**
   * Whether a fresh share mint is created on Token-2022 with the vault PDA as
   * its permanent delegate, which is what `seize_shares` needs. Implies
   * `permissioned`.
   */
  seizable: boolean;
  /** Share token metadata, or null when --no-metadata was passed. */
  shareMetadata: MetadataArgs | null;
}

/**
 * The vault config, entirely from the environment.
 *
 * Every key is `EMBER_VAULT_<SCREAMING_SNAKE>`, so `collateralMint` is
 * `EMBER_VAULT_COLLATERAL_MINT`. `EMBER_VAULT_SUB_ACCOUNTS` is a
 * comma-separated list. Values come from `solana/.env` (or `--env-file`) with
 * the real environment winning, so CI overrides a committed default without
 * editing it.
 */
function readConfig(): VaultConfigFile {
  const obj = configFromEnv("EMBER_VAULT", CONFIG_KEYS, ["subAccounts"]) as Record<string, unknown>;

  const OPTIONAL: (keyof VaultConfigFile)[] = [
    "subAccounts",
    "rateManager",
    // Checked in parseVaultParams, which knows whether metadata is wanted.
    "shareName",
    "shareSymbol",
    "shareUri",
    "shareUpdateAuthority",
    "shareMutable",
    "permissioned",
    "seizable",
  ];
  const missing = CONFIG_KEYS.filter((k) => !OPTIONAL.includes(k) && obj[k] === undefined);
  if (missing.length) {
    die(
      `missing ${missing.join(", ")}\n` +
        `       set ${missing.map((k) => `EMBER_VAULT_${camelToEnv(k)}`).join(", ")}` +
        ` in solana/.env, or in the environment`,
    );
  }

  return obj as unknown as VaultConfigFile;
}

/** "90s", "30m", "1h", "1d", or a bare number of milliseconds. */
function parseDuration(value: string | number, what: string): bigint {
  const m = /^(\d+)\s*(ms|s|m|h|d)?$/.exec(String(value).trim());
  if (!m) return die(`${what}: '${value}' is not a duration (e.g. 3600000, 90s, 30m, 1h, 1d)`);
  const ms = { ms: 1n, s: 1_000n, m: 60_000n, h: 3_600_000n, d: 86_400_000n }[m[2] ?? "ms"] as bigint;
  return BigInt(m[1] as string) * ms;
}

/**
 * Mirrors create_vault's own checks, so a bad config fails here with a clear
 * message instead of as an error code from simulation.
 */
function parseVaultParams(
  file: VaultConfigFile,
  shareDecimals: number | null,
  metadata: boolean,
): VaultParams {
  const name = String(file.name);
  if (Buffer.byteLength(name, "utf8") > MAX_NAME_LEN) {
    die(`name is ${Buffer.byteLength(name, "utf8")} bytes; the limit is ${MAX_NAME_LEN}`);
  }

  const admin = parsePubkey(file.admin, "admin");
  const operator = parsePubkey(file.operator, "operator");
  if (admin.equals(operator)) die("admin and operator must be different");

  const subAccounts = (file.subAccounts ?? []).map((s, i) => parsePubkey(s, `subAccounts[${i}]`));
  if (subAccounts.length > MAX_SUB_ACCOUNTS) {
    die(`${subAccounts.length} sub-accounts; the limit is ${MAX_SUB_ACCOUNTS}`);
  }
  const seen = new Set<string>();
  for (const a of subAccounts) {
    const k = a.toBase58();
    if (a.equals(PublicKey.default)) die("subAccounts must not contain the default pubkey");
    if (seen.has(k)) die(`subAccounts lists ${k} twice`);
    if (a.equals(admin) || a.equals(operator)) die(`${k} is the admin or operator; it cannot be a sub-account`);
    seen.add(k);
  }

  // Optional. Unset means the admin wires it up later with
  // update_vault_rate_manager; until then nobody can move the rate.
  const rateManager =
    file.rateManager === undefined || file.rateManager === ""
      ? PublicKey.default
      : parsePubkey(file.rateManager, "rateManager");
  if (!rateManager.equals(PublicKey.default)) {
    if (rateManager.equals(admin) || rateManager.equals(operator)) {
      die("rateManager must differ from the admin and the operator");
    }
    if (subAccounts.some((a) => a.equals(rateManager))) {
      die("rateManager must not also be a sub-account");
    }
  }

  const feePercentage = parseUnits(file.feePercentage, PERCENT_DECIMALS, "feePercentage");

  const maxRateChangePerUpdate = parseUnits(
    file.maxRateChangePerUpdate,
    PERCENT_DECIMALS,
    "maxRateChangePerUpdate",
  );
  if (maxRateChangePerUpdate === 0n || maxRateChangePerUpdate >= 100n * 10n ** 7n) {
    die("maxRateChangePerUpdate must be above 0% and below 100%");
  }

  const rateUpdateInterval = parseDuration(file.rateUpdateInterval, "rateUpdateInterval");

  // Amounts are in whole tokens; the share mint is created with the
  // collateral's decimals. Before the mint is read, parse with 0 decimals
  // only to validate shape.
  const decimals = shareDecimals ?? 0;
  const maxTvl = shareDecimals === null ? 1n : parseUnits(file.maxTvl, decimals, "maxTvl");
  const minWithdrawalShares =
    shareDecimals === null ? 1n : parseUnits(file.minWithdrawalShares, decimals, "minWithdrawalShares");
  if (maxTvl === 0n) die("maxTvl must be above 0");
  if (minWithdrawalShares === 0n) die("minWithdrawalShares must be above 0");
  if (maxTvl > U64_MAX) die("maxTvl does not fit in a u64 at this token's decimals");
  if (minWithdrawalShares > U64_MAX) die("minWithdrawalShares does not fit in a u64 at this token's decimals");

  const parseFlag = (value: boolean | string | undefined, what: string): boolean => {
    if (value !== undefined && typeof value !== "boolean" && value !== "true" && value !== "false") {
      die(`${what} must be true or false`);
    }
    return value === true || value === "true";
  };
  const permissioned = parseFlag(file.permissioned, "permissioned");
  const seizable = parseFlag(file.seizable, "seizable");
  if (seizable && !permissioned) {
    die(
      "seizable requires permissioned.\n" +
        "       Seizure needs the vault to be the mint's permanent delegate, and a\n" +
        "       vault that cannot freeze has no business taking shares either.",
    );
  }

  return {
    name,
    permissioned,
    seizable,
    collateralMint: parsePubkey(file.collateralMint, "collateralMint"),
    admin,
    operator,
    subAccounts,
    rateManager,
    feePercentage,
    maxRateChangePerUpdate,
    rateUpdateInterval,
    maxTvl,
    minWithdrawalShares,
    shareMetadata: parseShareMetadata(file, admin, metadata),
  };
}

/**
 * Name, symbol and URI for the share token, or null when --no-metadata was
 * passed.
 *
 * A classic SPL mint has no room for any of this, so it goes in a Metaplex
 * Token Metadata account. EVM takes the same two strings as deploy
 * parameters: `__ERC20_init(params.name, params.receiptTokenSymbol)`, where
 * the vault name doubles as the receipt token name. This mirrors that, with
 * `shareName` available for when the vault name is too long for Metaplex's
 * 32-byte limit.
 */
function parseShareMetadata(
  file: VaultConfigFile,
  admin: PublicKey,
  metadata: boolean,
): MetadataArgs | null {
  if (!metadata) {
    for (const k of ["shareName", "shareSymbol", "shareUri", "shareUpdateAuthority"] as const) {
      if (file[k] !== undefined && file[k] !== "") {
        warn(`--no-metadata was passed, so ${camelToEnv(k)} is ignored`);
      }
    }
    return null;
  }

  const symbol = String(file.shareSymbol ?? "");
  if (!symbol) {
    die(
      `the share token has no symbol\n` +
        `       Set EMBER_VAULT_SHARE_SYMBOL (e.g. emUSDC), or pass --no-metadata to\n` +
        `       create the share token without a name and symbol.`,
    );
  }

  const explicitName = String(file.shareName ?? "");
  const name = explicitName || String(file.name);
  if (!explicitName && Buffer.byteLength(name, "utf8") > MAX_METADATA_NAME_LEN) {
    die(
      `the vault name is ${Buffer.byteLength(name, "utf8")} bytes, over Metaplex's ` +
        `${MAX_METADATA_NAME_LEN}-byte limit\n` +
        `       Set EMBER_VAULT_SHARE_NAME to a shorter name for the share token.`,
    );
  }

  const uri = String(file.shareUri ?? "");
  checkMetadata(name, symbol, uri);

  const mutable = file.shareMutable;
  if (mutable !== undefined && typeof mutable !== "boolean" && mutable !== "true" && mutable !== "false") {
    die("shareMutable must be true or false");
  }

  // The vault admin owns the share token's identity, not whoever paid for the
  // transaction.
  const updateAuthority = file.shareUpdateAuthority
    ? parsePubkey(file.shareUpdateAuthority, "shareUpdateAuthority")
    : admin;

  return {
    name,
    symbol,
    uri,
    updateAuthority,
    isMutable: mutable === undefined ? true : mutable === true || mutable === "true",
  };
}

/**
 * Checks a pre-provisioned share mint before `create_vault` sees it.
 *
 * The program enforces all of this too, but through account constraints whose
 * failure reads as a bare `InvalidAccount`. Operators provision these mints by
 * hand, so the mistakes are worth naming.
 */
function checkAdoptedShareMint(
  account: { owner: PublicKey; data: Buffer },
  mint: PublicKey,
  vault: PublicKey,
  collateralDecimals: number,
  params: { permissioned: boolean; seizable: boolean },
): void {
  const isToken2022 = account.owner.equals(TOKEN_2022_PROGRAM_ID);
  if (!isToken2022 && !account.owner.equals(TOKEN_PROGRAM_ID)) {
    die(`share mint ${mint.toBase58()} is not owned by a token program`);
  }
  if (account.data.length < MINT_SIZE) {
    die(`share mint ${mint.toBase58()} is too small to be a mint`);
  }
  // Classic mint layout, which Token-2022 shares for its first 82 bytes.
  const mintAuthority = readOptionPubkey(account.data, 0);
  const supply = account.data.readBigUInt64LE(36);
  const initialized = account.data.readUInt8(45) === 1;
  const freezeAuthority = readOptionPubkey(account.data, 46);

  if (!initialized) die(`share mint ${mint.toBase58()} is not initialized`);
  if (supply !== 0n) {
    die(`share mint ${mint.toBase58()} has supply ${supply}; it must be empty`);
  }
  if (mintAuthority === null || !mintAuthority.equals(vault)) {
    die(
      `share mint ${mint.toBase58()} must have the vault as its mint authority.\n` +
        `       expected ${vault.toBase58()}, found ${mintAuthority?.toBase58() ?? "none"}`,
    );
  }
  if (freezeAuthority === null || !freezeAuthority.equals(vault)) {
    die(
      `a permissioned share mint must have the vault as its freeze authority.\n` +
        `       expected ${vault.toBase58()}, found ${freezeAuthority?.toBase58() ?? "none"}\n` +
        `       This cannot be fixed after the fact: a mint with no freeze authority\n` +
        `       can never be given one. Provision a new mint.`,
    );
  }
  // The program reads amounts in RAW units on both sides and prices them
  // against a 1e9 rate, so 1:1 means one raw share per raw collateral unit.
  // Different decimals do not break the arithmetic, but every wallet then
  // displays the share balance off by a factor of ten per step. The fresh
  // path cannot get this wrong - it mints at the collateral's decimals - so
  // it is only reachable here.
  const decimals = account.data.readUInt8(44);
  if (decimals !== collateralDecimals) {
    die(
      `share mint ${mint.toBase58()} has ${decimals} decimals, collateral has ${collateralDecimals}.\n` +
        `       The rate is raw-units-per-raw-unit, so the share balance would read\n` +
        `       ${Math.abs(decimals - collateralDecimals)} decimal place(s) out in every wallet. Provision a new mint.`,
    );
  }

  // `create_vault` refuses a delegate held by anyone BUT the vault; it admits
  // a mint with none, which is a freeze-only vault. That is a real
  // configuration, so a missing delegate is only fatal when `seizable` asked
  // for one. Otherwise it is worth saying out loud, because the alternative
  // is finding out at the first seizure.
  const delegate = permanentDelegateOf(account.data, account.owner);
  if (delegate !== null && !delegate.equals(vault)) {
    die(
      `share mint ${mint.toBase58()} has a permanent delegate that is not the vault.\n` +
        `       found ${delegate.toBase58()}, expected ${vault.toBase58()}\n` +
        `       That key could move or burn any holder's shares, including the vault's\n` +
        `       own escrow. create_vault rejects this on chain too.`,
    );
  }
  if (params.seizable && delegate === null) {
    die(
      `seizable is set, but share mint ${mint.toBase58()} has no permanent delegate.\n` +
        `       ${isToken2022 ? "This Token-2022 mint was initialized without the extension." : "A classic SPL mint cannot carry one at all."}\n` +
        `       It cannot be added now - the extension is only settable while the mint\n` +
        `       is being initialized. Provision a new mint, or unset seizable.`,
    );
  }
  // And the other way round, which is the dangerous direction. `seizable` is a
  // config key, not on-chain state: the program lets the vault seize whenever
  // the mint delegates to it, whatever the config said. Adopting a delegating
  // mint with `seizable: false` would therefore create a vault the operator
  // believes can only freeze, while its admin can take shares outright.
  if (!params.seizable && delegate !== null) {
    die(
      `seizable is false, but share mint ${mint.toBase58()} already names the vault\n` +
        `       as its permanent delegate, so the vault admin CAN seize shares.\n` +
        `       The delegate cannot be removed from a live mint, and nothing on chain\n` +
        `       records the config's intent, so this vault would be seizable in fact\n` +
        `       and freeze-only on paper.\n` +
        `       Set seizable: true to accept that, or provision a mint without a delegate.`,
    );
  }

  ok(`share mint ${mint.toBase58()} adopted (${isToken2022 ? "Token-2022" : "SPL Token"})`);
  if (params.permissioned) {
    info(
      delegate !== null
        ? "       permanent delegate is the vault: shares can be frozen, thawed and seized."
        : "       no permanent delegate: shares can be frozen and thawed, but never seized.\n" +
          "       This cannot be changed later.",
    );
  }
}

/** A borsh `Option<Pubkey>` at `offset`: a 4-byte tag then the key. */
function readOptionPubkey(data: Buffer, offset: number): PublicKey | null {
  if (data.readUInt32LE(offset) === 0) return null;
  return new PublicKey(data.subarray(offset + 4, offset + 36));
}

// --- instruction encoding --------------------------------------------------------

/** Borsh-encoded arguments, in the order of `create_vault` in lib.rs. */
function encodeCreateVaultArgs(p: VaultParams): Buffer {
  const name = Buffer.from(p.name, "utf8");
  return Buffer.concat([
    instructionDiscriminator("create_vault"),
    u32le(name.length),
    name,
    p.admin.toBuffer(),
    p.operator.toBuffer(),
    u64le(p.maxRateChangePerUpdate),
    u64le(p.feePercentage),
    u64le(p.minWithdrawalShares),
    u64le(p.rateUpdateInterval),
    u64le(p.maxTvl),
    u32le(p.subAccounts.length),
    ...p.subAccounts.map((a) => a.toBuffer()),
    p.rateManager.toBuffer(),
    Buffer.from([p.permissioned ? 1 : 0]),
  ]);
}

interface VaultAddresses {
  vault: PublicKey;
  vaultCollateral: PublicKey;
  vaultPendingShares: PublicKey;
  withdrawalQueue: PublicKey;
}

function deriveVaultAddresses(programId: PublicKey, shareMint: PublicKey): VaultAddresses {
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const vault = pda(SEEDS.vault, shareMint.toBuffer());
  return {
    vault,
    vaultCollateral: pda(SEEDS.vaultCollateral, vault.toBuffer()),
    vaultPendingShares: pda(SEEDS.vaultPendingShares, vault.toBuffer()),
    withdrawalQueue: pda(SEEDS.withdrawalQueue, vault.toBuffer()),
  };
}

// --- on-chain reads --------------------------------------------------------------

/**
 * Decimals of the collateral mint, and the token program that owns it.
 *
 * Both SPL Token and Token-2022 are accepted. A Token-2022 mint may carry
 * extensions. The program rejects two outright: a transfer fee (custody would
 * receive less than the shares are minted against) and a transfer hook (the
 * vault's transfers don't pass the hook's accounts, so once a hook program is
 * set, deposits, payouts and operator moves all fail). The rest —
 * `PermanentDelegate` above all — are the protocol admin's call. The first
 * 82 bytes of a Token-2022 mint are the classic layout, so the same decoder
 * reads both.
 */
async function readCollateralMint(
  connection: Connection,
  mint: PublicKey,
): Promise<{ decimals: number; tokenProgram: PublicKey }> {
  const account = await connection.getAccountInfo(mint);
  if (account === null) die(`collateral mint ${mint.toBase58()} does not exist on this cluster`);
  const { owner, data } = account as { owner: PublicKey; data: Buffer };
  const isToken2022 = owner.equals(TOKEN_2022_PROGRAM_ID);
  if (!owner.equals(TOKEN_PROGRAM_ID) && !isToken2022) {
    die(`${mint.toBase58()} is not an SPL Token or Token-2022 mint`);
  }
  if (data.length < MINT_SIZE) die(`${mint.toBase58()} is not an SPL Token mint`);
  const info = decodeMint(data);
  if (!info.isInitialized) die(`collateral mint ${mint.toBase58()} is not initialized`);
  if (isToken2022) {
    warn(
      `collateral mint ${mint.toBase58()} is a Token-2022 mint. Check its extensions before\n` +
        `         creating the vault: a PermanentDelegate can move the vault's collateral, and a\n` +
        `         freeze authority can block payouts. A transfer fee or transfer hook is\n` +
        `         rejected on chain.`,
    );
  }
  return { decimals: info.decimals, tokenProgram: owner };
}

/** The fields of `state::Vault` this script sets and then checks. */
interface VaultHead {
  name: string;
  admin: PublicKey;
  operator: PublicKey;
  collateralMint: PublicKey;
  shareMint: PublicKey;
}

/** Borsh prefix of `state::Vault`: bump u8 | name String | admin | operator | rate_manager | collateral_mint | share_mint */
function decodeVaultHead(data: Buffer): VaultHead {
  if (!data.subarray(0, 8).equals(accountDiscriminator("Vault"))) die("account is not a Vault");
  const nameLen = data.readUInt32LE(9);
  let o = 13 + nameLen;
  const key = () => {
    const k = new PublicKey(data.subarray(o, o + 32));
    o += 32;
    return k;
  };
  const name = data.subarray(13, 13 + nameLen).toString("utf8");
  const admin = key();
  const operator = key();
  key(); // rate_manager
  return { name, admin, operator, collateralMint: key(), shareMint: key() };
}

// --- CLI ---------------------------------------------------------------------

interface Options {
  cluster: Cluster;
  envFile?: string;
  wallet?: string;
  protocolAdmin?: string;
  shareMintKeypair?: string;
  programId?: string;
  url?: string;
  noMetadata: boolean;
  shareToken2022: boolean;
  dryRun: boolean;
  replaceStale: boolean;
  assumeYes: boolean;
}

const USAGE = `Create an ember_vaults vault from a JSON config file.

Usage
  yarn create-vault --cluster <localnet|devnet|testnet|mainnet> [options]

Required
  -c, --cluster <name>        Target cluster. Never defaulted.
  -e, --env-file <path>       Env file to load. Default: solana/.env if it
                              exists. Real environment variables win.

Options
  -w, --wallet <path>         Payer for the new accounts.
                              Default: the [provider] wallet in Anchor.toml.
  -a, --protocol-admin <path> Protocol admin keypair; create_vault requires its
                              signature. Default: the wallet.
  -m, --share-mint-keypair <path>
                              Keypair for the new share mint, e.g. a vanity
                              address. Default: a fresh random keypair.
  -p, --program-id <pubkey>   Default: [programs.<cluster>] in Anchor.toml.
  -u, --url <rpc-url>         RPC endpoint. Default: the cluster's public endpoint.
      --no-metadata           Create the share mint with no Metaplex name or
                              symbol. Wallets then show it by mint address.
                              Needed on a local validator without the Token
                              Metadata program.
      --share-token-2022      Create the share mint under Token-2022, with its
                              name and symbol in the mint itself and no other
                              extension. Default: classic SPL Token.
      --dry-run               Validate and simulate, send nothing.
      --replace-stale         Record this vault over a manifest entry of the
                              same name whose vault account is not on chain.
                              Implied on localnet, where --reset makes it the
                              normal state.
  -y, --yes                   Skip the confirmation prompt. Ignored on mainnet,
                              which always requires typed confirmation.
  -h, --help                  Show this help.

Examples
  yarn create-vault --cluster localnet
  yarn create-vault --cluster mainnet \\
    --protocol-admin ~/keys/admin.json --dry-run

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  let cluster: string | undefined;
  let envFile: string | undefined;
  let wallet: string | undefined;
  let protocolAdmin: string | undefined;
  let shareMintKeypair: string | undefined;
  let programId: string | undefined;
  let url: string | undefined;
  let noMetadata = false;
  let shareToken2022 = false;
  let dryRun = false;
  let replaceStale = false;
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
      case "-a": case "--protocol-admin": protocolAdmin = next(i, arg); i++; break;
      case "-m": case "--share-mint-keypair": shareMintKeypair = next(i, arg); i++; break;
      case "-p": case "--program-id": programId = next(i, arg); i++; break;
      case "-u": case "--url": url = next(i, arg); i++; break;
      case "--no-metadata": noMetadata = true; break;
      case "--share-token-2022": shareToken2022 = true; break;
      case "--dry-run": dryRun = true; break;
      case "--replace-stale": replaceStale = true; break;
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
    wallet,
    protocolAdmin,
    shareMintKeypair,
    programId,
    url,
    noMetadata,
    shareToken2022,
    dryRun,
    replaceStale,
    assumeYes,
  };
}

async function confirm(
  cluster: Cluster,
  name: string,
  replacing: string[],
  assumeYes: boolean,
): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Restated here and not only where it was decided: preflight runs some
    // hundreds of lines earlier, and a dropped manifest record is not what
    // anyone reads "create vault on mainnet" as agreeing to.
    for (const stale of replacing) {
      info(red(bold(`This also drops the manifest record "${stale}".`)));
    }
    if (cluster === "mainnet") {
      info(red(bold(`This creates the vault "${name}" on MAINNET.`)));
      const reply = await rl.question(`Type ${bold("create vault on mainnet")} to continue: `);
      if (reply.trim() !== "create vault on mainnet") die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`Create this vault on ${cluster}? [y/N] `);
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

  // Parse the file up front with no decimals, so shape errors surface before
  // any network call.
  const file = readConfig();
  const wantMetadata = !opts.noMetadata;
  parseVaultParams(file, null, wantMetadata);
  ok(envFile === null ? "config: from the environment" : `config: ${envFile.replace(`${WORKSPACE_DIR}/`, "")} + the environment`);

  const anchorToml = readAnchorToml();
  const { wallet, source: walletSource } = resolveWallet(opts.wallet, anchorToml);
  ok(`payer: ${wallet.publicKey.toBase58()}`);
  info(`       ${dim(walletSource)}`);

  const protocolAdmin = opts.protocolAdmin ?? process.env["EMBER_ADMIN"]
      ? resolveKeypair({ flagPath: opts.protocolAdmin, envName: "EMBER_ADMIN", what: "protocol admin" }).keypair
      : wallet;
  if (opts.protocolAdmin) ok(`protocol admin: ${protocolAdmin.publicKey.toBase58()}`);

  const programId = resolveProgramId(opts.programId, anchorToml, cluster);
  const connection = await connect(cluster, rpcUrl);
  ok(`cluster: ${cluster} (${rpcUrl}) reachable`);
  await assertProgramDeployed(connection, programId, cluster);
  ok(`program: ${programId.toBase58()} deployed`);

  // --- protocol checks ---

  const protocol = await fetchProtocolConfig(connection, programId);
  if (protocol === null) {
    die(
      `the protocol is not initialized on ${cluster}.\n` +
        `       Run first:  yarn initialize-protocol --cluster ${cluster}`,
    );
  }
  const config = protocol as NonNullable<typeof protocol>;
  if (!config.admin.equals(protocolAdmin.publicKey)) {
    die(
      `create_vault must be signed by the protocol admin ${config.admin.toBase58()},\n` +
        `       but the signer is ${protocolAdmin.publicKey.toBase58()}. Pass --protocol-admin <keypair>.`,
    );
  }

  const { decimals, tokenProgram: collateralTokenProgram } = await readCollateralMint(
    connection,
    parsePubkey(file.collateralMint, "collateralMint"),
  );
  const params = parseVaultParams(file, decimals, wantMetadata);

  // The manifest key, settled here rather than at the write: the write happens
  // after the vault is on chain, so a clash refused there would abort with a
  // live vault and no record of it anywhere.
  const manifestKey = vaultKey(params.name);
  if (manifestKey === "") {
    die(
      `the vault name "${params.name}" has no letters or digits, so it has no ` +
        `manifest key.\n       Give it a name --vault can be asked for.`,
    );
  }
  // A clash that is only in the file - the recorded vault is gone from chain,
  // or belongs to another program id - is a stale record, not a conflict. That
  // is the normal state of localnet after `--reset`, and of any cluster after
  // a redeploy under a new id, where refusing would mean hand-editing the
  // manifest before every run.
  const replacing: string[] = [];
  for (const [clashKey, clash] of matchVaults(readManifest(cluster).vaults ?? {}, params.name)) {
    // Parsed apart from the read on purpose. An address the file cannot even
    // parse records nothing, but an RPC that did not answer is not evidence
    // the vault is gone, and "not live" is the whole basis for deleting this
    // record below. A 429 from a public endpoint must not read as absence.
    let recordedVault: PublicKey | null = null;
    try {
      recordedVault = new PublicKey(clash.vault);
    } catch {
      recordedVault = null;
    }
    let live = false;
    if (recordedVault !== null) {
      try {
        const recorded = await connection.getAccountInfo(recordedVault);
        live = recorded !== null && recorded.owner.equals(programId);
      } catch (e) {
        die(
          `could not check whether ${clash.vault} ("${clash.name}") is still on ` +
            `chain: ${(e as Error).message}\n` +
            `       Refusing to call it stale on a read that did not answer. ` +
            `Re-run when the RPC does.`,
        );
      }
    }
    if (live) {
      die(
        `${cluster} already records a vault named "${clash.name}" ` +
          `(share mint ${clash.shareMint}), still live on chain.\n` +
          `       The manifest keys on the name, so this one needs a different name.`,
      );
    }
    // Nothing answers at the recorded address, so the record is stale rather
    // than a clash: a localnet that has been --reset, or a cluster redeployed
    // under a new program id. Replaced without asking only on localnet, where
    // it is the normal state. Anywhere else one unlucky RPC read is the
    // difference between a stale record and a live vault's record, so the
    // operator says so.
    if (cluster !== "localnet" && !opts.replaceStale) {
      die(
        `${cluster} records a vault named "${clash.name}" (${clashKey}) whose ` +
          `vault account ${clash.vault}\n` +
          `       is not on chain under ${programId.toBase58()}.\n` +
          `       Check it is really gone, then re-run with --replace-stale to ` +
          `record this vault over it.`,
      );
    }
    replacing.push(clashKey);
    warn(`${cluster} records a vault named "${clash.name}" that is not on chain.`);
    warn(`Its record (${clashKey}) will be replaced.`);
  }

  // Any Token-2022 share mint, whether the flag asked for one or `seizable`
  // forced one: the in-mint metadata extension has no immutable mode.
  if (params.shareMetadata && (opts.shareToken2022 || params.seizable) && !params.shareMetadata.isMutable) {
    die("an immutable Token-2022 share metadata is not supported here; leave EMBER_VAULT_SHARE_MUTABLE unset");
  }
  if (params.shareMetadata) {
    ok(`share token: ${params.shareMetadata.name} (${params.shareMetadata.symbol})`);
  } else {
    warn("--no-metadata: the share token will have no name or symbol on chain");
  }

  if (params.rateUpdateInterval < config.minRateInterval || params.rateUpdateInterval > config.maxRateInterval) {
    die(
      `rateUpdateInterval ${fmtMs(params.rateUpdateInterval)} is outside the protocol bounds ` +
        `${fmtMs(config.minRateInterval)} - ${fmtMs(config.maxRateInterval)}`,
    );
  }
  if (params.feePercentage > config.maxFeePercentage) {
    die(`feePercentage ${fmtPercent(params.feePercentage)} is above the protocol maximum ${fmtPercent(config.maxFeePercentage)}`);
  }
  ok("parameters within protocol bounds");

  // --- share mint and PDAs ---

  const shareMint = opts.shareMintKeypair ?? process.env["EMBER_SHARE_MINT_KEYPAIR"]
      ? resolveKeypair({ flagPath: opts.shareMintKeypair, envName: "EMBER_SHARE_MINT_KEYPAIR", what: "share mint" }).keypair
      : Keypair.generate();
  const existingShareMint = await connection.getAccountInfo(shareMint.publicKey);
  if (existingShareMint !== null && !params.permissioned) {
    die(`share mint ${shareMint.publicKey.toBase58()} already exists; use a fresh keypair`);
  }
  const addrs = deriveVaultAddresses(programId, shareMint.publicKey);

  // A share mint can be created here or adopted. Either way the vault PDA is
  // derivable from the mint's address alone, so the mint can name a vault that
  // does not exist yet - which is what makes both paths possible.
  //
  // Created here: classic SPL, or Token-2022 with the vault as permanent
  // delegate when `seizable`. Both are initialized in the same transaction as
  // `create_vault`, which re-checks every authority before it commits.
  //
  // Adopted: a mint provisioned out of band, which is how you bring your own
  // address, your own metadata, or extensions this script does not write.
  if (existingShareMint !== null) {
    checkAdoptedShareMint(existingShareMint, shareMint.publicKey, addrs.vault, decimals, params);
  }
  // Token-2022 for a fresh mint when seizure needs a permanent delegate, or
  // when it was asked for outright; an adopted mint is whatever it already is.
  const shareTokenProgram =
    existingShareMint?.owner ??
    (params.seizable || opts.shareToken2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID);

  // --- transaction ---

  // A Token-2022 share mint carries its own metadata, because Metaplex's
  // CreateMetadataAccountV3 REFUSES a Token-2022 mint - verified against the
  // mainnet program cloned into a validator, which returns 0x99. The pointer
  // precedes InitializeMint2, the metadata follows it, and the account is
  // funded for the size the metadata grows it to.
  const shareIsToken2022 = shareTokenProgram.equals(TOKEN_2022_PROGRAM_ID);
  const inMintMetadata =
    existingShareMint === null && shareIsToken2022 ? params.shareMetadata : null;

  // Only a fresh CLASSIC mint writes a Metaplex account, so only that case
  // needs the program deployed. A Token-2022 mint keeps its metadata in
  // itself, and an adopted mint's was written by whoever provisioned it.
  if (params.shareMetadata && existingShareMint === null && !shareIsToken2022) {
    await assertMetadataProgram(connection, cluster);
  }

  // A Token-2022 mint is born at its final size: the 165-byte padded base, the
  // account-type byte, then one TLV entry per extension - 36 for the permanent
  // delegate, 68 for the metadata pointer. Both can apply at once, which is a
  // seizable vault whose share token has a name.
  const shareMintSpace = !shareIsToken2022
    ? MINT_SIZE
    : token2022MintSize({ permanentDelegate: params.seizable, metadataPointer: inMintMetadata !== null });
  const mintRent = await connection.getMinimumBalanceForRentExemption(
    inMintMetadata
      ? token2022AccountLen(
          shareMintSpace + tokenMetadataSize(inMintMetadata.name, inMintMetadata.symbol, inMintMetadata.uri),
        )
      : shareMintSpace,
  );

  const createVaultIx = new TransactionInstruction({
    programId,
    // Account order must match `CreateVault` in instructions/create_vault.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: protocolAdmin.publicKey, isSigner: true, isWritable: false },
      { pubkey: addrs.vault, isSigner: false, isWritable: true },
      { pubkey: params.collateralMint, isSigner: false, isWritable: false },
      { pubkey: shareMint.publicKey, isSigner: false, isWritable: true },
      { pubkey: addrs.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: addrs.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: addrs.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: collateralTokenProgram, isSigner: false, isWritable: false },
      // Whichever program owns the share mint: classic SPL unless the mint is
      // seizable or --share-token-2022 was passed, and whatever an adopted
      // mint already is.
      { pubkey: shareTokenProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: encodeCreateVaultArgs(params),
  });

  // `CreateMetadataAccountV3` needs the mint authority to sign, and the vault
  // PDA can only sign from inside the program. So the payer keeps the mint
  // authority just long enough to write the metadata, then hands it over.
  // create_vault re-checks `mint_authority == vault`, `supply == 0` and the
  // freeze authority against `permissioned` (unset when false, the vault PDA
  // when true) at the end of this same transaction, so a mint whose authority
  // never reached the vault cannot survive: the whole transaction fails and no
  // vault exists.
  //
  // An ADOPTED mint cannot take this path at all: its mint authority is
  // already the vault PDA, so the wallet cannot sign `CreateMetadataAccountV3`
  // and `setMintAuthority` has nothing to hand over. Including the pair anyway
  // fails the whole transaction at simulation, so metadata has to be written
  // out of band, alongside the mint itself.
  // An adopted mint's metadata was written when it was provisioned, or never.
  // Either way this script cannot write it now, so it has to agree with the
  // config BEFORE the vault exists. Checking it afterwards, as the fresh path
  // does, would create the vault and then exit without recording it in the
  // manifest - a live vault nothing knows about.
  let adoptedMetadata: { name: string; symbol: string; uri: string } | null = null;
  if (existingShareMint !== null && params.shareMetadata) {
    const md = params.shareMetadata;
    // A Token-2022 mint holds its metadata in itself; a classic one has a
    // Metaplex account beside it. Reading the wrong one would refuse a mint
    // that is perfectly well described.
    const adoptedIsToken2022 = existingShareMint.owner.equals(TOKEN_2022_PROGRAM_ID);
    adoptedMetadata = adoptedIsToken2022
      ? decodeToken2022Metadata(existingShareMint.data)
      : await (async () => {
          const account = await connection.getAccountInfo(metadataAddress(shareMint.publicKey));
          return account === null ? null : decodeMetadata((account as { data: Buffer }).data);
        })();
    if (adoptedMetadata === null) {
      die(
        `share mint ${shareMint.publicKey.toBase58()} has no ${adoptedIsToken2022 ? "Token-2022" : "Metaplex"} metadata.\n` +
          `       This script cannot write it: the mint authority is already the vault\n` +
          `       PDA, which only the program can sign for. Write the metadata when you\n` +
          `       provision the mint, or pass --no-metadata to create the vault without it.`,
      );
    }
    if (
      adoptedMetadata.name !== md.name ||
      adoptedMetadata.symbol !== md.symbol ||
      adoptedMetadata.uri !== md.uri
    ) {
      die(
        `the adopted mint's metadata does not match the config:\n` +
          `       on chain  "${adoptedMetadata.name}" (${adoptedMetadata.symbol}) ${adoptedMetadata.uri}\n` +
          `       config    "${md.name}" (${md.symbol}) ${md.uri}\n` +
          `       Fix the config to describe the mint, or provision a new mint.`,
      );
    }
    ok(`adopted share token metadata: ${adoptedMetadata.name} (${adoptedMetadata.symbol})`);
  }
  const metadataIxs = params.shareMetadata && existingShareMint === null
    ? [
        inMintMetadata
          ? initializeTokenMetadata(
              shareMint.publicKey,
              inMintMetadata.updateAuthority,
              wallet.publicKey,
              inMintMetadata,
            )
          : createMetadataAccountV3(
              params.shareMetadata,
              shareMint.publicKey,
              wallet.publicKey,
              wallet.publicKey,
            ),
        setMintAuthority(shareMint.publicKey, wallet.publicKey, addrs.vault, shareTokenProgram),
      ]
    : [];

  // Adopted mints are already initialized; only a fresh one is created here.
  //
  // The order is the token program's, not a preference: a permanent delegate
  // and a metadata pointer can ONLY be initialized before InitializeMint2, and
  // the in-mint metadata only after it. Nothing can add any of them later.
  const mintIxs =
    existingShareMint !== null
      ? []
      : [
          SystemProgram.createAccount({
            fromPubkey: wallet.publicKey,
            newAccountPubkey: shareMint.publicKey,
            lamports: mintRent,
            space: shareMintSpace,
            programId: shareTokenProgram,
          }),
          ...(params.seizable ? [initializePermanentDelegate(shareMint.publicKey, addrs.vault)] : []),
          ...(inMintMetadata
            ? [initializeMetadataPointer(shareMint.publicKey, inMintMetadata.updateAuthority, shareMint.publicKey)]
            : []),
          // Freeze authority is the vault itself on a permissioned vault, and
          // absent otherwise: a live one held by anyone else could freeze
          // share accounts the vault must burn from at settlement.
          initializeMint2(
            shareMint.publicKey,
            decimals,
            params.shareMetadata ? wallet.publicKey : addrs.vault,
            params.permissioned ? addrs.vault : null,
            shareTokenProgram,
          ),
        ];

  const tx = new Transaction().add(...mintIxs, ...metadataIxs, createVaultIx);
  const signers = existingShareMint !== null ? [wallet] : [wallet, shareMint];
  if (!protocolAdmin.publicKey.equals(wallet.publicKey)) signers.push(protocolAdmin);

  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  try {
    tx.serialize();
  } catch (e) {
    die(
      `the transaction is too large (${(e as Error).message}).\n` +
        `       Every sub-account adds 32 bytes, and the share token's name, symbol and\n` +
        `       URI are sent inline. Shorten EMBER_VAULT_SHARE_URI, or create the vault\n` +
        `       with fewer sub-accounts and add the rest with set_sub_account.`,
    );
  }

  // --- plan ---

  const balance = await connection.getBalance(wallet.publicKey);
  const amount = (v: bigint) => `${formatUnits(v, decimals)}  ${dim(`(${v} raw)`)}`;

  info("");
  info(bold("  Vault plan"));
  const row = (k: string, v: string) => info(`  ${k.padEnd(26)} ${v}`);
  row("cluster", `${cluster}  (${rpcUrl})`);
  row("name", params.name);
  row("vault", addrs.vault.toBase58());
  row(
    existingShareMint !== null ? "share mint (adopted)" : "share mint (new)",
    `${shareMint.publicKey.toBase58()}  (${decimals} decimals)`,
  );
  row(
    "share token program",
    shareTokenProgram.equals(TOKEN_2022_PROGRAM_ID) ? "Token-2022" : "SPL Token",
  );
  // The three states a holder's shares can be in, spelled out: this is fixed
  // at creation and there is no instruction that changes it later.
  const seizableNow =
    existingShareMint !== null
      ? permanentDelegateOf(existingShareMint.data, existingShareMint.owner) !== null
      : params.seizable;
  row(
    "share controls",
    !params.permissioned
      ? dim("none - shares are freely transferable")
      : seizableNow
        ? `${green("freeze")}, ${green("thaw")}, ${green("seize")}`
        : `${green("freeze")}, ${green("thaw")}, ${dim("no seizure")}`,
  );
  if (params.shareMetadata) {
    row("share metadata", inMintMetadata ? "in the mint (Token-2022)" : "Metaplex account");
  }
  if (params.shareMetadata) {
    const md = params.shareMetadata;
    row("share token", `${md.name}  (${md.symbol})`);
    if (md.uri) row("share token URI", md.uri);
    row("share metadata authority", md.isMutable ? md.updateAuthority.toBase58() : dim("none (immutable)"));
  } else {
    row("share token", dim("no name or symbol"));
  }
  row("collateral mint", params.collateralMint.toBase58());
  row("admin", params.admin.toBase58());
  row("operator", params.operator.toBase58());
  row("sub-accounts", params.subAccounts.length ? params.subAccounts.map((a) => a.toBase58()).join("\n" + " ".repeat(29)) : "none");
  row("starting rate", fmtPercent(config.defaultRate));
  row("max rate change / update", fmtPercent(params.maxRateChangePerUpdate));
  row("rate update interval", fmtMs(params.rateUpdateInterval));
  row("annual platform fee", fmtPercent(params.feePercentage));
  row("max TVL", amount(params.maxTvl));
  row("min withdrawal shares", amount(params.minWithdrawalShares));
  row("payer balance", `${fmtSol(balance)} SOL`);
  info("");

  // Simulate against the real program before anything is signed for real.
  // This catches whatever the checks above missed.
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

  await confirm(cluster, params.name, replacing, opts.assumeYes);

  // --- send ---

  step(`Creating vault on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, signers);
  } catch (e) {
    printTxLogs(e);
    if (balance === 0) {
      warn(`the payer has no SOL. Top up with:  solana airdrop 1 ${wallet.publicKey.toBase58()} --url ${rpcUrl}`);
    }
    return die(`create_vault failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);

  step("Verifying");
  const created = await connection.getAccountInfo(addrs.vault);
  if (created === null || !created.owner.equals(programId)) {
    die("transaction confirmed but the vault account is not on chain");
  }
  const head = decodeVaultHead((created as { data: Buffer }).data);
  const mismatch =
    head.name !== params.name ||
    !head.admin.equals(params.admin) ||
    !head.operator.equals(params.operator) ||
    !head.collateralMint.equals(params.collateralMint) ||
    !head.shareMint.equals(shareMint.publicKey);
  if (mismatch) die("the vault on chain does not match the config that was sent");
  ok("vault on chain matches the config");

  // Only the fresh path writes metadata here; an adopted mint's was checked
  // against the config before anything was sent.
  if (params.shareMetadata && existingShareMint === null) {
    const md = params.shareMetadata;
    // `inMintMetadata`, not the flag: a seizable mint is Token-2022 and keeps
    // its metadata in itself whether or not --share-token-2022 was passed.
    const account = await connection.getAccountInfo(
      inMintMetadata ? shareMint.publicKey : metadataAddress(shareMint.publicKey),
    );
    if (account === null) {
      die("transaction confirmed but the share token metadata is not on chain");
    }
    const data = (account as { data: Buffer }).data;
    const onChain = inMintMetadata ? decodeToken2022Metadata(data) : decodeMetadata(data);
    if (onChain === null) die("transaction confirmed but the share mint carries no metadata");
    if (onChain.name !== md.name || onChain.symbol !== md.symbol || onChain.uri !== md.uri) {
      die(
        `the share token metadata on chain does not match what was sent:\n` +
          `       got "${onChain.name}" (${onChain.symbol}) ${onChain.uri}`,
      );
    }
    ok(`share token metadata: ${onChain.name} (${onChain.symbol})`);
  }

  const vaultSlot = await currentSlot(connection);
  let key = manifestKey;
  const recorded = updateManifest(cluster, (m) => {
    m.vaults ??= {};
    // Preflight settled the key and refused a live clash; one here that
    // preflight did not plan to replace means a concurrent run took the name
    // in between. The vault is already on chain, so dying would lose it:
    // record it under a key `--verify` flags until a human sorts the names
    // out. `hasOwn`, because a key like `constructor` is on every object.
    if (!replacing.includes(key) && Object.hasOwn(m.vaults, key)) {
      key = `${manifestKey}-${shareMint.publicKey.toBase58()}`;
    }
    for (const stale of replacing) if (stale !== key) delete m.vaults[stale];
    m.vaults[key] = {
      name: params.name,
      vault: addrs.vault.toBase58(),
      collateralMint: params.collateralMint.toBase58(),
      shareMint: shareMint.publicKey.toBase58(),
      shareName: params.shareMetadata?.name ?? null,
      shareSymbol: params.shareMetadata?.symbol ?? null,
      // Where the metadata actually is, and only when there is some: a
      // Token-2022 mint holds it in itself, a classic one in a Metaplex
      // account beside it, and --no-metadata leaves neither. Configured
      // metadata on an adopted mint is verified before anything is sent.
      shareMetadata:
        params.shareMetadata && (existingShareMint === null || adoptedMetadata !== null)
          ? (shareIsToken2022 ? shareMint.publicKey : metadataAddress(shareMint.publicKey)).toBase58()
          : null,
      admin: params.admin.toBase58(),
      operator: params.operator.toBase58(),
      rateManager: params.rateManager.equals(PublicKey.default)
        ? null
        : params.rateManager.toBase58(),
      subAccounts: params.subAccounts.map((a) => a.toBase58()),
      vaultCollateral: addrs.vaultCollateral.toBase58(),
      vaultPendingShares: addrs.vaultPendingShares.toBase58(),
      withdrawalQueue: addrs.withdrawalQueue.toBase58(),
      feePercentage: params.feePercentage.toString(),
      maxRateChangePerUpdate: params.maxRateChangePerUpdate.toString(),
      rateUpdateInterval: params.rateUpdateInterval.toString(),
      maxTvl: params.maxTvl.toString(),
      minWithdrawalShares: params.minWithdrawalShares.toString(),
      createdAt: nowIso(),
      slot: vaultSlot,
    };
  });
  if (key !== manifestKey) {
    warn(`"${params.name}" was taken while this vault was being created.`);
    warn(`Recorded as "${key}"; yarn deployment --cluster ${cluster} --verify reports it until the names are sorted out.`);
  }
  ok(`recorded in ${recorded.replace(`${WORKSPACE_DIR}/`, "")}`);

  info("");
  info(`${green(bold("  Created"))} vault "${params.name}" on ${cluster}`);
  info(`  vault       ${addrs.vault.toBase58()}`);
  info(
    `  share mint  ${shareMint.publicKey.toBase58()}` +
      (params.shareMetadata ? `  ${params.shareMetadata.symbol}` : ""),
  );
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix !== null) {
    info(`  https://explorer.solana.com/address/${addrs.vault.toBase58()}${suffix}`);
  }
  if (params.rateManager.equals(PublicKey.default)) {
    info(`
  The rate manager is unset. Until the admin calls update_vault_rate_manager,
  nobody can update the rate.`);
  }
}

runMain(main);
