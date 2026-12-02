/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The custody token account IS the vault's balance.
 *
 * Two things follow from reading it live rather than mirroring it in a field,
 * and neither shows up in a balance assertion:
 *
 * - every `previous_balance` / `current_balance` an event carries is now a
 *   read of a token account, and the one taken AFTER a CPI transfer is wrong
 *   unless the account is reloaded. Anchor hands back the copy it deserialized
 *   at entry, so a forgotten `reload()` compiles, runs, and reports the figure
 *   from before the transfer.
 * - a donation straight into custody is vault liquidity the moment it lands.
 *   That is the EVM vault's behaviour. It moves nobody's claim, because TVL is
 *   `supply / rate`, but it does cost the program the `custody >= balance`
 *   invariant that used to make a leak detectable.
 */

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";

import {
  MAX_REQUESTS_PER_BATCH, SETTLEMENT_COMPUTE_UNITS, TOKEN_PROGRAM_ID, associatedTokenAddress, fetchProtocolConfig,
  mintToChecked, transferChecked,
} from "../scripts/common";
import {
  PROGRAM_ID, accountsOf, connection, createAta, eventsOf, mustSucceed, nextRequest,
  processManyIx, redeemIx, setupPermissionedVault, simulateU64, simulateUnits, tokenBalance,
  withAccounts, type Fixture,
} from "./harness";
import { args, bool, buildIx, pubkey, u64 } from "./idl";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

/** `{ previous, current }` of the one event of `name` the transaction emitted. */
async function balancesIn(signature: string, name: string, offset: number) {
  const bodies = await eventsOf(signature, name);
  assert.equal(bodies.length, 1, `expected exactly one ${name}, got ${bodies.length}`);
  const body = bodies[0]!;
  return { previous: body.readBigUInt64LE(offset), current: body.readBigUInt64LE(offset + 8) };
}

/** `VaultDepositEvent`: two pubkeys, `total_amount`, `shares_minted`, then the pair. */
const DEPOSIT_OFFSET = 32 + 32 + 8 + 8;
/** The `*WithoutMinting/RedeemingShares` events: two pubkeys, then the pair. */
const MOVE_OFFSET = 32 + 32;

describe("custody is the vault's balance", { timeout: 300_000 }, () => {
  let f: Fixture;
  const subAccount = Keypair.generate();
  let subCollateral: PublicKey;
  let operatorCollateral: PublicKey;

  before(async () => {
    f = await setupPermissionedVault();
    subCollateral = associatedTokenAddress(subAccount.publicKey, f.collateralMint, TOKEN_PROGRAM_ID);
    operatorCollateral = associatedTokenAddress(f.operator.publicKey, f.collateralMint, TOKEN_PROGRAM_ID);
    await mustSucceed([
      createAta(f.wallet.publicKey, subAccount.publicKey, f.collateralMint, TOKEN_PROGRAM_ID),
      createAta(f.wallet.publicKey, f.operator.publicKey, f.collateralMint, TOKEN_PROGRAM_ID),
      mintToChecked(f.collateralMint, operatorCollateral, f.wallet.publicKey, 50_000_000n, f.decimals),
    ], [f.wallet]);
    await mustSucceed(
      [ix("set_sub_account", accountsOf(f), args(pubkey(subAccount.publicKey), bool(true)))],
      [f.wallet],
    );
  });

  describe("the balances an event reports", () => {
    /**
     * Every one of these asserts `current !== previous`. That is the whole
     * point: a missing `reload()` after the transfer makes the two equal, and
     * nothing else in the suite would notice.
     */
    it("deposit_asset reports custody before and after the transfer", async () => {
      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const signature = await mustSucceed(
        [ix("deposit_asset", accountsOf(f), args(u64(3_000_000n), u64(0n)))],
        [f.holder],
      );
      const { previous, current } = await balancesIn(signature, "VaultDepositEvent", DEPOSIT_OFFSET);
      assert.equal(previous, custodyBefore, "previous_balance is custody before the transfer");
      assert.equal(current, custodyBefore + 3_000_000n, "current_balance is custody AFTER it");
      assert.equal(current, await tokenBalance(f.pdas.vaultCollateral));
    });

    it("mint_shares reports custody before and after the transfer", async () => {
      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const signature = await mustSucceed(
        [ix("mint_shares", accountsOf(f), args(u64(2_000_000n), u64(999_000_000n)))],
        [f.holder],
      );
      const custodyAfter = await tokenBalance(f.pdas.vaultCollateral);
      const { previous, current } = await balancesIn(signature, "VaultDepositEvent", DEPOSIT_OFFSET);
      assert.equal(previous, custodyBefore);
      assert.equal(current, custodyAfter);
      assert.equal(current > previous, true, "the paid collateral must show in current_balance");
    });

    it("an operator withdrawal reports custody before and after the transfer", async () => {
      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const signature = await mustSucceed(
        [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral }),
          args(pubkey(subAccount.publicKey), u64(1_000_000n)))],
        [f.operator],
      );
      const { previous, current } = await balancesIn(
        signature, "VaultWithdrawalWithoutRedeemingSharesEvent", MOVE_OFFSET,
      );
      assert.equal(previous, custodyBefore);
      assert.equal(current, custodyBefore - 1_000_000n, "new_balance is custody AFTER the payout");
      assert.equal(current, await tokenBalance(f.pdas.vaultCollateral));
    });
  });

  describe("a donation straight into custody", () => {
    const donation = 7_000_000n;

    it("is liquidity the vault can spend, and moves no one's claim", async () => {
      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const tvlBefore = await simulateU64(ix("total_assets", accountsOf(f)), f.holder);

      await mustSucceed(
        [mintToChecked(f.collateralMint, f.pdas.vaultCollateral, f.wallet.publicKey, donation, f.decimals)],
        [f.wallet],
      );

      assert.equal(
        await tokenBalance(f.pdas.vaultCollateral), custodyBefore + donation,
        "the donation lands in custody",
      );
      assert.equal(
        await simulateU64(ix("total_assets", accountsOf(f)), f.holder), tvlBefore,
        "TVL is supply over rate, so a donation does not reprice a share",
      );

      // The operator can move out the ENTIRE custody account, donation
      // included. Against a tracked ledger this amount was above
      // `Vault.balance` and failed with InsufficientBalance: there is no
      // longer any such thing as an uncredited surplus.
      const everything = custodyBefore + donation;
      const subBefore = await tokenBalance(subCollateral);
      const signature = await mustSucceed(
        [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral }),
          args(pubkey(subAccount.publicKey), u64(everything)))],
        [f.operator],
      );

      assert.equal(await tokenBalance(subCollateral), subBefore + everything, "the donation went out too");
      assert.equal(await tokenBalance(f.pdas.vaultCollateral), 0n, "custody is empty");
      const { previous, current } = await balancesIn(
        signature, "VaultWithdrawalWithoutRedeemingSharesEvent", MOVE_OFFSET,
      );
      assert.equal(previous, everything, "the donation was already part of the vault's balance");
      assert.equal(current, 0n);
    });

    it("comes back from the sub-account with no instruction at all", async () => {
      const held = await tokenBalance(subCollateral);
      assert.equal(await tokenBalance(f.pdas.vaultCollateral), 0n, "drained by the test above");

      await mustSucceed(
        [transferChecked(subCollateral, f.collateralMint, f.pdas.vaultCollateral,
          subAccount.publicKey, held, f.decimals)],
        [f.wallet, subAccount],
      );

      assert.equal(
        await tokenBalance(f.pdas.vaultCollateral), held,
        "the transfer alone restored the balance; the operator never held the funds",
      );
      assert.equal(await tokenBalance(subCollateral), 0n);
    });
  });
});

/**
 * The fee payout is the sixth post-transfer read, and the only one the rest of
 * the suite never reaches: the shared fixture runs at `fee_percentage = 0`, so
 * `collect_platform_fee` has never had anything to collect.
 */
describe("the platform fee payout", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("reports custody after the fee transfer", async () => {
    // MAX_FEE_PERCENTAGE, so one second of a ~500M TVL clears one base unit.
    // The setter prices the closing zero-rate window and starts the clock.
    await mustSucceed([ix("update_vault_fee_percentage", accountsOf(f), u64(100_000_000n))], [f.wallet]);
    await new Promise((r) => setTimeout(r, 3_000));

    const config = await fetchProtocolConfig(connection, PROGRAM_ID);
    assert.notEqual(config, null, "the protocol config must exist");
    const recipientCollateral = associatedTokenAddress(
      config!.platformFeeRecipient, f.collateralMint, TOKEN_PROGRAM_ID,
    );
    await mustSucceed(
      [createAta(f.wallet.publicKey, config!.platformFeeRecipient, f.collateralMint, TOKEN_PROGRAM_ID)],
      [f.wallet],
    );

    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    const signature = await mustSucceed(
      [ix("collect_platform_fee", withAccounts(f, { fee_recipient_collateral: recipientCollateral }))],
      [f.operator],
    );
    const custodyAfter = await tokenBalance(f.pdas.vaultCollateral);
    assert.equal(custodyAfter < custodyBefore, true, "the fee must actually leave custody");

    // ProtocolFeeCollectedEvent: vault_id, collected_fee, current_vault_balance, ...
    const bodies = await eventsOf(signature, "ProtocolFeeCollectedEvent");
    assert.equal(bodies.length, 1, `expected one ProtocolFeeCollectedEvent, got ${bodies.length}`);
    const collected = bodies[0]!.readBigUInt64LE(32);
    const reported = bodies[0]!.readBigUInt64LE(40);
    assert.equal(custodyBefore - custodyAfter, collected, "custody fell by exactly the fee");
    assert.equal(reported, custodyAfter, "current_vault_balance is custody AFTER the transfer");
    assert.equal(reported, custodyBefore - collected);
  });
});

/**
 * What a full settlement batch costs once the payout reads custody.
 *
 * The batch is the tightest compute path in the program, and custody reaches
 * `settle` as a bare `AccountInfo`: unpacking a token account per iteration
 * would be paid once per request in the batch. `run_batch` reads it once and carries the
 * figure instead, so this should not have moved.
 */
describe("a full settlement batch", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("still fits the budget the settlement script asks for", async (t) => {
    const requests: PublicKey[] = [];
    for (let i = 0; i < MAX_REQUESTS_PER_BATCH; i++) {
      const request = await nextRequest(f);
      await mustSucceed([redeemIx(f, 1_000_000n, request)], [f.holder]);
      requests.push(request);
    }

    const budgeted = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLEMENT_COMPUTE_UNITS }),
      processManyIx(f, requests),
    ];
    const units = await simulateUnits(budgeted, f.operator);
    t.diagnostic(`a full batch of ${MAX_REQUESTS_PER_BATCH} payouts burned ${units} CU`);
    assert.equal(
      units <= SETTLEMENT_COMPUTE_UNITS,
      true,
      `a full batch of ${MAX_REQUESTS_PER_BATCH} payouts burned ${units} CU against the ${SETTLEMENT_COMPUTE_UNITS} the script requests`,
    );

    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    const holderBefore = await tokenBalance(f.holderCollateral);
    const supplyBefore = BigInt((await connection.getTokenSupply(f.shareMint)).value.amount);
    const signature = await mustSucceed(budgeted, [f.operator]);

    const paid = (await tokenBalance(f.holderCollateral)) - holderBefore;
    assert.equal(
      custodyBefore - (await tokenBalance(f.pdas.vaultCollateral)),
      paid,
      "every unit that left custody reached the receiver",
    );

    // The measurement above is only a full batch's if a full batch ran. A
    // regression that settles one request and skips the rest costs a
    // fraction of the work, so the budget assertion passes on a workload that
    // is not the one it exists to bound. Pinned by exact counts rather than a
    // direction: `ProcessRequestsSummaryEvent` is vault_id, then
    // total_request_processed, requests_skipped, requests_cancelled,
    // total_shares_burnt and total_amount_withdrawn.
    const summary = await eventsOf(signature, "ProcessRequestsSummaryEvent");
    assert.equal(summary.length, 1, `expected one ProcessRequestsSummaryEvent, got ${summary.length}`);
    const body = summary[0]!;
    assert.equal(
      body.readBigUInt64LE(32), BigInt(MAX_REQUESTS_PER_BATCH),
      "every request in the batch was processed",
    );
    assert.equal(body.readBigUInt64LE(40), 0n, "none was skipped");
    assert.equal(body.readBigUInt64LE(48), 0n, "none was cancelled");
    assert.equal(
      body.readBigUInt64LE(56), 1_000_000n * BigInt(MAX_REQUESTS_PER_BATCH),
      "a full batch's worth of shares burnt",
    );
    assert.equal(body.readBigUInt64LE(64), paid, "and what the summary paid out is what the holder received");
    assert.equal(
      supplyBefore - BigInt((await connection.getTokenSupply(f.shareMint)).value.amount),
      1_000_000n * BigInt(MAX_REQUESTS_PER_BATCH),
      "the share supply fell by exactly the batch's shares",
    );
    for (const request of requests) {
      assert.equal(await connection.getAccountInfo(request), null, "every request account is consumed");
    }
  });
});
