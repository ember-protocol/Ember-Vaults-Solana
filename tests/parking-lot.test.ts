/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The async-deposit parking lot: park collateral, settle it into shares, or
 * take it back.
 *
 * The lot holds real custody between those two moments, so every assertion
 * here is about where the collateral actually sits - the escrow, the
 * depositor, or the vault - rather than about what the queue says.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  E, PROGRAM_ID, accountsOf, connection, eventsOf, mustFail, mustSucceed,
  setupPermissionedVault, tokenBalance, withAccounts, type Fixture,
} from "./harness";
import { args, bool, buildIx, pubkey, u128, u64 } from "./idl";
import { Cursor } from "../scripts/vault";
import { decodeVaultAccount } from "../scripts/vault";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

// --- PDAs the shipped scripts do not expose yet ------------------------------

const seed = (s: string) => Buffer.from(s);
const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];

const parkingLotPda = (vault: PublicKey) => pda(seed("parking_lot"), vault.toBuffer());
const parkingLotEscrowPda = (lot: PublicKey) => pda(seed("parking_lot_escrow"), lot.toBuffer());
const parkingLotUserPda = (lot: PublicKey, account: PublicKey) =>
  pda(seed("parking_lot_user"), lot.toBuffer(), account.toBuffer());
const depositRequestPda = (lot: PublicKey, depositor: PublicKey, nonce: bigint) => {
  const n = Buffer.alloc(8);
  n.writeBigUInt64LE(nonce);
  return pda(seed("deposit_request"), lot.toBuffer(), depositor.toBuffer(), n);
};

/** Port of `state::DepositParkingLot`, in declaration order. */
function decodeParkingLot(data: Buffer) {
  const c = new Cursor(data.subarray(8));
  c.u8(); // bump
  return {
    vault: c.pubkey(),
    operator: c.pubkey(),
    depositsPaused: c.bool(),
    cancellationsPaused: c.bool(),
    sequenceNumber: c.u128(),
    queueStartIndex: c.u128(),
    totalPendingAssets: c.u64(),
    totalClaimableAssets: c.u64(),
    depositAllowListCount: c.u64(),
  };
}

async function lotState(lot: PublicKey) {
  const info = await connection.getAccountInfo(lot);
  assert.notEqual(info, null, "the parking lot must exist");
  return decodeParkingLot(info!.data);
}

async function nextParkNonce(f: Fixture): Promise<bigint> {
  const info = await connection.getAccountInfo(f.holderAccount);
  return info === null ? 0n : decodeVaultAccount(info.data).nextParkNonce;
}

describe("deposit parking lot", { timeout: 600_000 }, () => {
  let f: Fixture;
  let lot: PublicKey;
  let escrow: PublicKey;
  let lotOperator: Keypair;

  before(async () => {
    f = await setupPermissionedVault();
    lotOperator = f.operator;
    lot = parkingLotPda(f.pdas.vault);
    escrow = parkingLotEscrowPda(lot);
  });

  /**
   * `parking_lot_process_deposits` takes one group of five per queued slot,
   * in the order `parking_lot.rs` documents: the request, the depositor's
   * wallet, the account their refund would go to, the receiver's share
   * account, and the depositor's `VaultAccount`. Cancelled slots still cost a
   * group, so a cancellation landing mid-build cannot shift what follows.
   */
  const lotProcess = (requests: PublicKey[]) =>
    buildIx("parking_lot_process_deposits", {
      programId: PROGRAM_ID,
      accounts: lotAccounts(),
      args: u64(BigInt(requests.length)),
      remaining: requests.flatMap((request) => [
        { pubkey: request, isSigner: false, isWritable: true },
        { pubkey: f.holder.publicKey, isSigner: false, isWritable: true },
        { pubkey: f.holderCollateral, isSigner: false, isWritable: true },
        { pubkey: f.holderShares, isSigner: false, isWritable: true },
        { pubkey: f.holderAccount, isSigner: false, isWritable: true },
      ]),
    });

  const lotAccounts = (overrides: Record<string, PublicKey> = {}) =>
    withAccounts(f, {
      parking_lot: lot,
      escrow,
      payer: f.wallet.publicKey,
      rent_recipient: f.wallet.publicKey,
      surplus_destination: f.pdas.vaultCollateral,
      depositor_parking_lot_user: parkingLotUserPda(lot, f.holder.publicKey),
      receiver_shares: f.holderShares,
      ...overrides,
    });

  it("only the protocol admin may create one, and the vault must then bind to it", async () => {
    await mustFail(
      E.unauthorized,
      [ix("create_parking_lot", lotAccounts({ protocol_admin: f.outsider.publicKey, payer: f.outsider.publicKey }), pubkey(lotOperator.publicKey))],
      [f.outsider],
    );
    await mustSucceed([ix("create_parking_lot", lotAccounts(), pubkey(lotOperator.publicKey))], [f.wallet]);
    assert.equal((await lotState(lot)).vault.toBase58(), f.pdas.vault.toBase58());

    // Parking before the vault points back would escrow collateral that could
    // never settle, so the lot refuses custody until it is bound.
    const nonce = await nextParkNonce(f);
    await mustFail(
      E.parkingLotNotRegistered,
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: depositRequestPda(lot, f.holder.publicKey, nonce) }),
        args(u64(1_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );

    await mustFail(
      E.invalidPermission,
      [ix("set_parking_lot", withAccounts(f, { signer: f.operator.publicKey }), pubkey(lot))],
      [f.operator],
    );
    await mustSucceed([ix("set_parking_lot", accountsOf(f), pubkey(lot))], [f.wallet]);
  });

  it("parking moves collateral into escrow and nowhere else", async () => {
    const nonce = await nextParkNonce(f);
    const request = depositRequestPda(lot, f.holder.publicKey, nonce);
    const depositorBefore = await tokenBalance(f.holderCollateral);
    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);

    await mustSucceed(
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(20_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );

    assert.equal(await tokenBalance(f.holderCollateral), depositorBefore - 20_000_000n);
    assert.equal(await tokenBalance(escrow), 20_000_000n, "the lot holds it, not the vault");
    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore, "the vault must not see it yet");
    assert.equal((await lotState(lot)).totalPendingAssets, 20_000_000n);
  });

  it("settling forwards the collateral to the vault and mints the receiver their shares", async () => {
    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    const sharesBefore = await tokenBalance(f.holderShares);

    const request = depositRequestPda(lot, f.holder.publicKey, (await nextParkNonce(f)) - 1n);
    await mustFail(
      E.parkingLotInvalidPermission,
      [buildIx("parking_lot_process_deposits", {
        programId: PROGRAM_ID,
        accounts: lotAccounts({ operator: f.outsider.publicKey }),
        args: u64(1n),
        remaining: [],
      })],
      [f.outsider],
    );
    await mustSucceed([lotProcess([request])], [lotOperator]);

    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore + 20_000_000n, "the vault takes custody");
    assert.equal(await tokenBalance(escrow), 0n, "and the escrow empties");
    assert.equal((await tokenBalance(f.holderShares)) > sharesBefore, true, "the receiver is paid in shares");
    assert.equal((await lotState(lot)).totalPendingAssets, 0n);
  });

  /**
   * The forward loop does NOT re-read the vault's custody account per request:
   * it sees it only as an `AccountInfo`, so `process_queue_up_to` reads it once
   * and carries a running figure. Nothing else pins that figure to the real
   * account, so this settles TWO deposits in one batch and checks the two
   * `VaultDepositEvent`s chain end to end.
   */
  it("carries the vault's custody figure across a multi-deposit batch", async () => {
    const first = depositRequestPda(lot, f.holder.publicKey, await nextParkNonce(f));
    await mustSucceed(
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: first }), args(u64(5_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );
    const second = depositRequestPda(lot, f.holder.publicKey, await nextParkNonce(f));
    await mustSucceed(
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: second }), args(u64(3_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );

    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    const signature = await mustSucceed([lotProcess([first, second])], [lotOperator]);
    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore + 8_000_000n);

    // VaultDepositEvent: vault_id, owner, total_amount, shares_minted, then
    // previous_balance and current_balance.
    const bodies = await eventsOf(signature, "VaultDepositEvent");
    assert.equal(bodies.length, 2, `expected two VaultDepositEvents, got ${bodies.length}`);
    const pair = (b: Buffer) => ({ previous: b.readBigUInt64LE(80), current: b.readBigUInt64LE(88) });
    const a = pair(bodies[0]!);
    const b = pair(bodies[1]!);

    assert.equal(a.previous, custodyBefore, "the first forward starts from what custody held");
    assert.equal(a.current, custodyBefore + 5_000_000n);
    assert.equal(b.previous, a.current, "the second forward must continue from the first, not re-read a stale account");
    assert.equal(b.current, custodyBefore + 8_000_000n);
    assert.equal(b.current, await tokenBalance(f.pdas.vaultCollateral), "and end on the real figure");
  });

  it("a depositor can cancel and take their collateral straight back", async () => {
    const nonce = await nextParkNonce(f);
    const request = depositRequestPda(lot, f.holder.publicKey, nonce);
    await mustSucceed(
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(5_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );
    const afterPark = await tokenBalance(f.holderCollateral);

    // Someone else's request is not theirs to cancel.
    await mustFail(
      E.parkingLotInvalidRequest,
      [ix("parking_lot_cancel_deposit", lotAccounts({ deposit_request: request, depositor: f.outsider.publicKey, depositor_collateral: f.holderCollateral }), u128(0n))],
      [f.outsider],
    );

    const seq = (await lotState(lot)).sequenceNumber;
    await mustSucceed(
      [ix("parking_lot_cancel_deposit", lotAccounts({ deposit_request: request }), u128(seq))],
      [f.holder],
    );
    assert.equal(await tokenBalance(f.holderCollateral), afterPark + 5_000_000n, "refunded immediately");
    assert.equal(await tokenBalance(escrow), 0n);

    // The slot still has to be walked past, and forwards nothing.
    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    await mustSucceed([lotProcess([request])], [lotOperator]);
    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore, "a cancelled slot forwards nothing");
  });

  it("pausing parks and pausing cancellations are separate levers", async () => {
    await mustFail(
      E.unauthorized,
      [ix("parking_lot_set_deposits_paused", lotAccounts({ signer: f.wallet.publicKey }), bool(true))],
      [f.wallet],
    );
    await mustSucceed([ix("parking_lot_set_deposits_paused", lotAccounts({ signer: f.guardian.publicKey }), bool(true))], [f.guardian]);

    const nonce = await nextParkNonce(f);
    const request = depositRequestPda(lot, f.holder.publicKey, nonce);
    await mustFail(
      E.parkingLotOperationPaused,
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(1_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );
    await mustSucceed([ix("parking_lot_set_deposits_paused", lotAccounts({ signer: f.guardian.publicKey }), bool(false))], [f.guardian]);

    // Park one, then close the cancellation door behind it: the collateral is
    // still committed, it just cannot be withdrawn early.
    await mustSucceed(
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(1_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );
    await mustSucceed([ix("parking_lot_set_cancellations_paused", lotAccounts({ signer: f.guardian.publicKey }), bool(true))], [f.guardian]);
    const seq = (await lotState(lot)).sequenceNumber;
    await mustFail(
      E.parkingLotOperationPaused,
      [ix("parking_lot_cancel_deposit", lotAccounts({ deposit_request: request }), u128(seq))],
      [f.holder],
    );
    // Processing stays live through both pauses.
    await mustSucceed([lotProcess([request])], [lotOperator]);
    await mustSucceed([ix("parking_lot_set_cancellations_paused", lotAccounts({ signer: f.guardian.publicKey }), bool(false))], [f.guardian]);
  });

  it("the allow list closes the lot to everyone once it has a member", async () => {
    const outsiderEntry = parkingLotUserPda(lot, f.outsider.publicKey);
    await mustSucceed(
      [ix("parking_lot_set_deposit_allow_list", lotAccounts({ entry: outsiderEntry, signer: lotOperator.publicKey }),
        args(pubkey(f.outsider.publicKey), bool(true)))],
      [lotOperator],
    );
    try {
      const nonce = await nextParkNonce(f);
      await mustFail(
        E.parkingLotDepositNotAllowed,
        [ix("parking_lot_deposit", lotAccounts({ deposit_request: depositRequestPda(lot, f.holder.publicKey, nonce) }),
          args(u64(1_000_000n), pubkey(f.holder.publicKey)))],
        [f.holder],
      );
    } finally {
      await mustSucceed(
        [ix("parking_lot_set_deposit_allow_list", lotAccounts({ entry: outsiderEntry, signer: lotOperator.publicKey }),
          args(pubkey(f.outsider.publicKey), bool(false)))],
        [lotOperator],
      );
    }
  });

  it("refuses a receiver with no way to redeem the shares", async () => {
    const nonce = await nextParkNonce(f);
    const request = depositRequestPda(lot, f.holder.publicKey, nonce);
    for (const receiver of [f.pdas.vault, lot, f.wallet.publicKey, f.operator.publicKey]) {
      await mustFail(
        E.parkingLotInvalidReceiver,
        [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(1_000_000n), pubkey(receiver)))],
        [f.holder],
      );
    }
    await mustFail(
      E.parkingLotInvalidAccount,
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(1_000_000n), pubkey(PublicKey.default)))],
      [f.holder],
    );
    await mustFail(
      E.parkingLotZeroAmount,
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(0n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );
  });

  it("the vault admin rotates the lot operator", async () => {
    await mustFail(
      E.parkingLotInvalidPermission,
      [ix("parking_lot_set_operator", lotAccounts({ signer: f.outsider.publicKey }), pubkey(f.outsider.publicKey))],
      [f.outsider],
    );
    await mustSucceed([ix("parking_lot_set_operator", lotAccounts({ signer: f.wallet.publicKey }), pubkey(f.outsider.publicKey))], [f.wallet]);
    assert.equal((await lotState(lot)).operator.toBase58(), f.outsider.publicKey.toBase58());
    await mustSucceed([ix("parking_lot_set_operator", lotAccounts({ signer: f.wallet.publicKey }), pubkey(lotOperator.publicKey))], [f.wallet]);
  });

  it("closes only once it is unbound AND finished", async () => {
    // Still bound: a forward could land between the check and the close.
    await mustFail(E.parkingLotNotEmpty, [ix("close_parking_lot", lotAccounts(), Buffer.alloc(0))], [f.wallet]);
    await mustSucceed([ix("set_parking_lot", accountsOf(f), pubkey(PublicKey.default))], [f.wallet]);

    // Unbound but not finished: one slot is still queued. `is_finished` wants
    // the head level with the tail and nothing pending or claimable.
    const nonce = await nextParkNonce(f);
    const request = depositRequestPda(lot, f.holder.publicKey, nonce);
    await mustSucceed([ix("set_parking_lot", accountsOf(f), pubkey(lot))], [f.wallet]);
    await mustSucceed(
      [ix("parking_lot_deposit", lotAccounts({ deposit_request: request }), args(u64(1_000_000n), pubkey(f.holder.publicKey)))],
      [f.holder],
    );
    await mustSucceed([ix("set_parking_lot", accountsOf(f), pubkey(PublicKey.default))], [f.wallet]);
    await mustFail(E.parkingLotNotEmpty, [ix("close_parking_lot", lotAccounts(), Buffer.alloc(0))], [f.wallet]);

    // An unbound lot refunds rather than forwarding, so the depositor is made
    // whole and the queue still drains.
    const refundBefore = await tokenBalance(f.holderCollateral);
    await mustSucceed([lotProcess([request])], [lotOperator]);
    assert.equal(await tokenBalance(f.holderCollateral), refundBefore + 1_000_000n, "an unbound lot refunds");

    const finished = await lotState(lot);
    assert.equal(finished.queueStartIndex, finished.sequenceNumber, "queue drained");
    assert.equal(finished.totalPendingAssets, 0n);
    assert.equal(finished.totalClaimableAssets, 0n);

    await mustSucceed([ix("close_parking_lot", lotAccounts(), Buffer.alloc(0))], [f.wallet]);
    assert.equal(await connection.getAccountInfo(lot), null, "the lot account is gone");
  });
});
