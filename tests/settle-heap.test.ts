/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * `MAX_REQUESTS_PER_BATCH` against the heap, with every list that settlement
 * reads at its limit.
 *
 * The constant was measured on an empty vault. A vault in use is not empty:
 * `Vault` carries a blacklist and a fee-exemption list of up to
 * `MAX_BLACKLISTED` and `MAX_FEE_EXEMPT` pubkeys, every one of them
 * deserialized onto the 32 KB heap before the batch loop starts, and each
 * owner's `VaultAccount` carries up to `MAX_PENDING_REQUESTS_PER_ACCOUNT`
 * requests and as many cancellations, deserialized again for every request in
 * the batch. Solana's allocator never frees inside an instruction, so all of
 * it accumulates.
 *
 * If a full batch only fits on an empty vault then the limit is not the
 * limit, and the operator discovers that as an out-of-memory panic on a vault
 * that has been running long enough to collect a blacklist.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import {
  E, PROGRAM_ID, accountsOf, cancelIx, closeToTransfersIxs, connection, freezeIx,
  mustFail, mustSucceed, nextRequest, openToTransfersIx, processManyIx, redeemIx,
  setupPermissionedVault, simulateUnits, tokenBalance, vaultOpIx, type Fixture,
} from "./harness";
import { args, bool, buildIx, idlConstant, pubkey, str, u64 } from "./idl";
import {
  MAX_DEPOSITS_PER_BATCH, MAX_REQUESTS_PER_BATCH, SETTLEMENT_COMPUTE_UNITS,
} from "../scripts/common";
import { decodeVaultAccount } from "../scripts/vault";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

/** `MAX_BLACKLISTED`, `MAX_FEE_EXEMPT`, `MAX_SUB_ACCOUNTS`, `MAX_NAME_LEN`. */
const MAX_BLACKLISTED = 64;
const MAX_FEE_EXEMPT = 64;
const MAX_SUB_ACCOUNTS = 16;
const MAX_NAME_LEN = 64;

/** The batch cap, from the one copy the scripts share. */
const BATCH = MAX_REQUESTS_PER_BATCH;

/**
 * `MAX_PENDING_REQUESTS_PER_ACCOUNT`, which is LARGER than a batch.
 *
 * That gap is the whole point of the test below it: `settle` deserializes the
 * owner's whole `VaultAccount` once per request, so a batch of `BATCH` out of
 * an account holding `MAX_PENDING` costs more than a batch out of an account
 * holding exactly `BATCH`. Queueing only `BATCH` would measure a vault that
 * happens to be convenient.
 */
const MAX_PENDING = 8;
const SHARES = 10_000_000n;
const RETURNED = SHARES * BigInt(BATCH);

/** Instructions per transaction while filling the lists. */
const PER_TX = 8;

/**
 * A batch as the operator actually sends one: under
 * `SETTLEMENT_COMPUTE_UNITS`, not the 200,000 default, which `scripts/
 * withdraw.ts` already says does not cover a full batch. Without the budget
 * these tests would be measuring compute and reporting it as heap.
 */
const batchIxs = (f: Fixture, requests: PublicKey[]) => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLEMENT_COMPUTE_UNITS }),
  processManyIx(f, requests),
];

const chunk = <T>(xs: T[], n: number): T[][] =>
  xs.length === 0 ? [] : [xs.slice(0, n), ...chunk(xs.slice(n), n)];

/** The sequence number of every request the owner has pending, in queue order. */
async function pendingSequences(f: Fixture): Promise<bigint[]> {
  const info = await connection.getAccountInfo(f.holderAccount);
  assert.notEqual(info, null, "the holder must have a vault account");
  return decodeVaultAccount(info!.data).pendingWithdrawalRequests.map((r) => r.sequenceNumber);
}

/** Queues `count` requests and returns their addresses in queue order. */
async function queueRequests(f: Fixture, count: number, shares: bigint): Promise<PublicKey[]> {
  const requests: PublicKey[] = [];
  for (let i = 0; i < count; i++) {
    const request = await nextRequest(f);
    await mustSucceed([redeemIx(f, shares, request)], [f.holder]);
    requests.push(request);
  }
  return requests;
}

describe("the caps the tests and scripts use", () => {
  it("are the caps the program was compiled with", () => {
    // `scripts/common.ts` keeps the batch cap so the scripts and these tests
    // can agree on it without importing Rust. The program decides it, and
    // publishes it as a `#[constant]`, so the copy is checkable rather than
    // merely written down.
    assert.equal(
      String(MAX_REQUESTS_PER_BATCH), idlConstant("MAX_REQUESTS_PER_BATCH"),
      "scripts/common.ts disagrees with the program about MAX_REQUESTS_PER_BATCH",
    );
    assert.equal(
      String(MAX_DEPOSITS_PER_BATCH), idlConstant("MAX_DEPOSITS_PER_BATCH"),
      "scripts/common.ts disagrees with the program about MAX_DEPOSITS_PER_BATCH",
    );
  });
});

describe("a full batch on a full vault", { timeout: 900_000 }, () => {
  let f: Fixture;

  before(async () => {
    f = await setupPermissionedVault();
    await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(500_000_000n), u64(0n)))], [f.holder]);

    // Both lists to their limits, with addresses that are nobody in this
    // test: the point is what they cost to deserialize, not what they gate.
    const blacklist = Array.from({ length: MAX_BLACKLISTED }, () => Keypair.generate().publicKey);
    for (const group of chunk(blacklist, PER_TX)) {
      await mustSucceed(
        group.map((a) =>
          vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args(pubkey(a), bool(true)))),
        [f.guardian],
      );
    }
    const exempt = Array.from({ length: MAX_FEE_EXEMPT }, () => Keypair.generate().publicKey);
    for (const group of chunk(exempt, PER_TX)) {
      await mustSucceed(
        group.map((a) =>
          vaultOpIx(f, "set_fee_exemption_list", f.operator.publicKey, args(pubkey(a), bool(true)))),
        [f.operator],
      );
    }

    const subs = Array.from({ length: MAX_SUB_ACCOUNTS }, () => Keypair.generate().publicKey);
    for (const group of chunk(subs, PER_TX)) {
      await mustSucceed(
        group.map((a) => vaultOpIx(f, "set_sub_account", f.wallet.publicKey, args(pubkey(a), bool(true)))),
        [f.wallet],
      );
    }
    // The name is a `Vec<u8>` too, and settlement deserializes it like the rest.
    await mustSucceed(
      [vaultOpIx(f, "update_vault_name", f.wallet.publicKey, str("N".repeat(MAX_NAME_LEN)))],
      [f.wallet],
    );

    // Fees on, and the time-based one inside its window, so the fee branch
    // and the fee event are both live for every request that pays out.
    await mustSucceed([
      vaultOpIx(f, "set_permanent_fee_percentage", f.wallet.publicKey, args(u64(10_000_000n))),
      vaultOpIx(f, "set_time_based_fee_percentage", f.wallet.publicKey, args(u64(10_000_000n))),
      vaultOpIx(f, "set_time_based_fee_threshold", f.wallet.publicKey, args(u64(86_400_000n))),
    ], [f.wallet]);
  });

  it("has filled every list to the limit the program actually enforces", async () => {
    // The four MAX_ figures above are copies, and a copy that nothing checks
    // is how a heap measurement stops describing a full vault. Raising
    // MAX_BLACKLISTED in constants.rs without touching this file would leave
    // every test here passing against a vault with room to spare, so each one
    // is pinned by asking the program for one more than it allows.
    await mustFail(
      E.capacityExceeded,
      [vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey,
        args(pubkey(Keypair.generate().publicKey), bool(true)))],
      [f.guardian],
    );
    await mustFail(
      E.capacityExceeded,
      [vaultOpIx(f, "set_fee_exemption_list", f.operator.publicKey,
        args(pubkey(Keypair.generate().publicKey), bool(true)))],
      [f.operator],
    );
    await mustFail(
      E.capacityExceeded,
      [vaultOpIx(f, "set_sub_account", f.wallet.publicKey,
        args(pubkey(Keypair.generate().publicKey), bool(true)))],
      [f.wallet],
    );
    await mustFail(
      E.nameTooLong,
      [vaultOpIx(f, "update_vault_name", f.wallet.publicKey, str("N".repeat(MAX_NAME_LEN + 1)))],
      [f.wallet],
    );
  });

  it("settles MAX_REQUESTS_PER_BATCH paid-out requests", async () => {
    const requests = await queueRequests(f, BATCH, SHARES);
    const before = await tokenBalance(f.holderCollateral);
    await mustSucceed(batchIxs(f, requests), [f.operator]);
    assert.equal((await tokenBalance(f.holderCollateral)) > before, true, "the batch must have paid out");
    assert.equal((await pendingSequences(f)).length, 0, "the whole batch must have settled");
  });

  it("settles MAX_REQUESTS_PER_BATCH cancelled requests, every cancel slot full", async () => {
    const requests = await queueRequests(f, BATCH, SHARES);
    // Cancelling all of them fills `cancel_withdraw_request` to its limit as
    // well, which is the heaviest a `VaultAccount` gets.
    for (const sequence of await pendingSequences(f)) {
      await mustSucceed([cancelIx(f, sequence)], [f.holder]);
    }
    const before = await tokenBalance(f.holderShares);
    await mustSucceed(batchIxs(f, requests), [f.operator]);
    assert.equal(await tokenBalance(f.holderShares), before + RETURNED, "every cancel returns its shares");
    assert.equal((await pendingSequences(f)).length, 0, "the whole batch must have settled");
  });

  it("settles MAX_REQUESTS_PER_BATCH cancelled requests down the burn-and-mint fallback", async () => {
    // The heaviest path there is: full lists, full cancel list, and a share
    // account closed to transfers, so every request in the batch pays for two
    // CPIs instead of one.
    const requests = await queueRequests(f, BATCH, SHARES);
    for (const sequence of await pendingSequences(f)) {
      await mustSucceed([cancelIx(f, sequence)], [f.holder]);
    }
    await mustSucceed(
      closeToTransfersIxs(f.holderShares, f.holder.publicKey, f.shareTokenProgram),
      [f.holder],
    );
    try {
      const before = await tokenBalance(f.holderShares);
      await mustSucceed(batchIxs(f, requests), [f.operator]);
      assert.equal(await tokenBalance(f.holderShares), before + RETURNED, "every cancel returns its shares");
      assert.equal((await pendingSequences(f)).length, 0, "the whole batch must have settled");
    } finally {
      await mustSucceed([openToTransfersIx(f.holderShares, f.holder.publicKey, f.shareTokenProgram)], [f.holder]);
    }
  });
  it("settles the heaviest batch there is: frozen AND closed to transfers", async () => {
    // Four CPIs a request - thaw, burn, mint, refreeze - on top of full
    // lists and a full cancel list. Nothing the program can be asked to do
    // allocates more than this.
    const requests = await queueRequests(f, BATCH, SHARES);
    for (const sequence of await pendingSequences(f)) {
      await mustSucceed([cancelIx(f, sequence)], [f.holder]);
    }
    await mustSucceed(
      closeToTransfersIxs(f.holderShares, f.holder.publicKey, f.shareTokenProgram),
      [f.holder],
    );
    await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);

    try {
    const before = await tokenBalance(f.holderShares);
    const units = await simulateUnits(batchIxs(f, requests), f.operator);
    await mustSucceed(batchIxs(f, requests), [f.operator]);
    assert.equal(await tokenBalance(f.holderShares), before + RETURNED, "every cancel returns its shares");
    assert.equal((await pendingSequences(f)).length, 0, "the whole batch must have settled");
    // Only the upper bound. One owner's batch lands either side of the
    // 200,000 default from run to run, so asserting a side would be a coin
    // flip; settle-many-owners.test.ts holds the shape that clears it
    // outright and carries the justification for asking for more.
    assert.equal(
      units < SETTLEMENT_COMPUTE_UNITS, true,
      `the heaviest single-owner batch must fit the operator's budget; it took ${units} of ${SETTLEMENT_COMPUTE_UNITS}`,
    );
    } finally {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
      await mustSucceed([openToTransfersIx(f.holderShares, f.holder.publicKey, f.shareTokenProgram)], [f.holder]);
    }
  });

  it("settles a full batch out of a FULL account, then drains the remainder", async () => {
    // What the cap's margin actually has to survive. An owner may hold
    // MAX_PENDING requests, two more than a batch takes, and every one of
    // them is deserialized again for each request settled. Settling BATCH out
    // of MAX_PENDING is therefore dearer than the tests above, which queue
    // exactly BATCH.
    const requests = await queueRequests(f, MAX_PENDING, SHARES);
    for (const sequence of await pendingSequences(f)) {
      await mustSucceed([cancelIx(f, sequence)], [f.holder]);
    }
    await mustSucceed(
      closeToTransfersIxs(f.holderShares, f.holder.publicKey, f.shareTokenProgram),
      [f.holder],
    );
    await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
    try {
      const before = await tokenBalance(f.holderShares);
      const units = await simulateUnits(batchIxs(f, requests.slice(0, BATCH)), f.operator);
      await mustSucceed(batchIxs(f, requests.slice(0, BATCH)), [f.operator]);
      assert.equal(
        (await pendingSequences(f)).length, MAX_PENDING - BATCH,
        "a batch settles its cap and no more, leaving the rest queued",
      );

      // The queue is FIFO and resumes where it stopped, so the remainder is
      // a second ordinary call rather than anything special.
      await mustSucceed(batchIxs(f, requests.slice(BATCH)), [f.operator]);
      assert.equal((await pendingSequences(f)).length, 0, "the remainder drains");
      assert.equal(
        await tokenBalance(f.holderShares),
        before + SHARES * BigInt(MAX_PENDING),
        "every one of them returned its shares",
      );
      assert.equal(
        units < SETTLEMENT_COMPUTE_UNITS, true,
        `a batch out of a full account must fit the operator's budget; it took ${units} of ${SETTLEMENT_COMPUTE_UNITS}`,
      );
    } finally {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
      await mustSucceed([openToTransfersIx(f.holderShares, f.holder.publicKey, f.shareTokenProgram)], [f.holder]);
    }
  });
});
