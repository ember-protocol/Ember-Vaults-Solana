/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * What a holder can do to their OWN share account, and what settlement owes
 * the queue behind them when they do it.
 *
 * A skipped request returns its shares to the owner's share account, and
 * Token-2022 lets that account's owner refuse incoming transfers. The queue
 * is FIFO, so a refusal that aborts is not one holder's problem: it is
 * everyone's, for as long as the request sits at the head.
 *
 * Both halves are tested, because the fallback is only correct if it stays a
 * fallback. Balances and supply come out identical either way, so nothing but
 * the token instructions the batch emits can tell which path ran.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  PROGRAM_ID, accountsOf, cancelIx, closeToTransfersIxs, connection, mustSucceed,
  nextRequest, openToTransfersIx, pendingSequence, processIx, redeemIx,
  setupPermissionedVault, shareSupply, tokenBalance, type Fixture,
} from "./harness";
import { args, buildIx, u64 } from "./idl";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

const PREFIX = "Program log: Instruction: ";

/**
 * The instructions a batch's logs name, the program's own included.
 *
 * Balances cannot distinguish a transfer from a burn-and-mint of the same
 * amount - that is the whole point of the fallback - so the logs are the only
 * evidence of which one ran.
 */
async function instructionsOf(
  ixs: TransactionInstruction[], payer: Keypair,
): Promise<string[]> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  const sim = await connection.simulateTransaction(tx);
  assert.equal(sim.value.err, null, `simulation failed: ${JSON.stringify(sim.value.logs?.slice(-6))}`);
  return (sim.value.logs ?? []).filter((l) => l.startsWith(PREFIX)).map((l) => l.slice(PREFIX.length));
}

/** Queues `shares`, cancels it, and hands back the request still at the head. */
async function queueAndCancel(f: Fixture, shares: bigint): Promise<PublicKey> {
  const request = await nextRequest(f);
  await mustSucceed([redeemIx(f, shares, request)], [f.holder]);
  await mustSucceed([cancelIx(f, await pendingSequence(f))], [f.holder]);
  return request;
}

describe("a share account that takes transfers", { timeout: 300_000 }, () => {
  let f: Fixture;

  before(async () => {
    f = await setupPermissionedVault();
    await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(50_000_000n), u64(0n)))], [f.holder]);
  });

  it("gets its shares back by plain transfer, not by burn and mint", async () => {
    // The guard on the fallback staying a fallback. Nothing else in the suite
    // would notice `can_receive_transfer` starting to answer false for
    // ordinary accounts: every balance and the supply would still come out
    // right, while each skip quietly paid for an extra CPI out of a heap
    // budget this instruction measures at its limit.
    const request = await queueAndCancel(f, 10_000_000n);
    const emitted = await instructionsOf([processIx(f, 1n, request)], f.operator);

    assert.equal(emitted.includes("TransferChecked"), true, `a deliverable skip must transfer: ${emitted}`);
    assert.equal(emitted.includes("MintTo"), false, `and must not mint: ${emitted}`);
    assert.equal(emitted.includes("Burn"), false, `and must not burn: ${emitted}`);

    const before = await tokenBalance(f.holderShares);
    await mustSucceed([processIx(f, 1n, request)], [f.operator]);
    assert.equal(await tokenBalance(f.holderShares), before + 10_000_000n, "the shares come back");
  });
});

describe("a share account that refuses transfers", { timeout: 300_000 }, () => {
  let f: Fixture;

  before(async () => {
    f = await setupPermissionedVault();
    await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(50_000_000n), u64(0n)))], [f.holder]);
    // Settlement reads the extensions off the account it is handed, so the
    // holder closes it to transfers ONCE here and every test below runs
    // against it in that state.
    await mustSucceed(closeToTransfersIxs(f.holderShares, f.holder.publicKey, f.shareTokenProgram), [f.holder]);
  });

  it("still returns a cancelled request's shares, and the batch survives", async () => {
    const before = await tokenBalance(f.holderShares);
    const request = await queueAndCancel(f, 10_000_000n);
    assert.equal(await tokenBalance(f.holderShares), before - 10_000_000n, "redeem escrows the shares");

    // The whole finding in one call: this aborts inside the share-return CPI
    // unless the fallback is there, leaving the request at the queue head.
    await mustSucceed([processIx(f, 1n, request)], [f.operator]);

    assert.equal(await tokenBalance(f.holderShares), before, "the shares must come back");
    assert.equal(
      await connection.getAccountInfo(request), null,
      "the request account must be closed, not left at the head",
    );
  });

  it("gets them back by burn and mint, leaving the supply where it was", async () => {
    const request = await queueAndCancel(f, 7_000_000n);
    const emitted = await instructionsOf([processIx(f, 1n, request)], f.operator);
    assert.equal(emitted.includes("MintTo"), true, `an undeliverable skip must mint: ${emitted}`);
    assert.equal(emitted.includes("Burn"), true, `and must burn first: ${emitted}`);
    assert.equal(emitted.includes("TransferChecked"), false, `and must not transfer: ${emitted}`);

    const supplyBefore = await shareSupply(f);
    await mustSucceed([processIx(f, 1n, request)], [f.operator]);
    assert.equal(await shareSupply(f), supplyBefore, "burn-then-mint must net to zero");
  });

  it("does not block a request that pays out", async () => {
    // The payout leg never touches the owner's share account, so closing it
    // to transfers must not reach a request that is NOT skipped.
    const request = await nextRequest(f);
    const collateralBefore = await tokenBalance(f.holderCollateral);
    await mustSucceed([redeemIx(f, 5_000_000n, request)], [f.holder]);
    await mustSucceed([processIx(f, 1n, request)], [f.operator]);
    assert.equal(
      (await tokenBalance(f.holderCollateral)) > collateralBefore, true,
      "a normal withdrawal must still pay out",
    );
  });

  it("goes back to a plain transfer once the holder reopens the account", async () => {
    await mustSucceed([openToTransfersIx(f.holderShares, f.holder.publicKey, f.shareTokenProgram)], [f.holder]);
    try {
      const request = await queueAndCancel(f, 3_000_000n);
      const emitted = await instructionsOf([processIx(f, 1n, request)], f.operator);
      assert.equal(emitted.includes("TransferChecked"), true, `reopened must transfer again: ${emitted}`);
      assert.equal(emitted.includes("MintTo"), false, `and must not mint: ${emitted}`);
      await mustSucceed([processIx(f, 1n, request)], [f.operator]);
    } finally {
      await mustSucceed(closeToTransfersIxs(f.holderShares, f.holder.publicKey, f.shareTokenProgram), [f.holder]);
    }
  });
});
