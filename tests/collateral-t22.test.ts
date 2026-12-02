/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The whole vault, with CUSTODY on Token-2022.
 *
 * Every other file in this suite runs classic SPL collateral; Token-2022
 * appears only as the share mint and in the mint-extension rejections
 * `create-vault.test.ts` asserts. That left the collateral side of the
 * `token_interface` CPIs, and every associated-address derivation on it,
 * exercised against one token program only - and an associated token address
 * depends on the token program, so the two differ for the same owner and mint.
 *
 * It matters more now that `vault_collateral.amount` is the vault's only
 * record of its own liquidity. Each flow here therefore asserts the custody
 * figure the program read, not just that the transaction landed.
 *
 * The collateral mint is born BARE, with no extension at all. Every extension
 * that would change what a plain transfer does - transfer fees, a transfer
 * hook, a pausable mint - is on `FORBIDDEN_COLLATERAL_EXTENSIONS` and makes
 * the vault uncreatable, which `create-vault.test.ts` already covers. What was
 * missing is the case those rejections leave behind: the mint a vault DOES
 * accept.
 */

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";

import {
  TOKEN_2022_PROGRAM_ID, associatedTokenAddress, depositUserPda, fetchProtocolConfig,
  mintToChecked, transferChecked, withdrawalUserPda,
} from "../scripts/common";
import {
  E, PROGRAM_ID, accountsOf, connection, createAta, eventsOf, mustFail, mustSucceed, nextRequest,
  processIx, redeemIx, setupPermissionedVault, simulateU64, tokenBalance, withAccounts,
  type Fixture,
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
/** `VaultWithdrawalWithoutRedeemingSharesEvent`: two pubkeys, then the pair. */
const MOVE_OFFSET = 32 + 32;

/**
 * Settling one request while the withdrawal user list is ACTIVE.
 *
 * A live list costs two extra accounts per request: `process.rs` re-reads the
 * owner's and the receiver's entries from the group itself, so the five-account
 * groups [`processIx`](harness.ts) builds are short by two and the batch is
 * refused as malformed. Here the owner is also the receiver.
 */
const processListedIx = (f: Fixture, request: PublicKey) => {
  const entry = withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey);
  return buildIx("process_withdrawal_requests", {
    programId: PROGRAM_ID,
    accounts: accountsOf(f),
    args: u64(1n),
    remaining: [
      ...[request, f.holderAccount, f.holderShares, f.holderCollateral, f.holder.publicKey]
        .map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
      ...[entry, entry].map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
    ],
  });
};

const t22 = { collateralTokenProgram: TOKEN_2022_PROGRAM_ID } as const;

describe("a vault whose collateral is Token-2022", { timeout: 300_000 }, () => {
  let f: Fixture;
  const subAccount = Keypair.generate();
  let subCollateral: PublicKey;

  before(async () => {
    f = await setupPermissionedVault(t22);
    assert.equal(
      f.collateralTokenProgram.equals(TOKEN_2022_PROGRAM_ID), true,
      "the fixture must have put collateral on Token-2022",
    );
    const mint = await connection.getAccountInfo(f.collateralMint);
    assert.notEqual(mint, null);
    assert.equal(mint!.owner.equals(TOKEN_2022_PROGRAM_ID), true, "the collateral mint is a Token-2022 mint");
    assert.equal(mint!.data.length, 82, "with no extension area at all, which is the case under test");

    subCollateral = associatedTokenAddress(subAccount.publicKey, f.collateralMint, TOKEN_2022_PROGRAM_ID);
    await mustSucceed(
      [createAta(f.wallet.publicKey, subAccount.publicKey, f.collateralMint, TOKEN_2022_PROGRAM_ID)],
      [f.wallet],
    );
  });

  describe("deposits", () => {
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
      const sharesBefore = await tokenBalance(f.holderShares);
      const signature = await mustSucceed(
        [ix("mint_shares", accountsOf(f), args(u64(2_000_000n), u64(999_000_000n)))],
        [f.holder],
      );
      const custodyAfter = await tokenBalance(f.pdas.vaultCollateral);
      const { previous, current } = await balancesIn(signature, "VaultDepositEvent", DEPOSIT_OFFSET);
      assert.equal(previous, custodyBefore);
      assert.equal(current, custodyAfter);
      assert.equal(current > previous, true, "the paid collateral must show in current_balance");
      assert.equal((await tokenBalance(f.holderShares)) - sharesBefore, 2_000_000n, "and the shares arrive");
    });
  });

  describe("a withdrawal end to end", () => {
    it("redeems and settles, and custody pays exactly what the holder receives", async () => {
      const shares = 4_000_000n;
      const request = await nextRequest(f);
      await mustSucceed([redeemIx(f, shares, request)], [f.holder]);

      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const holderBefore = await tokenBalance(f.holderCollateral);
      const supplyBefore = BigInt((await connection.getTokenSupply(f.shareMint)).value.amount);

      await mustSucceed([processIx(f, 1n, request)], [f.operator]);

      const paid = (await tokenBalance(f.holderCollateral)) - holderBefore;
      assert.equal(paid > 0n, true, "the payout must actually land");
      assert.equal(
        custodyBefore - (await tokenBalance(f.pdas.vaultCollateral)), paid,
        "every unit that left custody reached the receiver",
      );
      assert.equal(
        supplyBefore - BigInt((await connection.getTokenSupply(f.shareMint)).value.amount), shares,
        "and settlement burned exactly the redeemed shares",
      );
      assert.equal(await connection.getAccountInfo(request), null, "the request account is consumed");
    });
  });

  describe("the allow lists", () => {
    it("gates a deposit on the deposit user list", async () => {
      // The list gates everyone the moment it has one member, so listing the
      // outsider is enough to shut the holder out.
      const outsiderEntry = depositUserPda(PROGRAM_ID, f.pdas.vault, f.outsider.publicKey);
      const holderEntry = depositUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey);
      await mustSucceed(
        [ix("set_deposit_user_list", withAccounts(f, { entry: outsiderEntry, signer: f.operator.publicKey }),
          args(pubkey(f.outsider.publicKey), bool(true)))],
        [f.operator],
      );
      try {
        await mustFail(
          E.depositNotAllowed,
          [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))],
          [f.holder],
        );
        await mustSucceed(
          [ix("set_deposit_user_list", withAccounts(f, { entry: holderEntry, signer: f.operator.publicKey }),
            args(pubkey(f.holder.publicKey), bool(true)))],
          [f.operator],
        );
        const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
        await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))], [f.holder]);
        assert.equal(
          await tokenBalance(f.pdas.vaultCollateral), custodyBefore + 1_000_000n,
          "a listed depositor's collateral reaches custody",
        );
        await mustSucceed(
          [ix("set_deposit_user_list", withAccounts(f, { entry: holderEntry, signer: f.operator.publicKey }),
            args(pubkey(f.holder.publicKey), bool(false)))],
          [f.operator],
        );
      } finally {
        await mustSucceed(
          [ix("set_deposit_user_list", withAccounts(f, { entry: outsiderEntry, signer: f.operator.publicKey }),
            args(pubkey(f.outsider.publicKey), bool(false)))],
          [f.operator],
        );
      }
    });

    it("gates a redemption on the withdrawal user list", async () => {
      const outsiderEntry = withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.outsider.publicKey);
      const holderEntry = withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey);
      await mustSucceed(
        [ix("set_withdrawal_user_list", withAccounts(f, { entry: outsiderEntry, signer: f.operator.publicKey }),
          args(pubkey(f.outsider.publicKey), bool(true)))],
        [f.operator],
      );
      try {
        await mustFail(E.withdrawalNotAllowed, [redeemIx(f, 1_000_000n, await nextRequest(f))], [f.holder]);
        await mustSucceed(
          [ix("set_withdrawal_user_list", withAccounts(f, { entry: holderEntry, signer: f.operator.publicKey }),
            args(pubkey(f.holder.publicKey), bool(true)))],
          [f.operator],
        );
        const request = await nextRequest(f);
        await mustSucceed([redeemIx(f, 1_000_000n, request)], [f.holder]);
        const holderBefore = await tokenBalance(f.holderCollateral);
        const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
        await mustSucceed([processListedIx(f, request)], [f.operator]);
        const paid = (await tokenBalance(f.holderCollateral)) - holderBefore;
        assert.equal(paid > 0n, true, "a listed owner is paid out");
        assert.equal(
          custodyBefore - (await tokenBalance(f.pdas.vaultCollateral)), paid,
          "and the payout came out of custody",
        );
        await mustSucceed(
          [ix("set_withdrawal_user_list", withAccounts(f, { entry: holderEntry, signer: f.operator.publicKey }),
            args(pubkey(f.holder.publicKey), bool(false)))],
          [f.operator],
        );
      } finally {
        await mustSucceed(
          [ix("set_withdrawal_user_list", withAccounts(f, { entry: outsiderEntry, signer: f.operator.publicKey }),
            args(pubkey(f.outsider.publicKey), bool(false)))],
          [f.operator],
        );
      }
    });
  });

  describe("the sub-account round trip", () => {
    const moved = 5_000_000n;

    it("goes out to a registered sub-account", async () => {
      await mustSucceed(
        [ix("set_sub_account", accountsOf(f), args(pubkey(subAccount.publicKey), bool(true)))],
        [f.wallet],
      );

      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const signature = await mustSucceed(
        [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral }),
          args(pubkey(subAccount.publicKey), u64(moved)))],
        [f.operator],
      );

      assert.equal(await tokenBalance(subCollateral), moved, "the sub-account received it");
      assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore - moved);
      const { previous, current } = await balancesIn(
        signature, "VaultWithdrawalWithoutRedeemingSharesEvent", MOVE_OFFSET,
      );
      assert.equal(previous, custodyBefore);
      assert.equal(current, custodyBefore - moved, "new_balance is custody AFTER the payout");
    });

    it("comes back under the sub-account's own signature, with no program instruction", async () => {
      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const supplyBefore = (await connection.getTokenSupply(f.shareMint)).value.amount;

      await mustSucceed(
        [transferChecked(subCollateral, f.collateralMint, f.pdas.vaultCollateral,
          subAccount.publicKey, moved, f.decimals, TOKEN_2022_PROGRAM_ID)],
        [f.wallet, subAccount],
      );

      assert.equal(
        await tokenBalance(f.pdas.vaultCollateral), custodyBefore + moved,
        "the transfer alone restored the balance",
      );
      assert.equal(await tokenBalance(subCollateral), 0n);
      assert.equal((await connection.getTokenSupply(f.shareMint)).value.amount, supplyBefore, "no shares minted");

      await mustSucceed(
        [ix("set_sub_account", accountsOf(f), args(pubkey(subAccount.publicKey), bool(false)))],
        [f.wallet],
      );
    });
  });

  describe("a donation straight into custody", () => {
    it("is spendable liquidity, and moves no one's claim", async () => {
      const donation = 7_000_000n;
      const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
      const tvlBefore = await simulateU64(ix("total_assets", accountsOf(f)), f.holder);

      await mustSucceed(
        [mintToChecked(f.collateralMint, f.pdas.vaultCollateral, f.wallet.publicKey, donation, f.decimals,
          TOKEN_2022_PROGRAM_ID)],
        [f.wallet],
      );

      assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore + donation, "the donation lands");
      assert.equal(
        await simulateU64(ix("total_assets", accountsOf(f)), f.holder), tvlBefore,
        "TVL is supply over rate, so a donation does not reprice a share",
      );

      await mustSucceed(
        [ix("set_sub_account", accountsOf(f), args(pubkey(subAccount.publicKey), bool(true)))],
        [f.wallet],
      );
      const everything = custodyBefore + donation;
      await mustSucceed(
        [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral }),
          args(pubkey(subAccount.publicKey), u64(everything)))],
        [f.operator],
      );
      assert.equal(await tokenBalance(subCollateral), everything, "the donation was spendable too");
      assert.equal(await tokenBalance(f.pdas.vaultCollateral), 0n, "custody is empty");

      await mustSucceed(
        [transferChecked(subCollateral, f.collateralMint, f.pdas.vaultCollateral,
          subAccount.publicKey, everything, f.decimals, TOKEN_2022_PROGRAM_ID)],
        [f.wallet, subAccount],
      );
      assert.equal(await tokenBalance(f.pdas.vaultCollateral), everything, "and comes back the same way");
    });
  });
});

/**
 * The fee payout on Token-2022 collateral, which needs a vault that charges
 * one: the shared fixture runs at `fee_percentage = 0`, so `collect_platform_fee`
 * has nothing to collect and its transfer never runs.
 */
describe("the platform fee on Token-2022 collateral", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(t22); });

  it("accrues through the operator and pays the recipient out of custody", async () => {
    // MAX_FEE_PERCENTAGE, so one second of a ~500M TVL clears one base unit.
    // The setter prices the closing zero-rate window and starts the clock.
    await mustSucceed([ix("update_vault_fee_percentage", accountsOf(f), u64(100_000_000n))], [f.wallet]);
    await new Promise((r) => setTimeout(r, 3_000));

    const charge = await mustSucceed(
      [ix("charge_accrued_platform_fees_by_operator", accountsOf(f))], [f.operator],
    );
    const charged = await eventsOf(charge, "VaultPlatformFeeChargedEvent");
    assert.equal(charged.length, 1, `expected one VaultPlatformFeeChargedEvent, got ${charged.length}`);
    const accrued = charged[0]!.readBigUInt64LE(40);
    assert.equal(accrued > 0n, true, "the operator's charge must accrue something to collect");

    const config = await fetchProtocolConfig(connection, PROGRAM_ID);
    assert.notEqual(config, null, "the protocol config must exist");
    const recipientCollateral = associatedTokenAddress(
      config!.platformFeeRecipient, f.collateralMint, TOKEN_2022_PROGRAM_ID,
    );
    await mustSucceed(
      [createAta(f.wallet.publicKey, config!.platformFeeRecipient, f.collateralMint, TOKEN_2022_PROGRAM_ID)],
      [f.wallet],
    );

    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    const recipientBefore = await tokenBalance(recipientCollateral);
    const signature = await mustSucceed(
      [ix("collect_platform_fee", withAccounts(f, { fee_recipient_collateral: recipientCollateral }))],
      [f.operator],
    );
    const custodyAfter = await tokenBalance(f.pdas.vaultCollateral);

    // ProtocolFeeCollectedEvent: vault_id, collected_fee, current_vault_balance, ...
    const bodies = await eventsOf(signature, "ProtocolFeeCollectedEvent");
    assert.equal(bodies.length, 1, `expected one ProtocolFeeCollectedEvent, got ${bodies.length}`);
    const collected = bodies[0]!.readBigUInt64LE(32);
    const reported = bodies[0]!.readBigUInt64LE(40);
    assert.equal(collected >= accrued, true, "at least what the operator's charge had already accrued");
    assert.equal(
      (await tokenBalance(recipientCollateral)) - recipientBefore, collected,
      "the recipient received exactly the collected fee",
    );
    assert.equal(custodyBefore - custodyAfter, collected, "and custody fell by exactly that");
    assert.equal(reported, custodyAfter, "current_vault_balance is custody AFTER the transfer");
  });
});
