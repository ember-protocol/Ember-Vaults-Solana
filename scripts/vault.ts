/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Reading vault state, shared by the deposit and withdrawal scripts.
 *
 * These decode Borsh by hand rather than through Anchor's client. The IDL is
 * not published on chain (it is larger than the public RPCs accept), and
 * pulling in the whole Anchor client to read five fields is not worth the
 * dependency. Field order here must track `state.rs`; the layout tests in
 * `decode.test.ts` guard the offsets that are not self-describing.
 */

import { type Connection, PublicKey } from "@solana/web3.js";

import {
  type Cluster,
  accountDiscriminator,
  die,
  vaultPdas,
} from "./common";
import { type VaultRecord, matchVaults, readManifest } from "./deployments";

// --- Borsh cursor ----------------------------------------------------------------

/** A forward-only reader over an account's data. */
export class Cursor {
  constructor(
    private readonly data: Buffer,
    private offset = 0,
  ) {}

  skip(n: number): this {
    this.offset += n;
    return this;
  }
  u8(): number {
    return this.data.readUInt8(this.offset++);
  }
  bool(): boolean {
    return this.u8() === 1;
  }
  u64(): bigint {
    const v = this.data.readBigUInt64LE(this.offset);
    this.offset += 8;
    return v;
  }
  u128(): bigint {
    const lo = this.data.readBigUInt64LE(this.offset);
    const hi = this.data.readBigUInt64LE(this.offset + 8);
    this.offset += 16;
    return (hi << 64n) | lo;
  }
  pubkey(): PublicKey {
    const k = new PublicKey(this.data.subarray(this.offset, this.offset + 32));
    this.offset += 32;
    return k;
  }
  string(): string {
    const len = this.data.readUInt32LE(this.offset);
    const s = this.data.subarray(this.offset + 4, this.offset + 4 + len).toString("utf8");
    this.offset += 4 + len;
    return s;
  }
  bytes(n: number): Buffer {
    const b = this.data.subarray(this.offset, this.offset + n);
    this.offset += n;
    return b;
  }
  vec<T>(item: (c: Cursor) => T): T[] {
    const len = this.data.readUInt32LE(this.offset);
    this.offset += 4;
    return Array.from({ length: len }, () => item(this));
  }
}

/** Fails unless `data` starts with the discriminator for `name`. */
function expect(data: Buffer, name: string): Cursor {
  if (!data.subarray(0, 8).equals(accountDiscriminator(name))) {
    die(`account is not a ${name}`);
  }
  return new Cursor(data, 8);
}

// --- Vault -----------------------------------------------------------------------

export interface VaultState {
  name: string;
  admin: PublicKey;
  operator: PublicKey;
  rateManager: PublicKey;
  collateralMint: PublicKey;
  shareMint: PublicKey;
  blacklisted: PublicKey[];
  paused: boolean;
  pausedDeposits: boolean;
  pausedWithdrawals: boolean;
  pausedPrivileged: boolean;
  subAccounts: PublicKey[];
  rate: bigint;
  maxRateChangePerUpdate: bigint;
  rateUpdateInterval: bigint;
  rateLastUpdatedAt: bigint;
  feePercentage: bigint;
  pendingSharesToBurn: bigint;
  /** Platform fee charged against TVL and not yet collected. */
  feeAccrued: bigint;
  /** When accrual was last settled (ms). */
  feeLastChargedAt: bigint;
  minWithdrawalShares: bigint;
  maxTvl: bigint;
  sequenceNumber: bigint;
  parkingLot: PublicKey;
  /** Size of the deposit allow list; members are `depositUserPda` accounts. */
  depositUserCount: bigint;
  /** Size of the withdrawal allow list; members are `withdrawalUserPda` accounts. */
  withdrawalUserCount: bigint;
  /** Shares are a permissioned asset: freezable, and seizable with a delegate. */
  permissioned: boolean;
  reserved: Buffer;
}

/** Port of `state::Vault`, in declaration order. */
/** `Vault._reserved`: zeros held back for fields a later upgrade adds. */
export const VAULT_RESERVED_LEN = 512;

/** `8 + Vault::INIT_SPACE`. A vault is allocated at its maximum size. */
const VAULT_LEN = 5542;

/**
 * `8 + Vault::INIT_SPACE` of the build that still carried `Vault.balance: u64`.
 *
 * The field sat mid-struct, so an account written by that build decodes under
 * this layout as plausible garbage rather than failing - Borsh ignores the 8
 * trailing bytes and every field past `fee_percentage` reads its neighbour.
 * Refused by length instead, so operator tooling says so rather than printing
 * a wrong `max_tvl`.
 */
const VAULT_LEN_WITH_TRACKED_BALANCE = VAULT_LEN + 8;

export function decodeVault(data: Buffer): VaultState {
  if (data.length === VAULT_LEN_WITH_TRACKED_BALANCE) {
    die(
      `this vault is ${data.length} bytes: it was created by a build that tracked\n` +
        `       Vault.balance, and its fields do not line up with this one. It has to be\n` +
        `       recreated, not read.`,
    );
  }
  if (data.length !== VAULT_LEN) {
    die(`a Vault account is ${VAULT_LEN} bytes, this one is ${data.length}`);
  }
  const c = expect(data, "Vault");
  c.u8(); // bump
  const name = c.string();
  const admin = c.pubkey();
  const operator = c.pubkey();
  const rateManager = c.pubkey();
  const collateralMint = c.pubkey();
  const shareMint = c.pubkey();
  const blacklisted = c.vec((x) => x.pubkey());
  const paused = c.bool();
  const pausedDeposits = c.bool();
  const pausedWithdrawals = c.bool();
  const pausedPrivileged = c.bool();
  const subAccounts = c.vec((x) => x.pubkey());
  const rate = c.u64();
  const maxRateChangePerUpdate = c.u64();
  const rateUpdateInterval = c.u64();
  const rateLastUpdatedAt = c.u64();
  const feePercentage = c.u64();
  const pendingSharesToBurn = c.u64();
  // PlatformFee { accrued, last_charged_at }
  const feeAccrued = c.u64();
  const feeLastChargedAt = c.u64();
  const minWithdrawalShares = c.u64();
  const maxTvl = c.u64();
  const sequenceNumber = c.u128();
  const parkingLot = c.pubkey();
  const depositUserCount = c.u64();
  const withdrawalUserCount = c.u64();
  // WithdrawalFee { permanent, time_based, threshold, fee_exempt: Vec<Pubkey> }.
  // Walked rather than skipped by a fixed width, because the vector is
  // variable-length and `permissioned` sits behind it.
  c.skip(8 + 8 + 8);
  c.vec((x) => x.pubkey());
  const permissioned = c.bool();
  const reserved = c.bytes(VAULT_RESERVED_LEN);
  return {
    name, admin, operator, rateManager, collateralMint, shareMint, blacklisted,
    paused, pausedDeposits, pausedWithdrawals, pausedPrivileged, subAccounts,
    rate, maxRateChangePerUpdate, rateUpdateInterval, rateLastUpdatedAt,
    feePercentage, pendingSharesToBurn, feeAccrued, feeLastChargedAt, minWithdrawalShares,
    maxTvl, sequenceNumber, parkingLot, depositUserCount, withdrawalUserCount,
    permissioned, reserved,
  };
}

// --- VaultAccount ----------------------------------------------------------------

export interface PendingRequest {
  owner: PublicKey;
  receiver: PublicKey;
  shares: bigint;
  estimatedWithdrawAmount: bigint;
  timestamp: bigint;
  sequenceNumber: bigint;
}

export interface VaultAccountState {
  lastDepositTs: bigint;
  totalPendingWithdrawalShares: bigint;
  pendingWithdrawalRequests: PendingRequest[];
  cancelWithdrawRequest: bigint[];
  nextRequestNonce: bigint;
  /** Seed for this owner's next parking-lot `DepositRequest`. */
  nextParkNonce: bigint;
}

const request = (c: Cursor): PendingRequest => ({
  owner: c.pubkey(),
  receiver: c.pubkey(),
  shares: c.u64(),
  estimatedWithdrawAmount: c.u64(),
  timestamp: c.u64(),
  sequenceNumber: c.u128(),
});

/** Port of `state::VaultAccount`. */
export function decodeVaultAccount(data: Buffer): VaultAccountState {
  const c = expect(data, "VaultAccount");
  c.u8(); // bump
  c.pubkey(); // vault
  c.pubkey(); // owner
  return {
    lastDepositTs: c.u64(),
    totalPendingWithdrawalShares: c.u64(),
    pendingWithdrawalRequests: c.vec(request),
    cancelWithdrawRequest: c.vec((x) => x.u128()),
    nextRequestNonce: c.u64(),
    nextParkNonce: c.u64(),
  };
}

/**
 * The owner's `VaultAccount`, or null when they have never withdrawn or
 * deposited into this vault. A fresh owner's `next_request_nonce` is 0, which
 * is what `redeem_shares` seeds the first request address with.
 */
export async function fetchVaultAccount(
  connection: Connection,
  address: PublicKey,
): Promise<VaultAccountState | null> {
  const account = await connection.getAccountInfo(address);
  return account === null ? null : decodeVaultAccount(account.data as Buffer);
}

// --- WithdrawalRequestAccount ----------------------------------------------------

export interface WithdrawalRequestAccount {
  address: PublicKey;
  vault: PublicKey;
  nonce: bigint;
  queueIndex: bigint;
  request: PendingRequest;
}

/** Port of `state::WithdrawalRequestAccount`. */
export function decodeWithdrawalRequest(address: PublicKey, data: Buffer): WithdrawalRequestAccount {
  const c = expect(data, "WithdrawalRequestAccount");
  c.u8(); // bump
  return { address, vault: c.pubkey(), nonce: c.u64(), queueIndex: c.u64(), request: request(c) };
}

/**
 * Every open request for `vault`, in queue order.
 *
 * Request addresses are keyed by owner and nonce, so a settler cannot derive
 * the queue's contents: it has to list them. `process_withdrawal_requests`
 * checks each against the queue head, so the order here is a convenience, not
 * a trust assumption.
 */
export async function fetchWithdrawalRequests(
  connection: Connection,
  programId: PublicKey,
  vault: PublicKey,
): Promise<WithdrawalRequestAccount[]> {
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [
      { memcmp: { offset: 0, bytes: bs58(accountDiscriminator("WithdrawalRequestAccount")) } },
      { memcmp: { offset: 9, bytes: vault.toBase58() } }, // discriminator + bump
    ],
  });
  return accounts
    .map((a) => decodeWithdrawalRequest(a.pubkey, a.account.data as Buffer))
    .sort((a, b) => (a.queueIndex < b.queueIndex ? -1 : a.queueIndex > b.queueIndex ? 1 : 0));
}

/** base58, for `memcmp` filters. web3.js wants a string, not bytes. */
function bs58(bytes: Buffer): string {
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

// --- picking a vault --------------------------------------------------------------

/**
 * The share mint identifying the vault to act on. `--vault` takes whichever
 * of a vault's three names is to hand: its share mint, its vault account (the
 * address events call `vault_id`), or the name it was created with. The last
 * two are resolved from the cluster's manifest, so they only work for a vault
 * recorded there; a share mint is always accepted as given.
 *
 * An address is resolved BEFORE a name, so that what the manifest says can
 * never redirect an address the operator typed. Names are matched by
 * [`vaultSlug`], ignoring case and punctuation, so were it the other way
 * round a record whose name happened to be some other vault's share mint
 * would silently capture that address, on a tool that moves funds.
 *
 * With no flag, the manifest's only vault. Ambiguity is an error rather than
 * a guess, since the wrong pick moves real funds.
 */
export function resolveShareMint(cluster: Cluster, flag: string | undefined): PublicKey {
  const vaults = readManifest(cluster).vaults ?? {};
  const entries = Object.entries(vaults);
  const listing = () =>
    entries.map(([k, v]) => `         ${k.padEnd(28)} ${v.name.padEnd(28)} ${v.shareMint}`).join("\n");

  if (flag === undefined) {
    if (entries.length === 0) {
      die(
        `no vault recorded for ${cluster}.\n` +
          `       Create one with:  yarn create-vault --cluster ${cluster}\n` +
          `       or name an existing vault with --vault <name|share mint>`,
      );
    }
    if (entries.length > 1) {
      die(`${cluster} has ${entries.length} vaults; name one with --vault\n` + listing());
    }
    return new PublicKey((entries[0] as [string, VaultRecord])[1].shareMint);
  }

  let asKey: PublicKey | null = null;
  try {
    asKey = new PublicKey(flag);
  } catch {
    asKey = null;
  }
  if (asKey !== null) {
    // The vault account is what the events and the explorer call the vault, so
    // it is a likely thing to paste. Map it back here rather than deriving a
    // PDA from it and reporting that nothing is there.
    const record = Object.values(vaults).find((v) => v.vault === flag || v.shareMint === flag);
    return new PublicKey(record?.shareMint ?? flag);
  }

  const matches = matchVaults(vaults, flag);
  if (matches.length === 1) {
    return new PublicKey((matches[0] as [string, VaultRecord])[1].shareMint);
  }
  if (matches.length > 1) {
    die(`${cluster} has ${matches.length} vaults named '${flag}'; use a share mint\n` + listing());
  }

  die(
    `no vault named '${flag}' on ${cluster}, and it is not a public key.\n` +
      (entries.length ? `       Recorded vaults:\n` + listing() : `       No vaults are recorded.`),
  );
}

/** The vault's PDAs plus its decoded state, or a clear failure. */
/**
 * The vault's liquidity: what the custody token account itself holds.
 *
 * There is no field to read. The custody account IS the figure, as in the EVM
 * vault's `IERC20(asset()).balanceOf(address(this))`.
 */
export async function custodyBalance(
  connection: Connection,
  vaultCollateral: PublicKey,
): Promise<bigint> {
  const r = await connection.getTokenAccountBalance(vaultCollateral);
  return BigInt(r.value.amount);
}

export async function loadVault(
  connection: Connection,
  programId: PublicKey,
  shareMint: PublicKey,
): Promise<{ pdas: ReturnType<typeof vaultPdas>; state: VaultState }> {
  const pdas = vaultPdas(programId, shareMint);
  const account = await connection.getAccountInfo(pdas.vault);
  if (account === null) {
    die(`no vault at ${pdas.vault.toBase58()} for share mint ${shareMint.toBase58()}`);
  }
  if (!(account as { owner: PublicKey }).owner.equals(programId)) {
    die(`${pdas.vault.toBase58()} is not owned by ${programId.toBase58()}`);
  }
  return { pdas, state: decodeVault((account as { data: Buffer }).data) };
}
