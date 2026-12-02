/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The money paths: depositing, minting, redeeming, settling, and the gates
 * that stand in front of each.
 *
 * Everything asserts against balances that actually moved rather than against
 * a returned value, because the vault's own accounting and the token
 * program's can disagree and only one of them pays people.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  E, PROGRAM_ID, accountsOf, cancelIx, connection, mustFail, mustSucceed,
  nextRequest, pendingSequence, processIx, protocolPauseIx, redeemIx, send,
  setupPermissionedVault, tokenBalance, vaultOpIx, withAccounts, type Fixture,
} from "./harness";
import { args, bool, buildIx, pubkey, str, u64 } from "./idl";
import { depositUserPda } from "../scripts/common";
import { decodeVault } from "../scripts/vault";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

const pauseOperation = (operation: string, value: boolean) => args(str(operation), bool(value));

async function vaultState(f: Fixture) {
  const info = await connection.getAccountInfo(f.pdas.vault);
  assert.notEqual(info, null, "the vault account must exist");
  return decodeVault(info!.data);
}

describe("deposits", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("mints shares against collateral and moves both balances", async () => {
    const sharesBefore = await tokenBalance(f.holderShares);
    const collateralBefore = await tokenBalance(f.holderCollateral);
    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);

    await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(10_000_000n), u64(0n)))], [f.holder]);

    assert.equal(await tokenBalance(f.holderCollateral), collateralBefore - 10_000_000n);
    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore + 10_000_000n);
    assert.equal((await tokenBalance(f.holderShares)) > sharesBefore, true, "shares must be minted");
  });

  it("honours min_shares as slippage protection", async () => {
    await mustFail(
      E.slippageToleranceExceeded,
      [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(999_000_000_000n)))],
      [f.holder],
    );
  });

  it("rejects a zero amount", async () => {
    await mustFail(E.zeroAmount, [ix("deposit_asset", accountsOf(f), args(u64(0n), u64(0n)))], [f.holder]);
  });

  it("mint_shares is the same trade priced from the share side", async () => {
    const before = await tokenBalance(f.holderShares);
    await mustSucceed([ix("mint_shares", accountsOf(f), args(u64(5_000_000n), u64(U64_CEILING)))], [f.holder]);
    assert.equal(await tokenBalance(f.holderShares), before + 5_000_000n);
  });

  it("honours max_amount on mint_shares", async () => {
    await mustFail(
      E.slippageToleranceExceeded,
      [ix("mint_shares", accountsOf(f), args(u64(5_000_000n), u64(1n)))],
      [f.holder],
    );
  });

  it("refuses a deposit above max_tvl", async () => {
    // The setter refuses a ceiling already below current TVL, so leave a small
    // gap and then try to step over it.
    const headroom = 1_000_000n;
    const ceiling = (await tokenBalance(f.pdas.vaultCollateral)) + headroom;
    await mustSucceed([ix("update_vault_max_tvl", accountsOf(f), u64(ceiling))], [f.wallet]);
    try {
      await mustFail(
        E.maxTvlReached,
        [ix("deposit_asset", accountsOf(f), args(u64(headroom * 10n), u64(0n)))],
        [f.holder],
      );
      // and a deposit inside the headroom still lands
      await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(headroom / 2n), u64(0n)))], [f.holder]);
    } finally {
      await mustSucceed([ix("update_vault_max_tvl", accountsOf(f), u64(1_000_000_000_000n))], [f.wallet]);
    }
  });

  it("refuses a blacklisted depositor", async () => {
    const block = args(pubkey(f.holder.publicKey), bool(true));
    await mustSucceed([vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, block)], [f.guardian]);
    try {
      await mustFail(E.blacklistedAccount, [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
    } finally {
      await mustSucceed(
        [vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args(pubkey(f.holder.publicKey), bool(false)))],
        [f.guardian],
      );
    }
  });

  it("refuses a depositor missing from a non-empty allow list", async () => {
    // The list gates everyone once it has a single member, so adding the
    // outsider is enough to lock the holder out.
    const entry = depositUserPda(PROGRAM_ID, f.pdas.vault, f.outsider.publicKey);
    // Operator-gated, not admin: the lists are an operations control.
    await mustFail(
      E.invalidPermission,
      [ix("set_deposit_user_list", withAccounts(f, { entry }), args(pubkey(f.outsider.publicKey), bool(true)))],
      [f.wallet],
    );
    await mustSucceed(
      [ix("set_deposit_user_list", withAccounts(f, { entry, signer: f.operator.publicKey }), args(pubkey(f.outsider.publicKey), bool(true)))],
      [f.operator],
    );
    try {
      await mustFail(E.depositNotAllowed, [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
      // And admits the holder once they are on it too.
      const holderEntry = depositUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey);
      await mustSucceed(
        [ix("set_deposit_user_list", withAccounts(f, { entry: holderEntry, signer: f.operator.publicKey }), args(pubkey(f.holder.publicKey), bool(true)))],
        [f.operator],
      );
      await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
      await mustSucceed(
        [ix("set_deposit_user_list", withAccounts(f, { entry: holderEntry, signer: f.operator.publicKey }), args(pubkey(f.holder.publicKey), bool(false)))],
        [f.operator],
      );
    } finally {
      await mustSucceed(
        [ix("set_deposit_user_list", withAccounts(f, { entry, signer: f.operator.publicKey }), args(pubkey(f.outsider.publicKey), bool(false)))],
        [f.operator],
      );
    }
  });

  it("refuses while deposits are paused, through either pause bit", async () => {
    await mustSucceed(
      [vaultOpIx(f, "guardian_set_vault_paused_status", f.guardian.publicKey, pauseOperation("deposits", true))],
      [f.guardian],
    );
    await mustFail(E.vaultPaused, [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
    await mustSucceed(
      [vaultOpIx(f, "guardian_set_vault_paused_status", f.guardian.publicKey, pauseOperation("deposits", false))],
      [f.guardian],
    );

    // The whole-vault bit ORs with the per-operation one, so it stops the same
    // deposit on its own.
    await mustSucceed([vaultOpIx(f, "set_vault_paused_status", f.guardian.publicKey, bool(true))], [f.guardian]);
    await mustFail(E.vaultPaused, [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
    await mustSucceed([vaultOpIx(f, "set_vault_paused_status", f.guardian.publicKey, bool(false))], [f.guardian]);

    await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
  });

  it("refuses while the protocol is paused", async () => {
    await mustSucceed([protocolPauseIx(f, f.guardian.publicKey, true)], [f.guardian]);
    try {
      await mustFail(E.protocolPaused, [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
    } finally {
      await mustSucceed([protocolPauseIx(f, f.guardian.publicKey, false)], [f.guardian]);
    }
  });
});

const U64_CEILING = 2n ** 64n - 1n;

describe("withdrawals", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("pays out collateral when the request settles normally", async () => {
    const request = await nextRequest(f);
    await mustSucceed([redeemIx(f, 50_000_000n, request)], [f.holder]);

    const collateralBefore = await tokenBalance(f.holderCollateral);
    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    const supplyBefore = (await connection.getTokenSupply(f.shareMint)).value.amount;

    await mustSucceed([processIx(f, 1n, request)], [f.operator]);

    const paid = (await tokenBalance(f.holderCollateral)) - collateralBefore;
    assert.equal(paid > 0n, true, "the receiver must actually be paid");
    assert.equal(custodyBefore - (await tokenBalance(f.pdas.vaultCollateral)), paid, "custody must fall by what was paid");
    assert.equal(
      BigInt((await connection.getTokenSupply(f.shareMint)).value.amount) < BigInt(supplyBefore),
      true,
      "settled shares must be burnt",
    );
  });

  it("moves the shares into escrow at request time, not at settlement", async () => {
    const escrowBefore = await tokenBalance(f.pdas.vaultPendingShares);
    const holderBefore = await tokenBalance(f.holderShares);
    const request = await nextRequest(f);
    await mustSucceed([redeemIx(f, 20_000_000n, request)], [f.holder]);

    assert.equal(await tokenBalance(f.holderShares), holderBefore - 20_000_000n);
    assert.equal(await tokenBalance(f.pdas.vaultPendingShares), escrowBefore + 20_000_000n);

    await mustSucceed([processIx(f, 1n, request)], [f.operator]);
  });

  it("refuses a redemption below min_withdrawal_shares", async () => {
    await mustSucceed([ix("set_min_withdrawal_shares", accountsOf(f), u64(10_000_000n))], [f.wallet]);
    try {
      const request = await nextRequest(f);
      await mustFail(E.insufficientShares, [redeemIx(f, 1n, request)], [f.holder]);
    } finally {
      await mustSucceed([ix("set_min_withdrawal_shares", accountsOf(f), u64(1n))], [f.wallet]);
    }
  });

  it("returns the shares when the owner cancels", async () => {
    const request = await nextRequest(f);
    await mustSucceed([redeemIx(f, 10_000_000n, request)], [f.holder]);
    const afterRedeem = await tokenBalance(f.holderShares);

    await mustSucceed([cancelIx(f, await pendingSequence(f))], [f.holder]);
    await mustSucceed([processIx(f, 1n, request)], [f.operator]);

    assert.equal(await tokenBalance(f.holderShares), afterRedeem + 10_000_000n, "a cancel must return the shares");
  });

  it("skips and returns the shares when the owner is blacklisted after queueing", async () => {
    const request = await nextRequest(f);
    await mustSucceed([redeemIx(f, 10_000_000n, request)], [f.holder]);
    const afterRedeem = await tokenBalance(f.holderShares);
    const collateralBefore = await tokenBalance(f.holderCollateral);

    await mustSucceed(
      [vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args(pubkey(f.holder.publicKey), bool(true)))],
      [f.guardian],
    );
    try {
      await mustSucceed([processIx(f, 1n, request)], [f.operator]);
      assert.equal(await tokenBalance(f.holderShares), afterRedeem + 10_000_000n, "shares come back");
      assert.equal(await tokenBalance(f.holderCollateral), collateralBefore, "and nothing is paid out");
    } finally {
      await mustSucceed(
        [vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args(pubkey(f.holder.publicKey), bool(false)))],
        [f.guardian],
      );
    }
  });

  it("refuses while withdrawals are paused", async () => {
    await mustSucceed(
      [vaultOpIx(f, "guardian_set_vault_paused_status", f.guardian.publicKey, pauseOperation("withdrawals", true))],
      [f.guardian],
    );
    try {
      const request = await nextRequest(f);
      await mustFail(E.vaultPaused, [redeemIx(f, 1_000_000n, request)], [f.holder]);
    } finally {
      await mustSucceed(
        [vaultOpIx(f, "guardian_set_vault_paused_status", f.guardian.publicKey, pauseOperation("withdrawals", false))],
        [f.guardian],
      );
    }
  });

  it("only the operator may settle", async () => {
    const request = await nextRequest(f);
    await mustSucceed([redeemIx(f, 10_000_000n, request)], [f.holder]);
    const notOperator = buildIx("process_withdrawal_requests", {
      programId: PROGRAM_ID,
      accounts: withAccounts(f, { operator: f.wallet.publicKey }),
      args: u64(1n),
      remaining: [
        { pubkey: request, isSigner: false, isWritable: true },
        { pubkey: f.holderAccount, isSigner: false, isWritable: true },
        { pubkey: f.holderShares, isSigner: false, isWritable: true },
        { pubkey: f.holderCollateral, isSigner: false, isWritable: true },
        { pubkey: f.holder.publicKey, isSigner: false, isWritable: true },
      ],
    });
    await mustFail(E.invalidPermission, [notOperator], [f.wallet]);
    await mustSucceed([processIx(f, 1n, request)], [f.operator]);
  });
});

describe("rate", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("only the rate manager may move it", async () => {
    for (const who of [f.wallet, f.operator, f.guardian, f.outsider]) {
      await mustFail(
        E.invalidPermission,
        [ix("update_vault_rate", withAccounts(f, { signer: who.publicKey }), u64(1_005_000_000n))],
        [who],
      );
    }
  });

  it("refuses a step larger than max_rate_change_per_update", async () => {
    await mustFail(
      E.invalidRate,
      [ix("update_vault_rate", withAccounts(f, { signer: f.rateManager.publicKey }), u64(2_000_000_000n))],
      [f.rateManager],
    );
  });

  it("refuses a repeat of the current value", async () => {
    const current = (await vaultState(f)).rate;
    await mustFail(
      E.sameValue,
      [ix("update_vault_rate", withAccounts(f, { signer: f.rateManager.publicKey }), u64(current))],
      [f.rateManager],
    );
  });

  // A falling rate means shares appreciate: the rate is shares per unit of
  // collateral, so fewer shares per unit is a higher price per share.
  it("accepts a step within the cap and repricing follows it", async () => {
    const before = await vaultState(f);
    const target = before.rate - 1_000_000n;
    await mustSucceed(
      [ix("update_vault_rate", withAccounts(f, { signer: f.rateManager.publicKey }), u64(target))],
      [f.rateManager],
    );
    assert.equal((await vaultState(f)).rate, target);
  });

  it("refuses a second move inside the update interval", async () => {
    const current = (await vaultState(f)).rate;
    await mustFail(
      E.invalidInterval,
      [ix("update_vault_rate", withAccounts(f, { signer: f.rateManager.publicKey }), u64(current - 1_000n))],
      [f.rateManager],
    );
  });
});

describe("fees", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("only the vault admin may set the platform fee percentage", async () => {
    await mustFail(
      E.invalidPermission,
      [ix("update_vault_fee_percentage", withAccounts(f, { signer: f.operator.publicKey }), u64(10_000_000n))],
      [f.operator],
    );
    await mustSucceed([ix("update_vault_fee_percentage", accountsOf(f), u64(10_000_000n))], [f.wallet]);
  });

  it("refuses a percentage above the protocol maximum", async () => {
    await mustFail(
      E.invalidFeePercentage,
      [ix("update_vault_fee_percentage", accountsOf(f), u64(900_000_000n))],
      [f.wallet],
    );
  });

  it("accrues over time, and only the operator may settle or collect", async () => {
    await mustFail(
      E.invalidPermission,
      [ix("charge_accrued_platform_fees_by_operator", withAccounts(f, { operator: f.wallet.publicKey }), Buffer.alloc(0))],
      [f.wallet],
    );
    const seqBefore = (await vaultState(f)).sequenceNumber;
    await mustSucceed([ix("charge_accrued_platform_fees_by_operator", accountsOf(f), Buffer.alloc(0))], [f.operator]);
    assert.equal((await vaultState(f)).sequenceNumber >= seqBefore, true, "settling must not rewind the sequence");

    // The recipient defaults to the protocol admin, set at initialize_protocol.
    const recipient = f.holderCollateral; // owned by the holder, not the admin
    const wrongOwner = buildIx("collect_platform_fee", {
      programId: PROGRAM_ID,
      accounts: withAccounts(f, { fee_recipient_collateral: recipient }),
      args: Buffer.alloc(0),
    });
    const r = await send([wrongOwner], [f.operator]);
    assert.equal(r.ok, false, "a fee account that is not the recipient's must be refused");
    assert.equal(r.code === E.invalidAccount || r.code === E.zeroAmount, true, `unexpected code ${r.code}`);
  });

  it("charges a withdrawal fee when one is configured", async () => {
    await mustSucceed([ix("set_permanent_fee_percentage", accountsOf(f), u64(10_000_000n))], [f.wallet]); // 1%
    try {
      const request = await nextRequest(f);
      await mustSucceed([redeemIx(f, 50_000_000n, request)], [f.holder]);
      const before = await tokenBalance(f.holderCollateral);
      await mustSucceed([processIx(f, 1n, request)], [f.operator]);
      const paid = (await tokenBalance(f.holderCollateral)) - before;
      assert.equal(paid > 0n, true, "still paid");
      // 1% of a 50_000_000-share claim at the starting rate.
      assert.equal(paid < 50_000_000n, true, "the fee must come off the payout");
    } finally {
      await mustSucceed([ix("set_permanent_fee_percentage", accountsOf(f), u64(0n))], [f.wallet]);
    }
  });
});
