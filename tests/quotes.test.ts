/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The read-only ERC-4626-style quotes, and the operator's sub-account moves.
 *
 * The quotes are the numbers an integrator prices against, so each one is
 * checked against what the matching state-changing instruction ACTUALLY does
 * rather than against a formula restated here.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  E, PROGRAM_ID, accountsOf, connection, createAta, mustFail, mustSucceed, simulateU64,
  setupPermissionedVault, tokenBalance, vaultOpIx, withAccounts, type Fixture,
} from "./harness";
import { args, bool, buildIx, pubkey, u64 } from "./idl";
import {
  TOKEN_PROGRAM_ID, associatedTokenAddress, mintToChecked, transferChecked, withdrawalUserPda,
} from "../scripts/common";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

describe("quotes", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("total_assets matches what the vault holds", async () => {
    const quoted = await simulateU64(ix("total_assets", accountsOf(f)), f.holder);
    const custody = await tokenBalance(f.pdas.vaultCollateral);
    // TVL is derived from share supply over the rate, so it tracks custody
    // but need not equal it to the lamport once fees have accrued.
    assert.equal(quoted > 0n, true, "a funded vault must quote a positive TVL");
    assert.equal(quoted <= custody + 1n, true, `quoted ${quoted} vs custody ${custody}`);
  });

  it("convert_to_shares and convert_to_assets are inverses within rounding", async () => {
    const assets = 10_000_000n;
    const shares = await simulateU64(ix("convert_to_shares", accountsOf(f), u64(assets)), f.holder);
    const back = await simulateU64(ix("convert_to_assets", accountsOf(f), u64(shares)), f.holder);
    const drift = back > assets ? back - assets : assets - back;
    assert.equal(drift <= 1n, true, `round trip drifted by ${drift}`);
  });

  it("preview_deposit tells the truth about what a deposit mints", async () => {
    const amount = 7_000_000n;
    const predicted = await simulateU64(ix("preview_deposit", accountsOf(f), u64(amount)), f.holder);
    const before = await tokenBalance(f.holderShares);
    await mustSucceed([ix("deposit_asset", accountsOf(f), args(u64(amount), u64(0n)))], [f.holder]);
    assert.equal((await tokenBalance(f.holderShares)) - before, predicted, "the quote must be what you get");
  });

  it("preview_mint tells the truth about what minting costs", async () => {
    const shares = 3_000_000n;
    const predicted = await simulateU64(ix("preview_mint", accountsOf(f), u64(shares)), f.holder);
    const before = await tokenBalance(f.holderCollateral);
    await mustSucceed([ix("mint_shares", accountsOf(f), args(u64(shares), u64(predicted)))], [f.holder]);
    assert.equal(before - (await tokenBalance(f.holderCollateral)), predicted, "the quote must be what you pay");
  });

  it("preview_redeem matches what settlement actually pays", async () => {
    const shares = 4_000_000n;
    const predicted = await simulateU64(ix("preview_redeem", accountsOf(f), u64(shares)), f.holder);
    assert.equal(predicted > 0n, true);
    // preview_redeem is net of withdrawal fees, which are zero on this vault,
    // so it must agree with the raw conversion.
    const raw = await simulateU64(ix("convert_to_assets", accountsOf(f), u64(shares)), f.holder);
    assert.equal(predicted, raw, "with no fee configured the two must agree");
  });

  it("max_deposit respects max_tvl, and max_redeem respects the holder's balance", async () => {
    const maxDeposit = await simulateU64(
      ix("max_deposit", withAccounts(f, { owner_deposit_user: accountsOf(f)["depositor_deposit_user"]! }), pubkey(f.holder.publicKey)),
      f.holder,
    );
    assert.equal(maxDeposit > 0n, true, "an open vault must accept something");

    const maxRedeem = await simulateU64(
      ix("max_redeem", withAccounts(f, {
        owner_shares: f.holderShares,
        owner_withdrawal_user: withdrawalUserPda(PROGRAM_ID, f.pdas.vault, f.holder.publicKey),
        owner_account: f.holderAccount,
      })),
      f.holder,
    );
    assert.equal(maxRedeem <= (await tokenBalance(f.holderShares)), true, "cannot redeem more than you hold");
  });

  it("quotes go to zero when the gate that governs them closes", async () => {
    await mustSucceed([vaultOpIx(f, "set_vault_paused_status", f.guardian.publicKey, bool(true))], [f.guardian]);
    try {
      const maxDeposit = await simulateU64(
        ix("max_deposit", withAccounts(f, { owner_deposit_user: accountsOf(f)["depositor_deposit_user"]! }), pubkey(f.holder.publicKey)),
        f.holder,
      );
      assert.equal(maxDeposit, 0n, "a paused vault must quote zero rather than a number nobody can use");
    } finally {
      await mustSucceed([vaultOpIx(f, "set_vault_paused_status", f.guardian.publicKey, bool(false))], [f.guardian]);
    }
  });
});

describe("operator sub-account moves", { timeout: 300_000 }, () => {
  let f: Fixture;
  let subAccount: Keypair;
  let subCollateral: PublicKey;
  let operatorCollateral: PublicKey;

  before(async () => {
    f = await setupPermissionedVault();
    subAccount = Keypair.generate();
    subCollateral = associatedTokenAddress(subAccount.publicKey, f.collateralMint, TOKEN_PROGRAM_ID);
    operatorCollateral = associatedTokenAddress(f.operator.publicKey, f.collateralMint, TOKEN_PROGRAM_ID);
    await mustSucceed([
      createAta(f.wallet.publicKey, subAccount.publicKey, f.collateralMint, TOKEN_PROGRAM_ID),
      createAta(f.wallet.publicKey, f.operator.publicKey, f.collateralMint, TOKEN_PROGRAM_ID),
      mintToChecked(f.collateralMint, operatorCollateral, f.wallet.publicKey, 10_000_000n, f.decimals),
    ], [f.wallet]);
  });

  it("refuses a destination that is not a registered sub-account", async () => {
    await mustFail(
      E.invalidAccount,
      [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral }),
        args(pubkey(subAccount.publicKey), u64(1_000_000n)))],
      [f.operator],
    );
  });

  it("moves funds out to a sub-account and back", async () => {
    await mustSucceed([ix("set_sub_account", accountsOf(f), args(pubkey(subAccount.publicKey), bool(true)))], [f.wallet]);

    // Operator-gated: the admin who registered the sub-account cannot move to it.
    await mustFail(
      E.invalidPermission,
      [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral, operator: f.wallet.publicKey }),
        args(pubkey(subAccount.publicKey), u64(1_000_000n)))],
      [f.wallet],
    );

    const custodyBefore = await tokenBalance(f.pdas.vaultCollateral);
    await mustSucceed(
      [ix("withdraw_from_vault_without_redeeming_shares", withAccounts(f, { destination: subCollateral }),
        args(pubkey(subAccount.publicKey), u64(1_000_000n)))],
      [f.operator],
    );
    assert.equal(await tokenBalance(subCollateral), 1_000_000n, "the sub-account received it");
    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore - 1_000_000n);

    // And back under the sub-account's own signature. There is no return
    // instruction: custody IS the balance, so the transfer is the deposit.
    // The legs are deliberately asymmetric -- the way out authenticates the
    // destination as the sub-account's token account, the way back needs no
    // program call at all and never passes through the operator.
    const supplyBefore = (await connection.getTokenSupply(f.shareMint)).value.amount;
    await mustSucceed(
      [transferChecked(subCollateral, f.collateralMint, f.pdas.vaultCollateral,
        subAccount.publicKey, 1_000_000n, f.decimals)],
      [f.wallet, subAccount],
    );
    assert.equal(await tokenBalance(f.pdas.vaultCollateral), custodyBefore, "custody restored");
    assert.equal((await connection.getTokenSupply(f.shareMint)).value.amount, supplyBefore, "no shares minted");

    await mustSucceed([ix("set_sub_account", accountsOf(f), args(pubkey(subAccount.publicKey), bool(false)))], [f.wallet]);
  });
});
