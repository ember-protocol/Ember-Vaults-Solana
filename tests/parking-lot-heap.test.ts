/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The parked-deposit settlement worst case: a full `MAX_DEPOSITS_PER_BATCH`
 * batch from DISTINCT depositors, every one forwarded, against a vault whose
 * every bounded list is at its cap (name 64, blacklist 64, sub-accounts 16,
 * fee-exempt 64) and with a platform fee accruing. Distinct depositors need
 * an address lookup table: five accounts a slot does not fit a legacy
 * transaction.
 *
 * This is what sets the cap. At ten slots the batch exhausted the program's
 * 32 KB heap and aborted with `memory allocation failed, out of memory`,
 * leaving the queue head where it was. Measured with a temporary allocator
 * probe: 14,584 bytes gone before the first slot (4,664 of them the maxed
 * lists), 1,758 per forwarded slot, 546 for the closing summary - 33,188
 * against 32,768. See `MAX_DEPOSITS_PER_BATCH` for the full table.
 *
 * It guards the cap rather than restating it: the batch size follows
 * `MAX_DEPOSITS_PER_BATCH`, so raising the constant past what the heap
 * affords turns this test red again.
 *
 * The knobs below exist so one dimension can be varied at a time; their
 * defaults are the worst case.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import {
  AddressLookupTableProgram, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import {
  PROGRAM_ID, accountsOf, ataFor, connection, createAta, mustSucceed, setupPermissionedVault,
  withAccounts, type Fixture,
} from "./harness";
import { args, buildIx, bool, pubkey, str, u64 } from "./idl";
import {
  MAX_DEPOSITS_PER_BATCH, depositRequestPda, mintToChecked, parkingLotPdas,
  parkingLotUserPda, vaultAccountPda,
} from "../scripts/common";
import { Cursor } from "../scripts/vault";

const DEPOSITORS = Number(process.env.HEAP_DEPOSITORS ?? MAX_DEPOSITS_PER_BATCH);
const BLACKLIST = Number(process.env.HEAP_BLACKLIST ?? 64);
const SUB_ACCOUNTS = Number(process.env.HEAP_SUB_ACCOUNTS ?? 16);
const FEE_EXEMPT = Number(process.env.HEAP_FEE_EXEMPT ?? 64);
const NAME_LEN = Number(process.env.HEAP_NAME_LEN ?? 64);
const FEE_PERCENTAGE = BigInt(process.env.HEAP_FEE ?? "10000000");
/** One depositor filling every slot, instead of a distinct one per slot. */
const SAME_DEPOSITOR = process.env.HEAP_SAME_DEPOSITOR === "1";
/** "ok" (the batch must settle), "oom", or "none" to only report. */
const EXPECT = process.env.HEAP_EXPECT ?? "ok";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

/** `DepositParkingLot`, enough of it to read the queue head. */
function decodeLot(data: Buffer) {
  const c = new Cursor(data.subarray(8));
  c.u8();
  return {
    vault: c.pubkey(), operator: c.pubkey(),
    depositsPaused: c.bool(), cancellationsPaused: c.bool(),
    sequenceNumber: c.u128(), queueStartIndex: c.u128(),
    totalPendingAssets: c.u64(), totalClaimableAssets: c.u64(),
  };
}

/** Sends in chunks so a list fill does not blow the transaction size. */
async function sendChunked(all: TransactionInstruction[], signers: Keypair[], per = 6): Promise<void> {
  for (let i = 0; i < all.length; i += per) {
    await mustSucceed(all.slice(i, i + per), signers);
  }
}

interface Depositor {
  key: Keypair;
  collateral: PublicKey;
  shares: PublicKey;
  account: PublicKey;
  request: PublicKey;
}

describe("parked-deposit settlement heap", { timeout: 1_800_000 }, () => {
  let f: Fixture;
  let lot: PublicKey;
  let escrow: PublicKey;
  let depositors: Depositor[] = [];
  let lookupTable: PublicKey;

  const lotAccounts = (overrides: Record<string, PublicKey> = {}) =>
    withAccounts(f, {
      parking_lot: lot,
      escrow,
      payer: f.wallet.publicKey,
      rent_recipient: f.wallet.publicKey,
      surplus_destination: f.pdas.vaultCollateral,
      depositor_parking_lot_user: parkingLotUserPda(PROGRAM_ID, lot, f.holder.publicKey),
      receiver_shares: f.holderShares,
      ...overrides,
    });

  before(async () => {
    f = await setupPermissionedVault();
    const pdas = parkingLotPdas(PROGRAM_ID, f.pdas.vault);
    lot = pdas.parkingLot;
    escrow = pdas.escrow;

    await mustSucceed([ix("create_parking_lot", lotAccounts(), pubkey(f.operator.publicKey))], [f.wallet]);
    await mustSucceed([ix("set_parking_lot", accountsOf(f), pubkey(lot))], [f.wallet]);

    // --- the vault at its caps ---
    if (NAME_LEN > 0) {
      await mustSucceed([ix("update_vault_name", accountsOf(f), str("N".repeat(NAME_LEN)))], [f.wallet]);
    }
    if (FEE_PERCENTAGE > 0n) {
      await mustSucceed([ix("update_vault_fee_percentage", accountsOf(f), u64(FEE_PERCENTAGE))], [f.wallet]);
    }
    // Distinct filler keys throughout: a blacklisted account cannot also be a
    // sub-account, and either one would make a depositor SKIP instead of
    // forward, which is the cheap path rather than the worst case.
    const filler = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey);

    await sendChunked(
      filler(BLACKLIST).map((a) =>
        ix("guardian_set_blacklisted_account", withAccounts(f, { signer: f.guardian.publicKey }),
          args(pubkey(a), bool(true)))),
      [f.guardian],
    );
    await sendChunked(
      filler(SUB_ACCOUNTS).map((a) =>
        ix("set_sub_account", withAccounts(f, { signer: f.wallet.publicKey }), args(pubkey(a), bool(true)))),
      [f.wallet],
    );
    await sendChunked(
      filler(FEE_EXEMPT).map((a) =>
        ix("set_fee_exemption_list", withAccounts(f, { signer: f.operator.publicKey }),
          args(pubkey(a), bool(true)))),
      [f.operator],
    );

    const vault = await connection.getAccountInfo(f.pdas.vault);
    console.log(`[heap] vault account is ${vault!.data.length} bytes on chain`);

    // --- the depositors, each with their own ATAs ---
    const wallets = SAME_DEPOSITOR ? [Keypair.generate()] : Array.from({ length: DEPOSITORS }, () => Keypair.generate());
    for (const key of wallets) {
      await mustSucceed([
        SystemProgram.transfer({
          fromPubkey: f.wallet.publicKey, toPubkey: key.publicKey, lamports: 120_000_000,
        }),
        createAta(f.wallet.publicKey, key.publicKey, f.collateralMint, f.collateralTokenProgram),
        createAta(f.wallet.publicKey, key.publicKey, f.shareMint, f.shareTokenProgram),
        mintToChecked(f.collateralMint,
          ataFor(key.publicKey, f.collateralMint, f.collateralTokenProgram),
          f.wallet.publicKey, 100_000_000n, f.decimals, f.collateralTokenProgram),
      ], [f.wallet]);
    }
    depositors = Array.from({ length: DEPOSITORS }, (_, i) => {
      const key = SAME_DEPOSITOR ? wallets[0]! : wallets[i]!;
      return {
        key,
        collateral: ataFor(key.publicKey, f.collateralMint, f.collateralTokenProgram),
        shares: ataFor(key.publicKey, f.shareMint, f.shareTokenProgram),
        account: vaultAccountPda(PROGRAM_ID, f.pdas.vault, key.publicKey),
        request: depositRequestPda(PROGRAM_ID, lot, key.publicKey, SAME_DEPOSITOR ? BigInt(i) : 0n),
      };
    });

    // --- a lookup table for the batch ---
    const slot = await connection.getSlot("finalized");
    const [createIx, table] = AddressLookupTableProgram.createLookupTable({
      authority: f.wallet.publicKey, payer: f.wallet.publicKey, recentSlot: slot,
    });
    lookupTable = table;
    await mustSucceed([createIx], [f.wallet]);
    const addresses = [
      f.config, f.pdas.vault, lot, escrow, f.collateralMint, f.shareMint, f.pdas.vaultCollateral,
      f.collateralTokenProgram, f.shareTokenProgram,
      PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], PROGRAM_ID)[0],
      ...depositors.flatMap((d) => [d.request, d.key.publicKey, d.collateral, d.shares, d.account]),
    ];
    const unique = [...new Map(addresses.map((a) => [a.toBase58(), a])).values()];
    for (let i = 0; i < unique.length; i += 20) {
      await mustSucceed([AddressLookupTableProgram.extendLookupTable({
        payer: f.wallet.publicKey, authority: f.wallet.publicKey, lookupTable: table,
        addresses: unique.slice(i, i + 20),
      })], [f.wallet]);
    }
    // A table is usable only from the slot after the one that extended it.
    const extendedAt = await connection.getSlot("confirmed");
    for (;;) {
      if ((await connection.getSlot("confirmed")) > extendedAt + 1) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    console.log(`[heap] lookup table ${table.toBase58()} with ${unique.length} addresses`);
  });

  it("settles a full batch of distinct depositors against a maxed-out vault", async () => {
    for (const d of depositors) {
      await mustSucceed([ix("parking_lot_deposit", lotAccounts({
        deposit_request: d.request,
        depositor: d.key.publicKey,
        depositor_account: d.account,
        depositor_collateral: d.collateral,
        depositor_parking_lot_user: parkingLotUserPda(PROGRAM_ID, lot, d.key.publicKey),
        receiver_shares: d.shares,
      }), args(u64(1_000_000n), pubkey(d.key.publicKey)))], [d.key]);
    }

    const before = decodeLot((await connection.getAccountInfo(lot))!.data);
    assert.equal(before.sequenceNumber - before.queueStartIndex, BigInt(DEPOSITORS));

    const settle = buildIx("parking_lot_process_deposits", {
      programId: PROGRAM_ID,
      accounts: lotAccounts(),
      args: u64(BigInt(DEPOSITORS)),
      remaining: depositors.flatMap((d) => [
        { pubkey: d.request, isSigner: false, isWritable: true },
        { pubkey: d.key.publicKey, isSigner: false, isWritable: true },
        { pubkey: d.collateral, isSigner: false, isWritable: true },
        { pubkey: d.shares, isSigner: false, isWritable: true },
        { pubkey: d.account, isSigner: false, isWritable: true },
      ]),
    });

    const table = (await connection.getAddressLookupTable(lookupTable)).value;
    assert.notEqual(table, null, "the lookup table must have landed");

    const build = (units: number) => {
      const message = new TransactionMessage({
        payerKey: f.operator.publicKey,
        recentBlockhash: "11111111111111111111111111111111",
        instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), settle],
      }).compileToV0Message([table!]);
      return new VersionedTransaction(message);
    };

    // 1.4M so a compute failure cannot mask a heap failure.
    const roomy = build(1_400_000);
    roomy.message.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    roomy.sign([f.operator]);
    console.log(`[heap] serialized transaction: ${roomy.serialize().length} bytes`);

    const sim = await connection.simulateTransaction(roomy, { replaceRecentBlockhash: true, sigVerify: false });
    const logs = sim.value.logs ?? [];
    for (const line of logs) {
      if (/Memory allocation failed|out of memory|exceeded CUs|consumed \d+ of|failed/.test(line)) {
        console.log(`[heap] LOG ${line}`);
      }
    }
    console.log(`[heap] RESULT depositors=${DEPOSITORS} blacklist=${BLACKLIST} sub=${SUB_ACCOUNTS} ` +
      `feeExempt=${FEE_EXEMPT} name=${NAME_LEN} fee=${FEE_PERCENTAGE} sameDepositor=${SAME_DEPOSITOR}`);
    console.log(`[heap] RESULT simulation err: ${JSON.stringify(sim.value.err)}`);
    console.log(`[heap] RESULT CU ${sim.value.unitsConsumed} (script asks 400,000; default 200,000)`);

    const oom = logs.some((l) => l.includes("memory allocation failed, out of memory"));
    console.log(`[heap] RESULT oom=${oom}`);

    // And land it for real, at the figure the settlement script asks for.
    const real = build(400_000);
    real.message.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    real.sign([f.operator]);
    try {
      const landed = await connection.sendTransaction(real, { skipPreflight: true });
      const confirmation = await connection.confirmTransaction(landed, "confirmed");
      console.log(`[heap] RESULT at 400,000 CU: ${JSON.stringify(confirmation.value.err)} ${landed}`);
    } catch (e) {
      console.log(`[heap] RESULT at 400,000 CU FAILED: ${String((e as Error).message)}`);
    }

    const after = decodeLot((await connection.getAccountInfo(lot))!.data);
    console.log(`[heap] RESULT queue head ${before.queueStartIndex} -> ${after.queueStartIndex}`);

    if (EXPECT === "oom") {
      assert.equal(oom, true, "expected the batch to exhaust the heap");
    } else if (EXPECT === "ok") {
      assert.equal(sim.value.err, null, `expected the batch to settle: ${JSON.stringify(logs)}`);
    }
  });
});
