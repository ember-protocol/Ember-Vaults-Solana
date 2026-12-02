/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * A permissioned vault whose SHARE mint lives on classic SPL Token.
 *
 * `create_vault` admits this on purpose: classic SPL has a freeze authority,
 * which is all `permissioned` strictly requires. What it has no concept of is
 * the permanent delegate, so the vault can freeze and thaw but can never
 * seize - `seize_shares` refuses with `PermanentDelegateMissing` rather than
 * doing something partial.
 *
 * `permissioned.test.ts` covers the same ground on Token-2022. This file is
 * the half of the surface that survives without the extension, asserted
 * against the other token program rather than assumed to behave the same:
 * every freeze here is a CPI into a DIFFERENT program than the one those
 * tests exercise, including the thaw/refreeze inside withdrawal settlement.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  E, NO_DESTINATION, PROGRAM_ID, accountsOf, cancelIx, connection, freezeIx, isFrozen,
  mustFail, mustSucceed, nextRequest, pendingSequence, processIx, processManyIx,
  redeemIx, seizeIx, setupPermissionedVault, tokenBalance, type Fixture,
} from "./harness";
import { TOKEN_PROGRAM_ID, permanentDelegateOf } from "../scripts/common";
import { args, buildIx, u64 } from "./idl";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

describe("permissioned vaults on classic SPL Token", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => {
    f = await setupPermissionedVault({ shareTokenProgram: TOKEN_PROGRAM_ID });
  });

  it("the share mint really is a classic SPL mint, and the vault took a deposit", async () => {
    const mint = await connection.getAccountInfo(f.shareMint);
    assert.notEqual(mint, null, "the share mint must exist");
    assert.equal(mint!.owner.equals(TOKEN_PROGRAM_ID), true, "the share mint must be on classic SPL Token");
    // No extension area at all, which is why there can be no delegate. The
    // scripts read exactly this to decide whether a vault can seize.
    assert.equal(mint!.data.length, 82, "a classic mint is exactly 82 bytes");
    assert.equal(permanentDelegateOf(mint!.data, mint!.owner), null, "a classic mint has no delegate");
    assert.equal((await tokenBalance(f.holderShares)) > 0n, true, "the fixture deposit must have minted shares");
  });

  describe("freeze and thaw", () => {
    it("the vault admin may", async () => {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      assert.equal(await isFrozen(f.holderShares), true);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
      assert.equal(await isFrozen(f.holderShares), false);
    });

    it("the guardian may, on the same instruction", async () => {
      await mustSucceed([freezeIx(f, f.guardian.publicKey, true, f.holderShares)], [f.guardian]);
      assert.equal(await isFrozen(f.holderShares), true);
      await mustSucceed([freezeIx(f, f.guardian.publicKey, false, f.holderShares)], [f.guardian]);
      assert.equal(await isFrozen(f.holderShares), false);
    });

    it("the operator and an outsider may not", async () => {
      await mustFail(E.invalidPermission, [freezeIx(f, f.operator.publicKey, true, f.holderShares)], [f.operator]);
      await mustFail(E.invalidPermission, [freezeIx(f, f.outsider.publicKey, true, f.holderShares)], [f.outsider]);
      assert.equal(await isFrozen(f.holderShares), false);
    });

    it("refuses the vault's own share escrow", async () => {
      await mustFail(
        E.invalidAccount,
        [freezeIx(f, f.wallet.publicKey, true, f.pdas.vaultPendingShares)],
        [f.wallet],
      );
    });

    it("refuses a second freeze in the same state", async () => {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustFail(E.invalidStatus, [freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });

    // The point of the whole feature: the freeze has to actually bite on this
    // token program too, not merely flip a byte the program then ignores.
    it("a frozen holder cannot receive newly minted shares", async () => {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustFail(
        E.accountFrozen,
        [ix("deposit_asset", accountsOf(f), args(u64(1_000_000n), u64(0n)))],
        [f.holder],
      );
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });
  });

  // The one capability classic SPL cannot provide. `create_vault` lets the
  // vault exist anyway, so the refusal has to come from `seize_shares` itself.
  describe("seizure is unavailable", () => {
    it("burning refuses with PermanentDelegateMissing", async () => {
      await mustFail(
        E.permanentDelegateMissing,
        [seizeIx(f, f.wallet.publicKey, 1_000_000n, true, f.holderShares, NO_DESTINATION)],
        [f.wallet],
      );
    });

    it("transferring refuses the same way, and moves nothing", async () => {
      const before = await tokenBalance(f.holderShares);
      await mustFail(
        E.permanentDelegateMissing,
        [seizeIx(f, f.wallet.publicKey, 1_000_000n, false, f.holderShares, f.pdas.vaultPendingShares)],
        [f.wallet],
      );
      assert.equal(await tokenBalance(f.holderShares), before, "a refused seizure must move nothing");
    });

    it("refuses even when the holder is frozen, which is when a delegate would be needed", async () => {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustFail(
        E.permanentDelegateMissing,
        [seizeIx(f, f.wallet.publicKey, 1_000_000n, true, f.holderShares, NO_DESTINATION)],
        [f.wallet],
      );
      assert.equal(await isFrozen(f.holderShares), true, "the refusal must leave the freeze alone");
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });
  });

  // Settlement's skip branch thaws, returns and refreezes. Those CPIs go to
  // whichever program owns the share mint, so the fix has to hold here too.
  describe("a frozen holder in the withdrawal queue", () => {
    it("settlement returns their shares without wedging, and leaves them frozen", async () => {
      const request = await nextRequest(f);
      await mustSucceed([redeemIx(f, 50_000_000n, request)], [f.holder]);
      const escrowed = await tokenBalance(f.pdas.vaultPendingShares);
      assert.equal(escrowed >= 50_000_000n, true, "shares must have moved into escrow");

      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustSucceed([cancelIx(f, await pendingSequence(f))], [f.holder]);

      const sharesBefore = await tokenBalance(f.holderShares);
      await mustSucceed([processIx(f, 1n, request)], [f.operator]);

      assert.equal(await tokenBalance(f.holderShares), sharesBefore + 50_000_000n, "shares must come back");
      assert.equal(await isFrozen(f.holderShares), true, "the holder must still be frozen afterwards");
      assert.equal(await tokenBalance(f.pdas.vaultPendingShares), escrowed - 50_000_000n, "escrow must drain");

      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });

    it("a frozen skip does not take down the payable request behind it", async () => {
      const first = await nextRequest(f);
      await mustSucceed([redeemIx(f, 10_000_000n, first)], [f.holder]);
      const firstSeq = await pendingSequence(f);
      const second = await nextRequest(f);
      await mustSucceed([redeemIx(f, 10_000_000n, second)], [f.holder]);

      await mustSucceed([cancelIx(f, firstSeq)], [f.holder]);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);

      const sharesBefore = await tokenBalance(f.holderShares);
      const collateralBefore = await tokenBalance(f.holderCollateral);

      await mustSucceed([processManyIx(f, [first, second])], [f.operator]);

      assert.equal(
        await tokenBalance(f.holderShares),
        sharesBefore + 10_000_000n,
        "the skipped request returns its shares and the payable one burns its own",
      );
      assert.equal(
        (await tokenBalance(f.holderCollateral)) > collateralBefore,
        true,
        "the request BEHIND the frozen skip is still paid",
      );
      assert.equal(await isFrozen(f.holderShares), true, "the holder is left frozen");

      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });
  });
});
