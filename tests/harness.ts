/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Shared machinery for the localnet suite.
 *
 * The tests talk to the program with raw instructions rather than through the
 * ops scripts, because most of what they assert is a REJECTION with a specific
 * error code, and the scripts deliberately refuse to build those transactions.
 *
 * [`run.ts`](run.ts) provides the validator, the deployed program and a funded
 * key directory through the environment; nothing here starts or stops
 * anything, so a single fixture can serve a whole file.
 */
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, MINT_SIZE, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
  T22_MINT_LEN_WITH_DELEGATE, associatedTokenAddress, depositUserPda, eventCpiAccounts,
  initializeMint2, initializePermanentDelegate, instructionDiscriminator, mintToChecked,
  programDataAddress, protocolConfigPda, token2022MintSize, u64le,
  vaultAccountPda, vaultPdas, withdrawalRequestPda, withdrawalUserPda, type VaultPdas,
} from "../scripts/common";
import { decodeVaultAccount } from "../scripts/vault";
import { decodeMint } from "../scripts/common";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined) throw new Error(`${k} is not set; run the suite through tests/run.ts`);
  return v;
};

export const RPC_URL = env("EMBER_TEST_RPC");
export const PROGRAM_ID = new PublicKey(env("EMBER_TEST_PROGRAM_ID"));
export const KEY_DIR = env("EMBER_TEST_KEYS");

export const connection = new Connection(RPC_URL, "confirmed");
export const loadKey = (name: string): Keypair =>
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(KEY_DIR, `${name}.json`), "utf8"))));

/**
 * Every program error, generated from `errors.rs` via the IDL so a test can
 * never assert against a code the program no longer uses, plus the two
 * non-program codes the suite needs.
 */
export const E = {
  unsupportedPackage: 7000,
  packageAlreadySupported: 7001,
  invalidRecipient: 7002,
  protocolInvalidRate: 7003,
  protocolInvalidFeePercentage: 7004,
  protocolPaused: 7005,
  invalidRateInterval: 7006,
  protocolSameValue: 7007,
  unauthorized: 7008,
  invalidPermission: 8000,
  invalidAccount: 8001,
  invalidRate: 8002,
  invalidFeePercentage: 8003,
  zeroAmount: 8004,
  invalidStatus: 8005,
  vaultPaused: 8006,
  insufficientBalance: 8007,
  blacklistedAccount: 8008,
  insufficientShares: 8009,
  invalidInterval: 8010,
  invalidAmount: 8011,
  invalidRequest: 8012,
  userDoesNotHaveAccount: 8013,
  sameValue: 8014,
  alreadyExists: 8015,
  maxTvlReached: 8016,
  receiptTokenSupplyNotEmpty: 8017,
  subAccount: 8018,
  deprecatedFunctionUsage: 8019,
  slippageToleranceExceeded: 8020,
  depositNotAllowed: 8021,
  invalidPauseOperation: 8022,
  useParkingLot: 8023,
  withdrawalNotAllowed: 8024,
  capacityExceeded: 8100,
  tooManyPendingRequests: 8101,
  queueFull: 8102,
  queueEmpty: 8103,
  invalidRemainingAccounts: 8104,
  accountMismatch: 8105,
  nameTooLong: 8106,
  noPendingAdmin: 8107,
  unsupportedMintExtension: 8108,
  notPermissioned: 8109,
  permanentDelegateMissing: 8110,
  parkingLotInvalidPermission: 9100,
  parkingLotZeroAmount: 9101,
  parkingLotOperationPaused: 9102,
  parkingLotInvalidRequest: 9103,
  parkingLotInvalidReceiver: 9104,
  parkingLotBlacklistedAccount: 9105,
  parkingLotInvalidAccount: 9106,
  parkingLotSameValue: 9107,
  parkingLotIndexOutOfBounds: 9108,
  parkingLotDepositNotAllowed: 9109,
  parkingLotVaultMismatch: 9110,
  parkingLotNotRegistered: 9111,
  parkingLotNotEmpty: 9112,
  overflow: 9000,
  divisionByZero: 9001,
  /** Anchor, not the program: a duplicate `mut` account in one instruction. */
  anchorDuplicateMutable: 2040,
  /** SPL Token `AccountFrozen`. */
  accountFrozen: 17,
} as const;

export interface SendResult {
  ok: boolean;
  /** The custom program error, or null when the failure was not one. */
  code: number | null;
  /**
   * The transaction ran out of compute units. Its own flag because the marker
   * sits at the END of a long log array, past where `detail` is truncated,
   * and because the runtime words it several ways depending on whether the
   * budget ran out inside a CPI or in the calling program.
   */
  exhaustedCompute: boolean;
  detail: string;
}

/** Turns a log blob into the failure a test asserts against. */
function classify(blob: string): SendResult {
  const hex = blob.match(/custom program error: (0x[0-9a-fA-F]+)/);
  const dec = blob.match(/"Custom":\s*(\d+)/);
  const code = hex ? parseInt(hex[1]!, 16) : dec ? parseInt(dec[1]!, 10) : null;
  const exhaustedCompute =
    /ProgramFailedToComplete|Program failed to complete|exceeded CUs|exceeded maximum number of instructions|Computational ?budget ?exceeded/i.test(blob);
  // Head AND tail: the failing instruction is at the front of the log and
  // the reason is at the very end, so a plain prefix shows neither.
  const detail = blob.length > 3000 ? `${blob.slice(0, 1200)} … ${blob.slice(-1800)}` : blob;
  return { ok: false, code, exhaustedCompute, detail };
}

/**
 * Sends and confirms, returning the failure rather than throwing it.
 *
 * Two different failures have to be caught, and only one of them throws.
 * `sendTransaction` runs preflight and THROWS when the simulation fails,
 * which is how almost every refusal in this suite arrives. But a transaction
 * that passes preflight and then fails on execution - the state moved between
 * the two, or it ran out of compute - makes `confirmTransaction` RESOLVE with
 * a non-null `value.err`. Ignoring that would report a rolled-back
 * transaction as a success and let `mustSucceed` accept it.
 */
export async function send(ixs: TransactionInstruction[], signers: Keypair[]): Promise<SendResult> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0]!.publicKey;
  try {
    const sig = await connection.sendTransaction(tx, signers);
    const confirmation = await connection.confirmTransaction(sig, "confirmed");
    if (confirmation.value.err !== null) {
      // The confirmation carries the error but no logs, so the logs come from
      // the recorded transaction. A node that has already pruned it leaves
      // the error alone to classify, which still names the program code.
      const recorded = await connection.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      return classify(
        `${JSON.stringify(recorded?.meta?.logMessages ?? [])} ${JSON.stringify(confirmation.value.err)}`,
      );
    }
    return { ok: true, code: null, exhaustedCompute: false, detail: sig };
  } catch (e) {
    return classify(
      `${JSON.stringify((e as { logs?: string[] }).logs ?? [])} ${String((e as Error).message ?? e)}`,
    );
  }
}

/** Asserts the transaction lands, and hands back its signature. */
export async function mustSucceed(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const r = await send(ixs, signers);
  if (!r.ok) throw new Error(`expected success, failed with ${r.code ?? "no code"}: ${r.detail}`);
  return r.detail;
}

/**
 * The bodies of one event type a transaction emitted, in order.
 *
 * `emit_cpi!` does not log: it calls the program back with the event as
 * instruction data, so the event is an INNER instruction whose data is an
 * 8-byte self-CPI tag, the 8-byte event discriminator, then the borsh body.
 * Nothing in the logs carries it.
 */
export async function eventsOf(signature: string, name: string): Promise<Buffer[]> {
  const wanted = Buffer.concat([
    EVENT_CPI_TAG,
    createHash("sha256").update(`event:${name}`).digest().subarray(0, 8),
  ]);
  // Confirmed and indexed are not the same instant on a local validator, so
  // a just-landed transaction can read back as null once.
  let tx = null as Awaited<ReturnType<typeof connection.getTransaction>>;
  for (let attempt = 0; attempt < 10 && tx === null; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
    tx = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
  }
  if (tx === null) throw new Error(`the validator has no record of ${signature}`);
  const keys = tx.transaction.message.staticAccountKeys;
  const out: Buffer[] = [];
  for (const group of tx.meta?.innerInstructions ?? []) {
    for (const ix of group.instructions) {
      if (!keys[ix.programIdIndex]?.equals(PROGRAM_ID)) continue;
      const data = base58(ix.data);
      if (data.subarray(0, wanted.length).equals(wanted)) out.push(data.subarray(wanted.length));
    }
  }
  return out;
}

/** Anchor's `emit_cpi!` discriminator, ahead of the event's own. */
const EVENT_CPI_TAG = Buffer.from("e445a52e51cb9a1d", "hex");

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Inner-instruction data arrives base58-encoded, and `bs58` is not a dependency here. */
function base58(encoded: string): Buffer {
  let n = 0n;
  for (const ch of encoded) {
    const digit = BASE58.indexOf(ch);
    if (digit < 0) throw new Error(`${encoded} is not base58`);
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let leading = 0;
  while (leading < encoded.length && encoded[leading] === "1") leading++;
  return Buffer.from([...Array<number>(leading).fill(0), ...bytes]);
}

/** Asserts the transaction is rejected with exactly `code`. */
export async function mustFail(code: number, ixs: TransactionInstruction[], signers: Keypair[]): Promise<void> {
  const r = await send(ixs, signers);
  if (r.ok) throw new Error(`expected error ${code}, but the transaction succeeded`);
  if (r.code !== code) throw new Error(`expected error ${code}, got ${r.code ?? "no code"}: ${r.detail}`);
}

// --- token-account reads -----------------------------------------------------

/** `AccountState` sits at offset 108 in a token account; 2 is Frozen. */
export async function isFrozen(account: PublicKey): Promise<boolean> {
  const info = await connection.getAccountInfo(account);
  return info !== null && info.data[108] === 2;
}

export async function tokenBalance(account: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(account);
  return info === null ? 0n : info.data.readBigUInt64LE(64);
}

// --- Token-2022 mint with a permanent delegate -------------------------------

/**
 * Token-2022 `InitializeMint2` (tag 20).
 *
 * The delegate builder and the mint size come from `scripts/common.ts`, so
 * the suite provisions a seizable mint through the very code `create-vault`
 * ships rather than through a copy that could drift from it.
 */
export const initializeMint2T22 = (
  mint: PublicKey,
  decimals: number,
  mintAuthority: PublicKey,
  freezeAuthority: PublicKey | null,
): TransactionInstruction =>
  initializeMint2(mint, decimals, mintAuthority, freezeAuthority, TOKEN_2022_PROGRAM_ID);

export const ataFor = associatedTokenAddress;

/** Associated Token `CreateIdempotent` (tag 1). */
export const createAta = (payer: PublicKey, owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): TransactionInstruction =>
  new TransactionInstruction({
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

const borshString = (s: string): Buffer => {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
};

export const u128le = (v: bigint): Buffer => {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(v & 0xffffffffffffffffn, 0);
  b.writeBigUInt64LE(v >> 64n, 8);
  return b;
};

// --- the fixture -------------------------------------------------------------

export interface Fixture {
  wallet: Keypair;       // protocol admin, vault admin, payer, upgrade authority
  operator: Keypair;
  guardian: Keypair;
  rateManager: Keypair;
  holder: Keypair;
  outsider: Keypair;
  collateralMint: PublicKey;
  shareMint: PublicKey;
  /**
   * The SHARE mint's token program. Token-2022 by default; a permissioned
   * vault is also legal on classic SPL Token, which has a freeze authority
   * but no permanent delegate, so it can freeze and thaw but never seize.
   */
  shareTokenProgram: PublicKey;
  /**
   * The COLLATERAL mint's token program, classic SPL by default. A
   * Token-2022 collateral mint derives different associated addresses for the
   * same owner and mint, so it has to reach every ATA derivation and every
   * `collateral_token_program` account rather than only the mint.
   */
  collateralTokenProgram: PublicKey;
  decimals: number;
  config: PublicKey;
  pdas: VaultPdas;
  holderCollateral: PublicKey;
  holderShares: PublicKey;
  holderAccount: PublicKey;
}

/**
 * A permissioned vault with a funded holder, built from scratch.
 *
 * Each call makes a FRESH share mint, so the vault PDA is new and the fixture
 * can be rebuilt against a validator that already holds earlier runs. Only the
 * protocol config is global, so initializing it is allowed to fail.
 *
 * `shareTokenProgram` picks which token program the SHARE mint lives on. The
 * default, Token-2022 with a permanent delegate, is the full permissioned
 * surface. Classic SPL Token gives a vault that freezes and thaws but cannot
 * seize, which `create_vault` admits on purpose.
 *
 * `collateralTokenProgram` picks the COLLATERAL mint's, classic SPL by
 * default. A Token-2022 collateral mint is born bare: every extension
 * `create_vault` forbids would make the vault uncreatable.
 */
export async function setupPermissionedVault(
  opts: { decimals?: number; shareTokenProgram?: PublicKey; collateralTokenProgram?: PublicKey } = {},
): Promise<Fixture> {
  const decimals = opts.decimals ?? 6;
  const shareTokenProgram = opts.shareTokenProgram ?? TOKEN_2022_PROGRAM_ID;
  const collateralTokenProgram = opts.collateralTokenProgram ?? TOKEN_PROGRAM_ID;
  const t22 = shareTokenProgram.equals(TOKEN_2022_PROGRAM_ID);
  const wallet = loadKey("wallet");
  const operator = loadKey("operator");
  const guardian = loadKey("guardian");
  const rateManager = loadKey("rate-manager");
  const holder = loadKey("holder");
  const outsider = loadKey("outsider");

  const collateral = Keypair.generate();
  // A Token-2022 mint with no extensions is the bare 82 bytes, exactly as on
  // classic SPL; only a TLV area would change the size.
  const collateralSpace = token2022MintSize({});
  const mintRent = await connection.getMinimumBalanceForRentExemption(collateralSpace);
  await mustSucceed([
    SystemProgram.createAccount({
      fromPubkey: wallet.publicKey, newAccountPubkey: collateral.publicKey,
      lamports: mintRent, space: collateralSpace, programId: collateralTokenProgram,
    }),
    initializeMint2(collateral.publicKey, decimals, wallet.publicKey, null, collateralTokenProgram),
  ], [wallet, collateral]);

  // The vault PDA derives from the share mint's address, so it can be named as
  // the mint's own authorities before anything exists on chain.
  const share = Keypair.generate();
  const pdas = vaultPdas(PROGRAM_ID, share.publicKey);
  // The vault PDA is both mint and freeze authority either way. Only
  // Token-2022 can carry the permanent delegate that makes seizure possible.
  const shareSpace = t22 ? T22_MINT_LEN_WITH_DELEGATE : MINT_SIZE;
  const shareRent = await connection.getMinimumBalanceForRentExemption(shareSpace);
  await mustSucceed([
    SystemProgram.createAccount({
      fromPubkey: wallet.publicKey, newAccountPubkey: share.publicKey,
      lamports: shareRent, space: shareSpace, programId: shareTokenProgram,
    }),
    ...(t22
      ? [
          initializePermanentDelegate(share.publicKey, pdas.vault),
          initializeMint2T22(share.publicKey, decimals, pdas.vault, pdas.vault),
        ]
      : [initializeMint2(share.publicKey, decimals, pdas.vault, pdas.vault)]),
  ], [wallet, share]);

  const config = protocolConfigPda(PROGRAM_ID);
  // Global and one-shot: already done on a reused validator.
  await send([new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: programDataAddress(PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: instructionDiscriminator("initialize_protocol"),
  })], [wallet]);
  await send([new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator("set_guardian"), guardian.publicKey.toBuffer()]),
  })], [wallet]);

  await mustSucceed([new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: pdas.vault, isSigner: false, isWritable: true },
      { pubkey: collateral.publicKey, isSigner: false, isWritable: false },
      { pubkey: share.publicKey, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: collateralTokenProgram, isSigner: false, isWritable: false },
      { pubkey: shareTokenProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([
      instructionDiscriminator("create_vault"),
      borshString("Localnet Permissioned Vault"),
      wallet.publicKey.toBuffer(),
      operator.publicKey.toBuffer(),
      u64le(10_000_000n),        // max_rate_change_per_update
      u64le(0n),                 // fee_percentage
      u64le(1n),                 // min_withdrawal_shares
      u64le(3_600_000n),         // rate_update_interval
      u64le(1_000_000_000_000n), // max_tvl
      Buffer.alloc(4),           // sub_accounts: []
      rateManager.publicKey.toBuffer(),
      Buffer.from([1]),          // permissioned
    ]),
  })], [wallet]);

  const holderCollateral = associatedTokenAddress(holder.publicKey, collateral.publicKey, collateralTokenProgram);
  const holderShares = associatedTokenAddress(holder.publicKey, share.publicKey, shareTokenProgram);
  await mustSucceed([
    createAta(wallet.publicKey, holder.publicKey, collateral.publicKey, collateralTokenProgram),
    createAta(wallet.publicKey, holder.publicKey, share.publicKey, shareTokenProgram),
    mintToChecked(collateral.publicKey, holderCollateral, wallet.publicKey, 1_000_000_000n, decimals,
      collateralTokenProgram),
  ], [wallet]);

  const holderAccount = vaultAccountPda(PROGRAM_ID, pdas.vault, holder.publicKey);
  await mustSucceed([new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: pdas.vault, isSigner: false, isWritable: true },
      { pubkey: collateral.publicKey, isSigner: false, isWritable: false },
      { pubkey: share.publicKey, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: holder.publicKey, isSigner: true, isWritable: true },
      { pubkey: holderAccount, isSigner: false, isWritable: true },
      { pubkey: depositUserPda(PROGRAM_ID, pdas.vault, holder.publicKey), isSigner: false, isWritable: false },
      { pubkey: holderCollateral, isSigner: false, isWritable: true },
      { pubkey: holderShares, isSigner: false, isWritable: true },
      { pubkey: collateralTokenProgram, isSigner: false, isWritable: false },
      { pubkey: shareTokenProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator("deposit_asset"), u64le(500_000_000n), u64le(0n)]),
  })], [holder]);

  return {
    wallet, operator, guardian, rateManager, holder, outsider,
    collateralMint: collateral.publicKey, shareMint: share.publicKey, shareTokenProgram,
    collateralTokenProgram, decimals,
    config, pdas, holderCollateral, holderShares, holderAccount,
  };
}

// --- instruction builders ----------------------------------------------------

/**
 * Token-2022 `Reallocate` for `MemoTransfer`, then `MemoTransferExtension::
 * Enable`: incoming transfers must now be preceded by a memo instruction.
 *
 * Hand-rolled like every other token instruction in this suite, which carries
 * no `@solana/spl-token` dependency. `29` is `TokenInstruction::Reallocate`
 * and each extension after it is its `ExtensionType` as a little-endian
 * `u16`, `MemoTransfer` being 8; `30` is the extension instruction and `0`
 * its `Enable` variant.
 *
 * The holder signs both. Nothing about this needs the vault's permission,
 * which is the point of the tests that use it.
 */
export const closeToTransfersIxs = (
  account: PublicKey, owner: PublicKey, tokenProgram: PublicKey,
): TransactionInstruction[] => [
  new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([29, 8, 0]),
  }),
  new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([30, 0]),
  }),
];

/** `MemoTransferExtension::Disable`, the `1` variant. */
export const openToTransfersIx = (
  account: PublicKey, owner: PublicKey, tokenProgram: PublicKey,
): TransactionInstruction =>
  new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([30, 1]),
  });

/** The share mint's supply, which a share return must leave alone. */
export async function shareSupply(f: Fixture): Promise<bigint> {
  const info = await connection.getAccountInfo(f.shareMint);
  if (info === null) throw new Error("the share mint must exist");
  return decodeMint(info.data).supply;
}

export const freezeIx = (
  f: Fixture, signer: PublicKey, frozen: boolean, account: PublicKey,
): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.shareMint, isSigner: false, isWritable: false },
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([
      instructionDiscriminator("set_share_account_frozen"),
      Buffer.from([frozen ? 1 : 0]),
    ]),
  });

export const seizeIx = (
  f: Fixture, signer: PublicKey, amount: bigint, burn: boolean, source: PublicKey, destination: PublicKey,
): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.shareMint, isSigner: false, isWritable: true },
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator("seize_shares"), u64le(amount), Buffer.from([burn ? 1 : 0])]),
  });

/** `seize_shares` with `burn: true` takes no destination; the program id is the filler. */
export const NO_DESTINATION = PROGRAM_ID;

export const vaultOpIx = (
  f: Fixture, name: string, signer: PublicKey, args: Buffer,
): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: name === "pause_non_admin_operations" },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator(name), args]),
  });

/** Guardian-only; there is no protocol-admin path. */
export const protocolPauseIx = (f: Fixture, signer: PublicKey, paused: boolean): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([
      instructionDiscriminator("guardian_pause_non_admin_operations"),
      Buffer.from([paused ? 1 : 0]),
    ]),
  });

export const redeemIx = (f: Fixture, shares: bigint, requestPda: PublicKey): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.shareMint, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: f.pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: f.holderAccount, isSigner: false, isWritable: true },
      { pubkey: f.holder.publicKey, isSigner: true, isWritable: true },
      { pubkey: requestPda, isSigner: false, isWritable: true },
      { pubkey: f.holderShares, isSigner: false, isWritable: true },
      { pubkey: withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey), isSigner: false, isWritable: false },
      { pubkey: withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey), isSigner: false, isWritable: false },
      { pubkey: f.collateralMint, isSigner: false, isWritable: false },
      { pubkey: f.holderCollateral, isSigner: false, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      { pubkey: f.collateralTokenProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator("redeem_shares"), u64le(shares), f.holder.publicKey.toBuffer()]),
  });

export const cancelIx = (f: Fixture, sequenceNumber: bigint): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: false },
      { pubkey: f.holderAccount, isSigner: false, isWritable: true },
      { pubkey: f.holder.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator("cancel_pending_withdrawal_request"), u128le(sequenceNumber)]),
  });

/**
 * Settlement over one or more requests.
 *
 * `process.rs` takes one group of five per request, FIFO, and every request
 * costs a group whether it pays out or is skipped. All of this suite's
 * requests belong to the same holder, so the four accounts after the request
 * are the same each time.
 */
export const processManyIx = (f: Fixture, requests: PublicKey[]): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.collateralMint, isSigner: false, isWritable: false },
      { pubkey: f.shareMint, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: f.pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: f.operator.publicKey, isSigner: true, isWritable: false },
      { pubkey: f.collateralTokenProgram, isSigner: false, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
      ...requests.flatMap((request) => [
        { pubkey: request, isSigner: false, isWritable: true },
        { pubkey: f.holderAccount, isSigner: false, isWritable: true },
        { pubkey: f.holderShares, isSigner: false, isWritable: true },
        { pubkey: f.holderCollateral, isSigner: false, isWritable: true },
        { pubkey: f.holder.publicKey, isSigner: false, isWritable: true },
      ]),
    ],
    data: Buffer.concat([instructionDiscriminator("process_withdrawal_requests"), u64le(BigInt(requests.length))]),
  });

/** One request's five-account group, in the order `process.rs` documents. */
export const processIx = (f: Fixture, count: bigint, requestPda: PublicKey): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.collateralMint, isSigner: false, isWritable: false },
      { pubkey: f.shareMint, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: f.pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: f.operator.publicKey, isSigner: true, isWritable: false },
      { pubkey: f.collateralTokenProgram, isSigner: false, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
      { pubkey: requestPda, isSigner: false, isWritable: true },
      { pubkey: f.holderAccount, isSigner: false, isWritable: true },
      { pubkey: f.holderShares, isSigner: false, isWritable: true },
      { pubkey: f.holderCollateral, isSigner: false, isWritable: true },
      { pubkey: f.holder.publicKey, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([instructionDiscriminator("process_withdrawal_requests"), u64le(count)]),
  });

/** The holder's next request address, and the sequence number once queued. */
export async function nextRequest(f: Fixture): Promise<PublicKey> {
  const info = await connection.getAccountInfo(f.holderAccount);
  const nonce = info === null ? 0n : decodeVaultAccount(info.data).nextRequestNonce;
  return withdrawalRequestPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey, nonce);
}

export async function pendingSequence(f: Fixture): Promise<bigint> {
  const info = await connection.getAccountInfo(f.holderAccount);
  if (info === null) throw new Error("the holder has no vault account");
  const req = decodeVaultAccount(info.data).pendingWithdrawalRequests[0];
  if (req === undefined) throw new Error("the holder has no pending request");
  return req.sequenceNumber;
}

// --- account map for the IDL-driven builder ----------------------------------

/**
 * Every account name the fixture can fill, for [`buildIx`](idl.ts).
 *
 * Instructions take a subset; passing the whole map and letting the builder
 * pick keeps each test to the one or two names it actually cares about.
 */
export function accountsOf(f: Fixture): Record<string, PublicKey> {
  return {
    config: f.config,
    vault: f.pdas.vault,
    collateral_mint: f.collateralMint,
    share_mint: f.shareMint,
    vault_collateral: f.pdas.vaultCollateral,
    vault_pending_shares: f.pdas.vaultPendingShares,
    withdrawal_queue: f.pdas.withdrawalQueue,
    collateral_token_program: f.collateralTokenProgram,
    share_token_program: f.shareTokenProgram,
    depositor: f.holder.publicKey,
    depositor_account: f.holderAccount,
    depositor_collateral: f.holderCollateral,
    depositor_shares: f.holderShares,
    depositor_deposit_user: depositUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey),
    owner: f.holder.publicKey,
    owner_shares: f.holderShares,
    owner_deposit_user: depositUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey),
    owner_withdrawal_user: withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey),
    receiver_withdrawal_user: withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey),
    receiver_collateral: f.holderCollateral,
    account: f.holderAccount,
    operator: f.operator.publicKey,
    protocol_admin: f.wallet.publicKey,
    admin: f.wallet.publicKey,
    signer: f.wallet.publicKey,
  };
}

/** `accountsOf` with named overrides, usually to swap the signer. */
export const withAccounts = (f: Fixture, overrides: Record<string, PublicKey>): Record<string, PublicKey> => ({
  ...accountsOf(f),
  ...overrides,
});

export { PROGRAM_ID as programId };

// --- reading a view instruction's return value -------------------------------

/**
 * Runs a read-only instruction and decodes its `u64` return value.
 *
 * The quote instructions return through `set_return_data` rather than writing
 * anything, so they are simulated: landing them on chain would cost a fee to
 * learn a number the simulation already has.
 */
/** Compute units a transaction burns, measured rather than guessed. */
export async function simulateUnits(ixs: TransactionInstruction[], payer: Keypair): Promise<number> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err !== null) {
    throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)} ${JSON.stringify(sim.value.logs)}`);
  }
  return sim.value.unitsConsumed ?? 0;
}

export async function simulateU64(ix: TransactionInstruction, payer: Keypair): Promise<bigint> {
  const tx = new Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err !== null) {
    throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)} ${JSON.stringify(sim.value.logs)}`);
  }
  const returned = sim.value.returnData;
  if (returned === null || returned === undefined) throw new Error("the instruction returned no data");
  return Buffer.from(returned.data[0], "base64").readBigUInt64LE(0);
}
