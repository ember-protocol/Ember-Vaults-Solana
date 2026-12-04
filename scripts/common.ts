/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Helpers shared by the scripts in this directory: cluster table, terminal
 * output, keypair loading, Anchor.toml access, and the hand-rolled encoding of
 * the program's PDAs and accounts. The scripts build instructions directly
 * rather than through an Anchor client, so they need no built IDL.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { parse as parseToml } from "smol-toml";

export const PROGRAM_NAME = "ember_vaults";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_DIR = resolve(SCRIPT_DIR, "..");
export const ANCHOR_TOML = join(WORKSPACE_DIR, "Anchor.toml");

export const CLUSTERS = ["localnet", "devnet", "testnet", "mainnet"] as const;
export type Cluster = (typeof CLUSTERS)[number];

/**
 * The endpoints anyone gets without configuring anything. They rate-limit, so
 * real work wants a keyed one - which is what EMBER_RPC_URL_<CLUSTER> is for,
 * read from the environment rather than written here. A key committed to this
 * file is a key published to the public mirror.
 */
const PUBLIC_RPC_URL: Record<Cluster, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
  testnet: "https://api.testnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};

/**
 * The endpoint for a cluster: EMBER_RPC_URL_MAINNET and friends when set,
 * otherwise the public one.
 *
 * Read on each call, not once at import: scripts call `loadEnvFile` after
 * their imports have run, so a value from solana/.env is not in the
 * environment yet when this module is first evaluated.
 */
export const rpcUrlFor = (cluster: Cluster): string =>
  process.env[`EMBER_RPC_URL_${cluster.toUpperCase()}`] ?? PUBLIC_RPC_URL[cluster];

/**
 * An endpoint with its key masked, for anything that reaches a terminal, a
 * log or an error message. Providers put the key in the query or in a path
 * segment; a long segment is assumed to be one.
 */
export const redactUrl = (url: string): string =>
  url
    .replace(/([?&](?:api[-_]?key|access[-_]?token)=)[^&#]+/gi, "$1<redacted>")
    .replace(/^(https?:\/\/[^/]+\/)(.+)$/i, (_m, head: string, rest: string) =>
      head + rest.split("/").map((seg) => (seg.length >= 16 ? "<redacted>" : seg)).join("/"),
    );

/**
 * What each cluster's chain actually is, read with `getGenesisHash`.
 *
 * `--cluster` is a label the operator types and `--url` is where the bytes
 * go; nothing otherwise ties the two, so `--cluster devnet --url <mainnet>`
 * signs against mainnet behind the devnet prompt. localnet is absent because
 * a fresh validator's genesis is random.
 */
const GENESIS_HASH: Partial<Record<Cluster, string>> = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

export const EXPLORER_SUFFIX: Record<Cluster, string | null> = {
  localnet: null,
  devnet: "?cluster=devnet",
  testnet: "?cluster=testnet",
  mainnet: "",
};

// --- output helpers ----------------------------------------------------------

const tty = process.stdout.isTTY;
const sgr = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = sgr("1");
export const dim = sgr("2");
export const red = sgr("31");
export const green = sgr("32");
export const yellow = sgr("33");
export const cyan = sgr("36");

export const info = (s = "") => console.log(s);
export const step = (s: string) => console.log(`${cyan(bold("==>"))} ${s}`);
export const ok = (s: string) => console.log(`${green("  ok")} ${s}`);
export const warn = (s: string) => console.warn(`${yellow("warning:")} ${s}`);

/** An expected failure: printed as a message, without a stack trace. */
export class ScriptError extends Error {}
// The explicit type annotation on the binding (rather than only on the arrow)
// is what lets TypeScript treat a `die(...)` call as unreachable-after, so
// callers get narrowing instead of "possibly null" on everything they just
// checked. See microsoft/TypeScript#36753.
export const die: (msg: string) => never = (msg: string): never => {
  throw new ScriptError(msg);
};

/** Entry-point wrapper: runs `main`, prints failures, sets the exit code. */
export function runMain(main: () => Promise<void>): void {
  main().catch((e: unknown) => {
    const msg = e instanceof ScriptError ? e.message : ((e as Error)?.stack ?? String(e));
    console.error(`${red(bold("error:"))} ${msg}`);
    process.exit(1);
  });
}

// --- CLI ---------------------------------------------------------------------

/**
 * Validates a `--cluster` value, accepting the usual aliases and normalising
 * to the names Anchor uses.
 */
export function parseCluster(cluster: string): Cluster {
  const normalised = (
    { localhost: "localnet", local: "localnet", "mainnet-beta": "mainnet" } as Record<string, string>
  )[cluster] ?? cluster;

  if (!CLUSTERS.includes(normalised as Cluster)) {
    die(`unknown cluster '${cluster}' (expected ${CLUSTERS.join(", ")})`);
  }
  return normalised as Cluster;
}

// --- config from the environment ------------------------------------------------

/** Default location of the env file: `solana/.env`. */
export const DEFAULT_ENV_FILE = join(WORKSPACE_DIR, ".env");

/**
 * Loads an env file into `process.env`, if it exists.
 *
 * Uses Node's own `process.loadEnvFile`, so there is no dotenv dependency.
 * Variables already set in the real environment win over the file, which is
 * what lets CI override a committed default with a secret.
 *
 * Returns the path it loaded, or null if there was nothing to load. An
 * explicitly requested file that does not exist is an error; the default one
 * silently not existing is not.
 */
export function loadEnvFile(path: string | undefined): string | null {
  const target = path ?? DEFAULT_ENV_FILE;
  if (!existsSync(target)) {
    if (path !== undefined) die(`env file not found: ${path}`);
    return null;
  }
  try {
    process.loadEnvFile(target);
  } catch (e) {
    die(`could not read ${target}: ${(e as Error).message}`);
  }
  return target;
}

/** `collateralMint` -> `COLLATERAL_MINT`. */
export const camelToEnv = (key: string): string =>
  key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();

/**
 * Reads `<prefix>_<KEY>` for each key and returns the ones that are set.
 *
 * Values arrive as strings; the per-script parsers already accept strings for
 * every field (amounts are decimal strings, durations are "1h", pubkeys are
 * base58), so no coercion happens here. A list-valued key is split on commas.
 */
export function configFromEnv<K extends string>(
  prefix: string,
  keys: readonly K[],
  listKeys: readonly K[] = [],
): Partial<Record<K, unknown>> {
  const out: Partial<Record<K, unknown>> = {};
  for (const key of keys) {
    const name = `${prefix}_${camelToEnv(key)}`;
    const raw = process.env[name];
    if (raw === undefined || raw === "") continue;
    out[key] = listKeys.includes(key)
      ? raw.split(",").map((v) => v.trim()).filter((v) => v.length > 0)
      : raw;
  }
  return out;
}

/** Names of the environment variables that supplied values, for the plan output. */
export function envKeysUsed<K extends string>(prefix: string, from: Partial<Record<K, unknown>>): string[] {
  return Object.keys(from).map((k) => `${prefix}_${camelToEnv(k)}`);
}

// --- small utilities ---------------------------------------------------------

export const expandTilde = (p: string): string =>
  p.startsWith("~") ? join(homedir(), p.slice(1)) : p;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * Base58 decode, written out rather than pulled in.
 *
 * `bs58` is only present as a transitive dependency of `@solana/web3.js`, so
 * importing it would mean relying on hoisting that an unrelated upgrade can
 * change. The algorithm is twenty lines; the risk of depending on someone
 * else's dependency tree is not worth saving them.
 */
function decodeBase58(text: string): Uint8Array | null {
  const bytes: number[] = [];
  for (const char of text) {
    let carry = BASE58.indexOf(char);
    if (carry < 0) return null;
    for (let i = 0; i < bytes.length; i++) {
      carry += (bytes[i] as number) * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // Each leading '1' is a leading zero byte.
  for (const char of text) {
    if (char !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

/**
 * A keypair from either format a secret key is usually held in:
 *
 * - the JSON byte array `solana-keygen` writes, which is also what a keypair
 *   file contains, so `EMBER_WALLET=$(cat key.json)` works; or
 * - a base58 string, which is what wallet UIs export.
 */
export function keypairFromSecret(text: string, source: string): Keypair {
  const value = text.trim();

  if (value.startsWith("[")) {
    let raw: unknown;
    try {
      raw = JSON.parse(value);
    } catch (e) {
      return die(`${source} looks like a JSON array but does not parse: ${(e as Error).message}`);
    }
    if (!Array.isArray(raw)) die(`${source} is not a Solana keypair (expected a JSON byte array)`);
    try {
      return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
    } catch (e) {
      return die(`${source} is not a valid secret key: ${(e as Error).message}`);
    }
  }

  if (/^[~./]/.test(value) || value.endsWith(".json")) {
    return die(
      `${source} looks like a path. It must hold the key itself, not where it lives:\n` +
        `       ${source.replace("$", "")}=$(cat ${value})`,
    );
  }

  const decoded = decodeBase58(value);
  if (decoded === null) {
    return die(
      `${source} is neither a JSON byte array nor base58 — it has characters base58 never uses`,
    );
  }
  if (decoded.length !== 64) {
    return die(
      `${source} decodes to ${decoded.length} bytes; a Solana secret key is 64.\n` +
        `       A 32-byte value is a public key or a seed, not a secret key.`,
    );
  }
  try {
    return Keypair.fromSecretKey(decoded);
  } catch (e) {
    return die(`${source} is not a valid secret key: ${(e as Error).message}`);
  }
}

/**
 * Resolves a signer from, in order: an explicit `--flag <path>`, the named
 * environment variable, then a fallback path.
 *
 * The flag wins over the environment because it is a deliberate choice for one
 * invocation, which is the opposite of how the config values resolve — those
 * let the environment override a committed default.
 *
 * Returns a description of where the key came from, never the key.
 */
export function resolveKeypair(args: {
  flagPath?: string;
  envName: string;
  fallbackPath?: string;
  what: string;
}): { keypair: Keypair; source: string; path: string | null } {
  const { flagPath, envName, fallbackPath, what } = args;

  if (flagPath !== undefined) {
    const path = expandTilde(flagPath);
    if (!existsSync(path)) die(`${what} keypair not found: ${path}`);
    return { keypair: loadKeypair(path), source: path, path };
  }

  const fromEnv = process.env[envName];
  if (fromEnv !== undefined && fromEnv !== "") {
    return { keypair: keypairFromSecret(fromEnv, envName), source: `$${envName}`, path: null };
  }

  if (fallbackPath !== undefined && fallbackPath !== "") {
    const path = expandTilde(fallbackPath);
    if (!existsSync(path)) die(`${what} keypair not found: ${path}`);
    return { keypair: loadKeypair(path), source: path, path };
  }

  return die(
    `no ${what} keypair: pass the flag, or set ${envName} to the contents of a keypair file`,
  );
}

/**
 * Writes a keypair to a private temp file and returns the path plus a cleanup.
 *
 * Only for handing a key to a subprocess that insists on a path — `anchor
 * deploy --provider.wallet`. Mode 0600, under the OS temp dir, and the caller
 * must delete it in a `finally`.
 */
export function withKeypairFile(keypair: Keypair, label: string): {
  path: string;
  cleanup: () => void;
} {
  const path = join(tmpdir(), `ember-${label}-${process.pid}-${Date.now()}.json`);
  writeFileSync(path, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });
  return {
    path,
    cleanup: () => {
      try {
        rmSync(path, { force: true });
      } catch {
        warn(`could not remove the temporary keypair at ${path}; delete it yourself`);
      }
    },
  };
}

export function loadKeypair(path: string): Keypair {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    die(`could not read keypair ${path}: ${(e as Error).message}`);
  }
  if (!Array.isArray(raw)) die(`${path} is not a Solana keypair file (expected a JSON byte array)`);
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

export const fmtSol = (lamports: number): string =>
  (lamports / LAMPORTS_PER_SOL).toLocaleString("en-US", { maximumFractionDigits: 9 });

export interface AnchorToml {
  provider?: { wallet?: string };
  programs?: Record<string, Record<string, string>>;
}

export function readAnchorToml(): AnchorToml {
  let text: string;
  try {
    text = readFileSync(ANCHOR_TOML, "utf8");
  } catch {
    return die(`Anchor.toml not found at ${ANCHOR_TOML}`);
  }
  return parseToml(text) as AnchorToml;
}

// --- cluster and program setup -------------------------------------------------

/**
 * Wallet from `--wallet`, else `$EMBER_WALLET`, else Anchor.toml's
 * `[provider]`. Never the Solana CLI default, which on a developer machine is
 * very often mainnet.
 *
 * `walletPath` is null when the key came from the environment — nothing was
 * read from disk. Callers that must hand a path to a subprocess use
 * {@link withKeypairFile}.
 */
export function resolveWallet(
  flag: string | undefined,
  anchorToml: AnchorToml,
): { wallet: Keypair; walletPath: string | null; source: string } {
  const { keypair, source, path } = resolveKeypair({
    flagPath: flag,
    envName: "EMBER_WALLET",
    fallbackPath: anchorToml.provider?.wallet,
    what: "wallet",
  });
  return { wallet: keypair, walletPath: path, source };
}

/** Program id from `--program-id`, else `[programs.<cluster>]` in Anchor.toml. */
export function resolveProgramId(
  flag: string | undefined,
  anchorToml: AnchorToml,
  cluster: Cluster,
): PublicKey {
  const id = flag ?? anchorToml.programs?.[cluster]?.[PROGRAM_NAME];
  if (!id) die(`no --program-id given and no [programs.${cluster}] ${PROGRAM_NAME} entry in Anchor.toml`);
  return parsePubkey(id as string, "program id");
}

export function parsePubkey(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    return die(`invalid ${what}: ${value}`);
  }
}

/** Connects and checks the cluster answers, naming the validator on localnet. */
export async function connect(cluster: Cluster, rpcUrl?: string): Promise<Connection> {
  const endpoint = rpcUrl ?? rpcUrlFor(cluster);
  // A paid endpoint usually carries its API key in the path or the query, and
  // web3.js sends whatever URL it is given. Over plain http that key crosses
  // the network in the clear, before anything here has even read a wallet.
  // Loopback is exempt: a local validator serves http and has no key.
  const { protocol, hostname } = new URL(endpoint);
  const loopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  if (protocol === "http:" && !loopback) {
    die(
      `refusing to use a plaintext RPC endpoint: ${redactUrl(endpoint)}\n` +
        `       An API key in the URL would be readable by anyone on the path.\n` +
        `       Use https://, or point --url at a local validator.`,
    );
  }
  const connection = new Connection(endpoint, "confirmed");
  try {
    await connection.getVersion();
  } catch (e) {
    if (cluster === "localnet") {
      die(
        `no local validator responding at ${redactUrl(endpoint)}\n` +
          `       Start one in another terminal:  solana-test-validator`,
      );
    }
    die(`cannot reach ${cluster} at ${redactUrl(endpoint)}: ${(e as Error).message}`);
  }

  const expected = GENESIS_HASH[cluster];
  if (expected !== undefined) {
    let genesis: string;
    try {
      genesis = await connection.getGenesisHash();
    } catch (e) {
      return die(`could not read the genesis hash from ${redactUrl(endpoint)}: ${(e as Error).message}`);
    }
    if (genesis !== expected) {
      const actual = (Object.keys(GENESIS_HASH) as Cluster[]).find((c) => GENESIS_HASH[c] === genesis);
      die(
        `--cluster says ${cluster}, but ${redactUrl(endpoint)} serves ` +
          `${actual ?? `an unknown chain (genesis ${genesis})`}.\n` +
          `       Every prompt and guard keys off --cluster, so this would sign ` +
          `against the wrong chain.`,
      );
    }
  }
  return connection;
}

export async function assertProgramDeployed(
  connection: Connection,
  programId: PublicKey,
  cluster: Cluster,
): Promise<void> {
  const program = await connection.getAccountInfo(programId);
  if (program === null || !program.executable) {
    die(
      `program ${programId.toBase58()} is not deployed on ${cluster}.\n` +
        `       Deploy it first:  yarn deploy --cluster ${cluster}`,
    );
  }
}

/** Prints a failed transaction's program logs, when the error carries them. */
export function printTxLogs(e: unknown): void {
  const logs = (e as { logs?: string[] }).logs;
  if (logs?.length) info(dim(logs.map((l) => `       ${l}`).join("\n")));
}

// --- program encoding ------------------------------------------------------------

/** The upgradeable BPF loader, which owns every upgradeable program account. */
export const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

/**
 * The `ProgramData` account for `programId`, derived the way the loader does.
 *
 * `initialize_protocol` takes it so the program can check that the signer is
 * its own upgrade authority.
 */
export const programDataAddress = (programId: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_UPGRADEABLE_LOADER)[0];

/**
 * The program's upgrade authority, or `null` if it is immutable.
 *
 * Dies if the account is missing or malformed. Layout: a `ProgramData` account
 * is tag `3` (4 bytes) + last-deployed slot (8) + an `Option<Pubkey>` authority
 * whose tag sits at byte 12.
 */
export async function readUpgradeAuthority(
  connection: Connection,
  programId: PublicKey,
): Promise<PublicKey | null> {
  const address = programDataAddress(programId);
  const account = await connection.getAccountInfo(address);
  if (account === null) die(`ProgramData account ${address.toBase58()} is missing`);

  const data = (account as { data: Buffer }).data;
  if (data.length < 13 || data.readUInt32LE(0) !== 3) {
    die(`${address.toBase58()} is not a ProgramData account`);
  }
  if (data.readUInt8(12) !== 1) return null;
  if (data.length < 45) die(`${address.toBase58()} is truncated`);
  return new PublicKey(data.subarray(13, 45));
}

/** Seeds from constants.rs. */
export const SEEDS = {
  protocolConfig: Buffer.from("protocol_config"),
  vault: Buffer.from("vault"),
  vaultCollateral: Buffer.from("vault_collateral"),
  vaultPendingShares: Buffer.from("vault_pending_shares"),
  withdrawalQueue: Buffer.from("withdrawal_queue"),
  account: Buffer.from("account"),
  withdrawalRequest: Buffer.from("withdrawal_request"),
  depositUser: Buffer.from("deposit_user"),
  withdrawalUser: Buffer.from("withdrawal_user"),
  parkingLot: Buffer.from("parking_lot"),
  parkingLotEscrow: Buffer.from("parking_lot_escrow"),
  parkingLotUser: Buffer.from("parking_lot_user"),
  depositRequest: Buffer.from("deposit_request"),
};

/** Every PDA a vault owns, all of them derived from its share mint. */
export interface VaultPdas {
  vault: PublicKey;
  vaultCollateral: PublicKey;
  vaultPendingShares: PublicKey;
  withdrawalQueue: PublicKey;
}

/**
 * The vault PDA and the three accounts hanging off it.
 *
 * The share mint is the vault's identity: `["vault", share_mint]` is the only
 * seed pair, so one mint means one vault and every other address follows from
 * it. Nothing here touches the network.
 */
export function vaultPdas(programId: PublicKey, shareMint: PublicKey): VaultPdas {
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const vault = pda(SEEDS.vault, shareMint.toBuffer());
  return {
    vault,
    vaultCollateral: pda(SEEDS.vaultCollateral, vault.toBuffer()),
    vaultPendingShares: pda(SEEDS.vaultPendingShares, vault.toBuffer()),
    withdrawalQueue: pda(SEEDS.withdrawalQueue, vault.toBuffer()),
  };
}

/**
 * A vault's deposit parking lot and the escrow it holds collateral in.
 *
 * The lot hangs off the vault, and the escrow off the lot, so both follow from
 * the vault PDA alone. Deriving them is not the same as them existing: the
 * addresses are defined for every vault, and `create_parking_lot` is what puts
 * accounts there. Check `getAccountInfo` before assuming a lot is live.
 */
export function parkingLotPdas(
  programId: PublicKey,
  vault: PublicKey,
): { parkingLot: PublicKey; escrow: PublicKey } {
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const parkingLot = pda(SEEDS.parkingLot, vault.toBuffer());
  return { parkingLot, escrow: pda(SEEDS.parkingLotEscrow, parkingLot.toBuffer()) };
}

/** The depositor/owner's per-vault [`VaultAccount`] PDA. */
export const vaultAccountPda = (programId: PublicKey, vault: PublicKey, owner: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [SEEDS.account, vault.toBuffer(), owner.toBuffer()],
    programId,
  )[0];

/**
 * `account`'s entry on the vault's deposit allow list. Membership is whether
 * an account exists at this address; instructions take it either way.
 */
export const depositUserPda = (programId: PublicKey, vault: PublicKey, account: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([SEEDS.depositUser, vault.toBuffer(), account.toBuffer()], programId)[0];

/** As {@link depositUserPda}, for the LOT's own allow list, which is separate. */
export const parkingLotUserPda = (programId: PublicKey, parkingLot: PublicKey, account: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [SEEDS.parkingLotUser, parkingLot.toBuffer(), account.toBuffer()],
    programId,
  )[0];

/**
 * A parked deposit's PDA, keyed by its sequence number in the lot's FIFO.
 *
 * When parking, that is the lot's `sequence_number` PLUS ONE: the program
 * increments before it writes, so the caller must read the lot first and the
 * address is only valid until someone else parks.
 */
/** One parked request, as `state::DepositRequest` holds it. */
export interface ParkedRequest {
  address: PublicKey;
  sequenceNumber: bigint;
  nonce: bigint;
  cancelled: boolean;
  depositor: PublicKey;
  receiver: PublicKey;
  assets: bigint;
  claimable: boolean;
}

/**
 * Every open request on a lot, by sequence number.
 *
 * A request's address is `[lot, depositor, nonce]`, so settlement cannot
 * derive it from the queue position the way it used to — the operator looks
 * the accounts up and the program checks `sequence_number` against the head.
 */
export async function fetchParkedRequests(
  connection: Connection,
  programId: PublicKey,
  parkingLot: PublicKey,
): Promise<Map<bigint, ParkedRequest>> {
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [
      { memcmp: { offset: 0, bytes: base58(accountDiscriminator("DepositRequest")) } },
      { memcmp: { offset: 9, bytes: parkingLot.toBase58() } }, // discriminator + bump
    ],
  });
  const bySequence = new Map<bigint, ParkedRequest>();
  for (const { pubkey, account } of accounts) {
    const d = account.data as Buffer;
    // bump 1, parking_lot 32, then the u128 queue position.
    const sequenceNumber = d.readBigUInt64LE(41) | (d.readBigUInt64LE(49) << 64n);
    bySequence.set(sequenceNumber, {
      address: pubkey,
      sequenceNumber,
      nonce: d.readBigUInt64LE(57),
      cancelled: d.readUInt8(65) === 1,
      depositor: new PublicKey(d.subarray(66, 98)),
      receiver: new PublicKey(d.subarray(98, 130)),
      assets: d.readBigUInt64LE(130),
      claimable: d.readUInt8(146) === 1,
    });
  }
  return bySequence;
}

export const depositRequestPda = (
  programId: PublicKey,
  parkingLot: PublicKey,
  depositor: PublicKey,
  nonce: bigint,
): PublicKey =>
  PublicKey.findProgramAddressSync(
    [SEEDS.depositRequest, parkingLot.toBuffer(), depositor.toBuffer(), u64le(nonce)],
    programId,
  )[0];

/** As {@link depositUserPda}, for the withdrawal allow list. */
export const withdrawalUserPda = (programId: PublicKey, vault: PublicKey, account: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([SEEDS.withdrawalUser, vault.toBuffer(), account.toBuffer()], programId)[0];

/**
 * A withdrawal request's PDA, keyed by the owner's `next_request_nonce` at the
 * time the request is made, so the caller must read that nonce first.
 */
export const withdrawalRequestPda = (
  programId: PublicKey,
  vault: PublicKey,
  owner: PublicKey,
  nonce: bigint,
): PublicKey =>
  PublicKey.findProgramAddressSync(
    [SEEDS.withdrawalRequest, vault.toBuffer(), owner.toBuffer(), u64le(nonce)],
    programId,
  )[0];

/** Anchor's instruction discriminator: sha256("global:<name>")[..8]. */
export const instructionDiscriminator = (name: string): Buffer =>
  createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

/** Anchor's account discriminator: sha256("account:<Name>")[..8]. */
/** base58, for `memcmp` filters: web3.js wants a string, not bytes. */
export function base58(bytes: Buffer): string {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

export const accountDiscriminator = (name: string): Buffer =>
  createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);

/**
 * The two accounts `#[event_cpi]` appends to every instruction that emits an
 * event: the program's event authority PDA, which signs the self-CPI that
 * carries each event, and the program itself, which that CPI invokes. They go
 * last, after the instruction's own accounts.
 */
export function eventCpiAccounts(
  programId: PublicKey,
): { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] {
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], programId);
  return [
    { pubkey: eventAuthority, isSigner: false, isWritable: false },
    { pubkey: programId, isSigner: false, isWritable: false },
  ];
}

export const protocolConfigPda = (programId: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([SEEDS.protocolConfig], programId)[0];

export interface ProtocolConfig {
  admin: PublicKey;
  /** `PublicKey.default` when no admin handover is pending. */
  pendingAdmin: PublicKey;
  /** `PublicKey.default` when no guardian is set. */
  guardian: PublicKey;
  pauseNonAdminOperations: boolean;
  platformFeeRecipient: PublicKey;
  minRate: bigint;
  maxRate: bigint;
  defaultRate: bigint;
  minRateInterval: bigint;
  maxRateInterval: bigint;
  maxFeePercentage: bigint;
}

/**
 * Borsh layout of `state::ProtocolConfig`, after the 8-byte discriminator:
 *
 *   bump u8 | admin Pubkey | pending_admin Pubkey | guardian Pubkey |
 *   pause bool | fee_recipient Pubkey | min_rate, max_rate, default_rate,
 *   min_rate_interval, max_rate_interval, max_fee_percentage: u64
 */
export function decodeProtocolConfig(data: Buffer): ProtocolConfig {
  if (data.length < 186 || !data.subarray(0, 8).equals(accountDiscriminator("ProtocolConfig"))) {
    die("the protocol_config PDA exists but does not hold a ProtocolConfig account");
  }
  const u64 = (offset: number) => data.readBigUInt64LE(offset);
  return {
    admin: new PublicKey(data.subarray(9, 41)),
    pendingAdmin: new PublicKey(data.subarray(41, 73)),
    guardian: new PublicKey(data.subarray(73, 105)),
    pauseNonAdminOperations: data.readUInt8(105) === 1,
    platformFeeRecipient: new PublicKey(data.subarray(106, 138)),
    minRate: u64(138),
    maxRate: u64(146),
    defaultRate: u64(154),
    minRateInterval: u64(162),
    maxRateInterval: u64(170),
    maxFeePercentage: u64(178),
  };
}

/** Reads the ProtocolConfig, or `null` if `initialize_protocol` has not run. */
export async function fetchProtocolConfig(
  connection: Connection,
  programId: PublicKey,
): Promise<ProtocolConfig | null> {
  const account = await connection.getAccountInfo(protocolConfigPda(programId));
  return account === null ? null : decodeProtocolConfig(account.data);
}

// --- formatting ------------------------------------------------------------------

/** 1e9 fixed-point, as used by the program, shown as a percentage. */
export const fmtPercent = (v: bigint): string => `${formatUnits(v, 7)}%`;
export const fmtMs = (v: bigint): string => `${v.toLocaleString("en-US")} ms`;

/** `raw / 10^decimals` as an exact decimal string. */
export function formatUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = (raw / base).toLocaleString("en-US");
  const frac = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/**
 * Parses a decimal string like "1000.5" into `value * 10^decimals`, exactly.
 * Rejects more fractional digits than `decimals` rather than rounding.
 */
export function parseUnits(value: string | number, decimals: number, what: string): bigint {
  const s = String(value).trim().replace(/_/g, "");
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) return die(`${what}: '${value}' is not a non-negative decimal number`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) {
    return die(`${what}: '${value}' has more than ${decimals} decimal places`);
  }
  return BigInt(m[1] as string) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

// --- SPL Token -------------------------------------------------------------------

export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/** A classic SPL mint, and the first 82 bytes of a Token-2022 one. */
export const MINT_SIZE = 82;

/**
 * Size of a Token-2022 mint carrying the extensions it is born with.
 *
 * The base mint is padded to 165 so it cannot be confused with a token
 * account, then one byte says which kind of account it is, then one TLV entry
 * per extension: `type` and `len` as u16, then the value - 32 bytes for the
 * delegate, 64 for the pointer's authority and address.
 *
 * Both of these can ONLY be set while the mint is being initialized, so the
 * account has to be born at its final size. No instruction adds either one
 * later, at any price. `initializeTokenMetadata` is the exception: it grows
 * the account itself, by `tokenMetadataSize`, which is why that is funded
 * separately.
 */
export const token2022MintSize = (
  carries: { permanentDelegate?: boolean; metadataPointer?: boolean },
): number => {
  // A mint with NO extensions is the bare 82 bytes, exactly as on classic
  // SPL. The 165-byte padding and the account-type byte only appear once
  // there is a TLV area to disambiguate from a token account, and
  // `InitializeMint2` rejects an account that is neither - a 166-byte
  // allocation fails with InvalidAccountData.
  const tlv =
    (carries.permanentDelegate ? 2 + 2 + 32 : 0) + (carries.metadataPointer ? 2 + 2 + 64 : 0);
  return tlv === 0 ? MINT_SIZE : 165 + 1 + tlv;
};

/**
 * `len`, moved off `Multisig::LEN` the way Token-2022 does.
 *
 * A mint and a multisig are told apart by length, so Token-2022 refuses to
 * leave any account at exactly 355 bytes and pads it by one `ExtensionType`.
 * An account funded for 355 is then short of its rent reserve the moment the
 * metadata extension grows it, so rent has to be computed on the padded
 * figure.
 */
export const token2022AccountLen = (len: number): number => (len === 355 ? len + 2 : len);

/** A Token-2022 mint with exactly one `PermanentDelegate`. */
export const T22_MINT_LEN_WITH_DELEGATE = token2022MintSize({ permanentDelegate: true });

/** Token-2022 `ExtensionType::PermanentDelegate`. */
const EXTENSION_PERMANENT_DELEGATE = 12;

/**
 * Compute units `process_withdrawal_requests` asks for.
 *
 * The 200,000-unit default is NOT enough for a full batch. The heaviest a
 * batch gets is every request skipped with its owner's share account both
 * frozen and closed to transfers: four CPIs each, thaw, burn, mint, refreeze.
 * Drawn from as many different owners as the batch has slots, each holding a
 * full account, that was measured on a validator at 228,438 units. A batch
 * from one owner is cheaper and lands either side of the default from run to
 * run. The whole batch is one instruction, so a run that does not fit
 * completes none of it and leaves the request at the head of a FIFO queue,
 * wedging everything behind it exactly as an unhandled freeze would.
 *
 * Requested unconditionally rather than only for permissioned vaults: the
 * operator settling a batch cannot know which owners are frozen without
 * reading every share account first, and unused units are not charged.
 */
export const SETTLEMENT_COMPUTE_UNITS = 400_000;

/**
 * `MAX_REQUESTS_PER_BATCH` in the program, and the account arithmetic built on
 * it. One copy, imported by `withdraw.ts` and by the tests: the program's cap
 * has moved once already, and a second copy is how it goes stale.
 *
 * The program's cap is on the measured ACCOUNT budget rather than on the
 * request count, because the withdrawal allow list adds two accounts per
 * request. Sending more groups than the program will take is rejected
 * outright, which stalls the FIFO head, so mirror the arithmetic rather than
 * guessing at it.
 */
export const MAX_REQUESTS_PER_BATCH = 6;
export const GROUP_LEN = 5;
export const LIST_ENTRIES_LEN = 2;
export const maxGroupsFor = (groupLen: number): number =>
  Math.floor((MAX_REQUESTS_PER_BATCH * GROUP_LEN) / groupLen);

/**
 * `MAX_DEPOSITS_PER_BATCH` in the program: the most parked slots one call
 * walks. It clamps too; clamping here keeps the account list the same length
 * as what it will walk.
 */
export const MAX_DEPOSITS_PER_BATCH = 8;
export const U64_MAX = 2n ** 64n - 1n;

export function u64le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

export function u128le(v: bigint): Buffer {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(v & 0xffffffffffffffffn, 0);
  b.writeBigUInt64LE(v >> 64n, 8);
  return b;
}

export function u32le(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
}

/** SPL Token `COption<Pubkey>` as instructions encode it: a 1-byte tag, then the key if set. */
const optionPubkey = (key: PublicKey | null): Buffer =>
  key ? Buffer.concat([Buffer.from([1]), key.toBuffer()]) : Buffer.from([0]);

/**
 * Token-2022 `InitializePermanentDelegate` (tag 35).
 *
 * Must come BEFORE `InitializeMint2` in the same transaction, on an account
 * allocated at [`T22_MINT_LEN_WITH_DELEGATE`]. Afterwards the extension can
 * never be added.
 *
 * The delegate may move or burn tokens from ANY account of this mint,
 * regardless of its owner or its freeze state. That is the point - it is what
 * `seize_shares` runs on - and it is why `create_vault` refuses a mint whose
 * delegate is anyone but the vault PDA.
 */
export function initializePermanentDelegate(mint: PublicKey, delegate: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN_2022_PROGRAM_ID,
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([35]), delegate.toBuffer()]),
  });
}

/**
 * The mint's permanent delegate, or `null`.
 *
 * `null` for a classic SPL mint (no extension area at all), for a Token-2022
 * mint without the extension, and for a delegate set to the zero key, which
 * the program also reads as none. Mirrors `permissioned::permanent_delegate`
 * in the program, which is the authority on this.
 */
export function permanentDelegateOf(data: Buffer, owner: PublicKey): PublicKey | null {
  if (!owner.equals(TOKEN_2022_PROGRAM_ID)) return null;
  // 165 base + 1 account-type byte, then TLV entries until the data runs out.
  let offset = 166;
  while (offset + 4 <= data.length) {
    const type = data.readUInt16LE(offset);
    const len = data.readUInt16LE(offset + 2);
    const value = offset + 4;
    if (value + len > data.length) return null;
    if (type === EXTENSION_PERMANENT_DELEGATE && len === 32) {
      const delegate = new PublicKey(data.subarray(value, value + 32));
      return delegate.equals(PublicKey.default) ? null : delegate;
    }
    offset = value + len;
  }
  return null;
}

/** SPL Token `InitializeMint2` (tag 20). Token-2022 takes the same instruction. */
export function initializeMint2(
  mint: PublicKey,
  decimals: number,
  mintAuthority: PublicKey,
  freezeAuthority: PublicKey | null,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([20, decimals]), mintAuthority.toBuffer(), optionPubkey(freezeAuthority)]),
  });
}

/** SPL Token `MintToChecked` (tag 14). Token-2022 takes the same instruction. */
export function mintToChecked(
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint,
  decimals: number,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([14]), u64le(amount), Buffer.from([decimals])]),
  });
}

/** SPL Token `TransferChecked` (tag 12). The authority signs for `source`. */
export function transferChecked(
  source: PublicKey,
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint,
  decimals: number,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([12]), u64le(amount), Buffer.from([decimals])]),
  });
}

/** SPL Token `SetAuthority` (tag 6) for the mint authority; `null` revokes it for good. */
export function setMintAuthority(
  mint: PublicKey,
  currentAuthority: PublicKey,
  newAuthority: PublicKey | null,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const MINT_TOKENS = 0;
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: currentAuthority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([6, MINT_TOKENS]), optionPubkey(newAuthority)]),
  });
}

// --- Token-2022 metadata, stored in the mint itself ---
//
// Metaplex's CreateMetadataAccountV3 refuses Token-2022 mints, so a Token-2022
// mint carries its name, symbol and URI in its own `TokenMetadata` extension,
// found through a `MetadataPointer` that points at the mint.

/** spl-token-2022 `ExtensionType::TokenMetadata`. */
const EXTENSION_TOKEN_METADATA = 19;

/** A Token-2022 mint with a metadata pointer and no other extension. */
export const TOKEN_2022_METADATA_MINT_SIZE = token2022MintSize({ metadataPointer: true });

const borshString = (s: string): Buffer => {
  const bytes = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};

/** What the `TokenMetadata` entry adds: TLV header, update authority, mint, three strings, empty extra fields. */
export const tokenMetadataSize = (name: string, symbol: string, uri: string): number =>
  2 + 2 + 32 + 32 + borshString(name).length + borshString(symbol).length + borshString(uri).length + 4;

/** Token-2022 `MetadataPointerExtension::Initialize` (tags 39, 0). Before `InitializeMint2`. */
export function initializeMetadataPointer(
  mint: PublicKey,
  authority: PublicKey,
  metadataAddress: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN_2022_PROGRAM_ID,
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([39, 0]), authority.toBuffer(), metadataAddress.toBuffer()]),
  });
}

/** spl-token-metadata-interface `Initialize`, into the mint. After `InitializeMint2`; the mint authority signs. */
export function initializeTokenMetadata(
  mint: PublicKey,
  updateAuthority: PublicKey,
  mintAuthority: PublicKey,
  metadata: { name: string; symbol: string; uri: string },
): TransactionInstruction {
  const discriminator = createHash("sha256")
    .update("spl_token_metadata_interface:initialize_account")
    .digest()
    .subarray(0, 8);
  return new TransactionInstruction({
    programId: TOKEN_2022_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: updateAuthority, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: mintAuthority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([
      discriminator,
      borshString(metadata.name),
      borshString(metadata.symbol),
      borshString(metadata.uri),
    ]),
  });
}

/** The `TokenMetadata` a Token-2022 mint carries in itself, or null if it has none. */
export function decodeToken2022Metadata(
  data: Buffer,
): { name: string; symbol: string; uri: string; updateAuthority: PublicKey | null } | null {
  for (let o = 166; o + 4 <= data.length; ) {
    const type = data.readUInt16LE(o);
    const len = data.readUInt16LE(o + 2);
    if (type === EXTENSION_TOKEN_METADATA) {
      let p = o + 4;
      const authority = new PublicKey(data.subarray(p, p + 32));
      p += 64; // update authority, then the mint
      const text = (): string => {
        const n = data.readUInt32LE(p);
        const value = data.subarray(p + 4, p + 4 + n).toString("utf8");
        p += 4 + n;
        return value;
      };
      const name = text();
      const symbol = text();
      const uri = text();
      return { name, symbol, uri, updateAuthority: authority.equals(PublicKey.default) ? null : authority };
    }
    if (type === 0) return null;
    o += 4 + len;
  }
  return null;
}

/**
 * The ATA for `owner` under `mint`.
 *
 * `tokenProgram` is required rather than defaulting to classic SPL Token,
 * because the token program is part of the SEEDS: passing the wrong one
 * derives a different address that silently reads as "no token account".
 * Vaults accept Token-2022 mints, so every caller must pass the program that
 * actually owns the mint - `(await getAccountInfo(mint)).owner`.
 */
export const associatedTokenAddress = (
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey,
): PublicKey =>
  PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];

/** Associated Token `CreateIdempotent` (tag 1): a no-op if the account exists. */
/**
 * Whether a user-list entry PDA holds a LIVE entry, as the program judges it.
 *
 * `UserListEntry::exists` is `owner == program && !data.is_empty()`, and the
 * weaker "the account exists" is not the same test. These addresses are
 * deterministic and public, so anyone can make a bare `getAccountInfo` return
 * non-null by sending lamports to one: a system-owned account with no data
 * then reads as listed here and is rejected on chain, which is a confusing
 * false positive on a path users hit directly.
 */
export async function isListed(
  connection: Connection,
  programId: PublicKey,
  entry: PublicKey,
): Promise<boolean> {
  const info = await connection.getAccountInfo(entry);
  return info !== null && info.owner.equals(programId) && info.data.length > 0;
}

export function createAssociatedTokenAccountIdempotent(
  payer: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: associatedTokenAddress(owner, mint, tokenProgram), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export interface MintInfo {
  mintAuthority: PublicKey | null;
  supply: bigint;
  decimals: number;
  isInitialized: boolean;
  freezeAuthority: PublicKey | null;
}

/**
 * SPL Token mint account layout (82 bytes; `COption` here is a 4-byte tag):
 *
 *   mint_authority COption<Pubkey> (36) | supply u64 | decimals u8 |
 *   is_initialized bool | freeze_authority COption<Pubkey> (36)
 */
export function decodeMint(data: Buffer): MintInfo {
  const option = (o: number) => (data.readUInt32LE(o) === 1 ? new PublicKey(data.subarray(o + 4, o + 36)) : null);
  return {
    mintAuthority: option(0),
    supply: data.readBigUInt64LE(36),
    decimals: data.readUInt8(44),
    isInitialized: data.readUInt8(45) === 1,
    freezeAuthority: option(46),
  };
}
