/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Permissioned vaults against a real validator: freezing, thawing, seizing,
 * and the way all three interact with the withdrawal queue and the pauses.
 *
 * The unit tests in `permissioned.rs` cover the pure predicates. Everything
 * here needs a token program to answer - whether a frozen account can receive,
 * what a permanent delegate may do, which signer a gate admits - so none of it
 * can be asserted without actually sending the transaction.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import {
  E, NO_DESTINATION, PROGRAM_ID, accountsOf, cancelIx, connection, createAta, freezeIx, isFrozen,
  mustFail, mustSucceed, nextRequest, pendingSequence, processIx, processManyIx,
  protocolPauseIx, redeemIx, seizeIx, setupPermissionedVault, simulateUnits,
  tokenBalance, vaultOpIx, type Fixture,
} from "./harness";
import {
  MAX_REQUESTS_PER_BATCH, SETTLEMENT_COMPUTE_UNITS, T22_MINT_LEN_WITH_DELEGATE,
  associatedTokenAddress, decodeMint,
  permanentDelegateOf,
} from "../scripts/common";
import { buildIx, u64 } from "./idl";
import { decodeVault, decodeVaultAccount } from "../scripts/vault";

/** The share mint's supply, to prove a transfer leaves it alone. */
async function shareSupply(f: Fixture): Promise<bigint> {
  const info = await connection.getAccountInfo(f.shareMint);
  return decodeMint(info!.data).supply;
}

/** The outsider's share account, created on first use. */
async function outsiderShares(f: Fixture): Promise<PublicKey> {
  const ata = associatedTokenAddress(f.outsider.publicKey, f.shareMint, f.shareTokenProgram);
  if ((await connection.getAccountInfo(ata)) === null) {
    await mustSucceed(
      [createAta(f.wallet.publicKey, f.outsider.publicKey, f.shareMint, f.shareTokenProgram)],
      [f.wallet],
    );
  }
  return ata;
}

const paused = (v: boolean): Buffer => Buffer.from([v ? 1 : 0]);
const pauseOperation = (operation: string, value: boolean): Buffer => {
  const body = Buffer.from(operation, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body, Buffer.from([value ? 1 : 0])]);
};

describe("permissioned vaults", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => {
    f = await setupPermissionedVault();
  });

  describe("who may freeze and thaw", () => {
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

    it("the admin thaws what the guardian froze, and the reverse", async () => {
      await mustSucceed([freezeIx(f, f.guardian.publicKey, true, f.holderShares)], [f.guardian]);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
      assert.equal(await isFrozen(f.holderShares), false);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustSucceed([freezeIx(f, f.guardian.publicKey, false, f.holderShares)], [f.guardian]);
      assert.equal(await isFrozen(f.holderShares), false);
    });

    it("the operator, the rate manager and an outsider may not", async () => {
      await mustFail(E.invalidPermission, [freezeIx(f, f.operator.publicKey, true, f.holderShares)], [f.operator]);
      await mustFail(E.invalidPermission, [freezeIx(f, f.rateManager.publicKey, true, f.holderShares)], [f.rateManager]);
      await mustFail(E.invalidPermission, [freezeIx(f, f.outsider.publicKey, true, f.holderShares)], [f.outsider]);
      assert.equal(await isFrozen(f.holderShares), false);
    });

    it("refuses a second freeze in the same state", async () => {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustFail(E.invalidStatus, [freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });
  });

  // `permanentDelegateOf` is what the scripts use to decide whether a vault
  // can seize at all, and it walks the Token-2022 TLV area by hand. The
  // program's own `permanent_delegate` is the authority on the answer, so the
  // check is: the parser agrees with what the program does about this mint.
  describe("reading the permanent delegate off a mint", () => {
    it("finds the vault on the fixture's Token-2022 share mint", async () => {
      const mint = await connection.getAccountInfo(f.shareMint);
      assert.equal(mint!.data.length, T22_MINT_LEN_WITH_DELEGATE, "the mint carries one extension");
      const delegate = permanentDelegateOf(mint!.data, mint!.owner);
      assert.notEqual(delegate, null, "the extension must be found");
      assert.equal(delegate!.equals(f.pdas.vault), true, "and it must be the vault PDA");
    });

    it("agrees with the program, which lets this vault seize", async () => {
      const before = await tokenBalance(f.holderShares);
      await mustSucceed(
        [seizeIx(f, f.wallet.publicKey, 1_000n, true, f.holderShares, NO_DESTINATION)],
        [f.wallet],
      );
      assert.equal(await tokenBalance(f.holderShares), before - 1_000n);
    });
  });

  describe("who may seize", () => {
    it("only the vault admin", async () => {
      for (const who of [f.guardian, f.operator, f.holder, f.outsider]) {
        await mustFail(
          E.invalidPermission,
          [seizeIx(f, who.publicKey, 1_000_000n, true, f.holderShares, NO_DESTINATION)],
          [who],
        );
      }
      const before = await tokenBalance(f.holderShares);
      await mustSucceed([seizeIx(f, f.wallet.publicKey, 1_000_000n, true, f.holderShares, NO_DESTINATION)], [f.wallet]);
      assert.equal(await tokenBalance(f.holderShares), before - 1_000_000n);
    });

    // Seizing to a destination is half the instruction and every other
    // `burn: false` case here expects a refusal, so without these the
    // transfer CPI is never run successfully: a wrong authority, wrong
    // decimals or swapped accounts in it would ship green.
    it("transfers to a valid destination, moving shares without touching supply", async () => {
      const destination = await outsiderShares(f);
      const sourceBefore = await tokenBalance(f.holderShares);
      const destBefore = await tokenBalance(destination);
      const supplyBefore = await shareSupply(f);

      await mustSucceed(
        [seizeIx(f, f.wallet.publicKey, 3_000_000n, false, f.holderShares, destination)],
        [f.wallet],
      );

      assert.equal(await tokenBalance(f.holderShares), sourceBefore - 3_000_000n, "source pays");
      assert.equal(await tokenBalance(destination), destBefore + 3_000_000n, "destination receives");
      assert.equal(await shareSupply(f), supplyBefore, "a transfer must not move the supply");
    });

    it("transfers out of a FROZEN source and leaves it frozen", async () => {
      const destination = await outsiderShares(f);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      const sourceBefore = await tokenBalance(f.holderShares);
      const destBefore = await tokenBalance(destination);
      const supplyBefore = await shareSupply(f);

      await mustSucceed(
        [seizeIx(f, f.wallet.publicKey, 1_000_000n, false, f.holderShares, destination)],
        [f.wallet],
      );

      assert.equal(await tokenBalance(f.holderShares), sourceBefore - 1_000_000n, "source pays");
      assert.equal(await tokenBalance(destination), destBefore + 1_000_000n, "destination receives");
      assert.equal(await shareSupply(f), supplyBefore, "a transfer must not move the supply");
      assert.equal(await isFrozen(f.holderShares), true, "the source ends frozen again");
      assert.equal(await isFrozen(destination), false, "the destination is left alone");

      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });

    it("rejects a zero amount", async () => {
      await mustFail(E.invalidAmount, [seizeIx(f, f.wallet.publicKey, 0n, true, f.holderShares, NO_DESTINATION)], [f.wallet]);
    });

    it("thaws, acts and leaves a sanctioned holder frozen again", async () => {
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
      const before = await tokenBalance(f.holderShares);
      await mustSucceed([seizeIx(f, f.wallet.publicKey, 2_000_000n, true, f.holderShares, NO_DESTINATION)], [f.wallet]);
      assert.equal(await tokenBalance(f.holderShares), before - 2_000_000n);
      assert.equal(await isFrozen(f.holderShares), true, "the holder must end the instruction frozen");
      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });
  });

  describe("the share escrow is out of reach", () => {
    it("cannot be frozen through either entry point", async () => {
      await mustFail(E.invalidAccount, [freezeIx(f, f.wallet.publicKey, true, f.pdas.vaultPendingShares)], [f.wallet]);
      await mustFail(E.invalidAccount, [freezeIx(f, f.guardian.publicKey, true, f.pdas.vaultPendingShares)], [f.guardian]);
    });

    it("cannot be seized from", async () => {
      await mustFail(
        E.invalidAccount,
        [seizeIx(f, f.wallet.publicKey, 1n, true, f.pdas.vaultPendingShares, NO_DESTINATION)],
        [f.wallet],
      );
    });

    // Settlement burns exactly `request.shares` against `pending_shares_to_burn`,
    // never the escrow balance, so shares parked here could never leave.
    it("cannot be a seizure destination", async () => {
      await mustFail(
        E.invalidAccount,
        [seizeIx(f, f.wallet.publicKey, 1n, false, f.holderShares, f.pdas.vaultPendingShares)],
        [f.wallet],
      );
    });

    // Anchor rejects the duplicate `mut` account before the handler's own
    // guard is reached, so the code is Anchor's rather than the program's.
    it("rejects a seizure whose destination is its source", async () => {
      await mustFail(
        E.anchorDuplicateMutable,
        [seizeIx(f, f.wallet.publicKey, 1n, false, f.holderShares, f.holderShares)],
        [f.wallet],
      );
    });
  });

  // A pause and a freeze are both containment, so one must not disable the
  // other. Seizing moves value, so it respects both pauses.
  describe("pauses reach seizing but not freezing", () => {
    it("freeze and thaw survive a protocol pause, seizing does not", async () => {
      await mustSucceed([protocolPauseIx(f, f.guardian.publicKey, true)], [f.guardian]);
      try {
        await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
        await mustSucceed([freezeIx(f, f.guardian.publicKey, false, f.holderShares)], [f.guardian]);
        await mustFail(
          E.protocolPaused,
          [seizeIx(f, f.wallet.publicKey, 1n, true, f.holderShares, NO_DESTINATION)],
          [f.wallet],
        );
      } finally {
        await mustSucceed([protocolPauseIx(f, f.guardian.publicKey, false)], [f.guardian]);
      }
    });

    it("freeze and thaw survive a vault pause, seizing does not", async () => {
      await mustSucceed(
        [vaultOpIx(f, "guardian_set_vault_paused_status", f.guardian.publicKey, pauseOperation("privileged_operations", true))],
        [f.guardian],
      );
      try {
        await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);
        await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
        await mustFail(
          E.vaultPaused,
          [seizeIx(f, f.wallet.publicKey, 1n, true, f.holderShares, NO_DESTINATION)],
          [f.wallet],
        );
      } finally {
        await mustSucceed(
          [vaultOpIx(f, "guardian_set_vault_paused_status", f.guardian.publicKey, pauseOperation("privileged_operations", false))],
          [f.guardian],
        );
      }
    });
  });

  // The regression this suite exists for. Settlement's skip branch returns the
  // escrowed shares to the owner's own account, and a frozen account cannot
  // RECEIVE either, so without the thaw/return/refreeze the whole batch aborts
  // with `AccountFrozen` and the request stuck at the head of the queue.
  describe("a frozen holder in the withdrawal queue", () => {
    it("can still cancel, and settlement returns their shares without wedging", async () => {
      const request = await nextRequest(f);
      await mustSucceed([redeemIx(f, 100_000_000n, request)], [f.holder]);
      const escrowed = await tokenBalance(f.pdas.vaultPendingShares);
      assert.equal(escrowed >= 100_000_000n, true, "shares must have moved into escrow");

      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);

      // Reachable by the holder themselves: cancelling touches no token account.
      await mustSucceed([cancelIx(f, await pendingSequence(f))], [f.holder]);

      const sharesBefore = await tokenBalance(f.holderShares);
      await mustSucceed([processIx(f, 1n, request)], [f.operator]);

      assert.equal(await tokenBalance(f.holderShares), sharesBefore + 100_000_000n, "shares must come back");
      assert.equal(await isFrozen(f.holderShares), true, "the holder must still be frozen afterwards");
      assert.equal(await tokenBalance(f.pdas.vaultPendingShares), escrowed - 100_000_000n, "escrow must drain");

      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });

    // A frozen skip must not take down the requests queued behind it, and the
    // extra thaw/refreeze CPIs must not push a full batch over the limit.
    it("a frozen skip ahead of a payable request settles both, within budget", async () => {
      const first = await nextRequest(f);
      await mustSucceed([redeemIx(f, 10_000_000n, first)], [f.holder]);
      const firstSeq = await pendingSequence(f);
      const second = await nextRequest(f);
      await mustSucceed([redeemIx(f, 10_000_000n, second)], [f.holder]);

      // Cancel the HEAD so it takes the skip leg, and freeze the holder so
      // that leg has to thaw and refreeze to return the shares.
      await mustSucceed([cancelIx(f, firstSeq)], [f.holder]);
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);

      const sharesBefore = await tokenBalance(f.holderShares);
      const collateralBefore = await tokenBalance(f.holderCollateral);

      const batch = processManyIx(f, [first, second]);
      const units = await simulateUnits([batch], f.operator);
      await mustSucceed([batch], [f.operator]);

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
      assert.equal(units < 200_000, true, `a two-request batch with a frozen skip burned ${units} CU`);

      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });

    // The worst case for the thaw/refreeze: a FULL batch where every slot is a
    // frozen skip, reachable because one account may hold
    // MAX_PENDING_REQUESTS_PER_ACCOUNT requests, which is more than a batch
    // takes. Each skip adds two CPIs over the old code.
    it("a FULL batch of frozen skips fits the budget the settlement script asks for", async () => {
      const requests: PublicKey[] = [];
      const sequences: bigint[] = [];
      for (let i = 0; i < MAX_REQUESTS_PER_BATCH; i++) {
        const request = await nextRequest(f);
        await mustSucceed([redeemIx(f, 1_000_000n, request)], [f.holder]);
        requests.push(request);
        const info = await connection.getAccountInfo(f.holderAccount);
        const pending = decodeVaultAccount(info!.data).pendingWithdrawalRequests;
        sequences.push(pending[pending.length - 1]!.sequenceNumber);
      }
      for (const sequence of sequences) {
        await mustSucceed([cancelIx(f, sequence)], [f.holder]);
      }
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, f.holderShares)], [f.wallet]);

      const sharesBefore = await tokenBalance(f.holderShares);
      const batch = processManyIx(f, requests);
      const budgeted = [ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLEMENT_COMPUTE_UNITS }), batch];

      // What the batch actually costs, measured rather than assumed. Only
      // the upper bound belongs here: a frozen batch is not the heaviest one,
      // and settle-heap.test.ts holds the case that justifies asking for more
      // than the default.
      const units = await simulateUnits(budgeted, f.operator);
      assert.equal(
        units <= SETTLEMENT_COMPUTE_UNITS,
        true,
        `a full batch of frozen skips burned ${units} CU against the ${SETTLEMENT_COMPUTE_UNITS} the script requests`,
      );

      // With the budget the shipped settlement script asks for, it lands.
      await mustSucceed(budgeted, [f.operator]);

      assert.equal(
        await tokenBalance(f.holderShares),
        sharesBefore + 1_000_000n * BigInt(MAX_REQUESTS_PER_BATCH),
        "every skip returned its shares",
      );
      assert.equal(await isFrozen(f.holderShares), true);

      await mustSucceed([freezeIx(f, f.wallet.publicKey, false, f.holderShares)], [f.wallet]);
    });
  });

  /**
   * A burn-seize must charge the elapsed fee window at the supply that was
   * live DURING it, not at what is left afterwards.
   *
   * Read this as a property test, not a regression guard, and the distinction
   * is worth knowing. `ctx.accounts.share_mint` is deserialized once at
   * instruction entry and a CPI does not refresh it - `deposit.rs` has to call
   * `share_mint.reload()` by hand after minting for exactly this reason - so
   * `seize_shares` reads the pre-burn supply wherever in the handler it looks.
   * Moving `charge_accrued_platform_fees` below the burn therefore changes
   * nothing today, and this test passes either way. Verified by doing it.
   *
   * Settling before the burn is kept because it is correct by construction
   * rather than by accident: the moment anyone adds a `reload()`, the ordering
   * starts to matter and the local is already right. What this test pins is
   * the OUTCOME - that the window is priced at the pre-burn supply - which is
   * what an integrator reading `fee.accrued` depends on.
   */
  describe("a burn-seize charges the fee window at the pre-burn supply", () => {
    const FEE_DENOMINATOR = 31_536_000_000_000_000_000n;
    const BASE = 1_000_000_000n;

    it("prices the elapsed window at the supply that was live during it", async () => {
      const ix = (name: string, data?: Buffer) =>
        buildIx(name, { programId: PROGRAM_ID, accounts: accountsOf(f), args: data });
      const state = async () => decodeVault((await connection.getAccountInfo(f.pdas.vault))!.data);

      await mustSucceed([ix("update_vault_fee_percentage", u64(100_000_000n))], [f.wallet]); // 10%
      await mustSucceed([ix("charge_accrued_platform_fees_by_operator", Buffer.alloc(0))], [f.operator]);

      const before = await state();
      const supplyBefore = BigInt((await connection.getTokenSupply(f.shareMint)).value.amount);
      const seized = supplyBefore / 2n;

      await new Promise((r) => setTimeout(r, 2_000));
      await mustSucceed([seizeIx(f, f.wallet.publicKey, seized, true, f.holderShares, NO_DESTINATION)], [f.wallet]);

      const after = await state();
      const elapsed = after.feeLastChargedAt - before.feeLastChargedAt;
      assert.equal(elapsed > 0n, true, "the seizure must have settled the window");

      const charged = after.feeAccrued - before.feeAccrued;
      const fee = (supply: bigint) => {
        const tvl = (supply * BASE) / after.rate;
        const net = tvl > before.feeAccrued ? tvl - before.feeAccrued : 0n;
        return (net * 100_000_000n * elapsed) / FEE_DENOMINATOR;
      };
      const settleFirst = fee(supplyBefore);
      const burnFirst = fee(supplyBefore - seized);

      assert.equal(settleFirst > burnFirst, true, "the two orderings must be distinguishable");
      const drift = charged > settleFirst ? charged - settleFirst : settleFirst - charged;
      assert.equal(drift <= 2n, true, `charged ${charged}, pre-burn ${settleFirst}, post-burn ${burnFirst}`);

      await mustSucceed([ix("update_vault_fee_percentage", u64(0n))], [f.wallet]);
    });
  });
});

describe("guardian-only vault controls", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => {
    f = await setupPermissionedVault();
  });

  it("blacklisting is the guardian's alone", async () => {
    const victim = new PublicKey(f.outsider.publicKey);
    const args = Buffer.concat([victim.toBuffer(), Buffer.from([1])]);
    await mustSucceed([vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args)], [f.guardian]);
    await mustFail(E.unauthorized, [vaultOpIx(f, "guardian_set_blacklisted_account", f.operator.publicKey, args)], [f.operator]);
    await mustFail(E.unauthorized, [vaultOpIx(f, "guardian_set_blacklisted_account", f.wallet.publicKey, args)], [f.wallet]);
    await mustSucceed(
      [vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, Buffer.concat([victim.toBuffer(), Buffer.from([0])]))],
      [f.guardian],
    );
  });

  it("the protocol pause is the guardian's alone, and they can lift it", async () => {
    // The admin path is gone entirely, so the admin's signature is simply not
    // the guardian's. It takes a bool rather than being one-way, so the
    // guardian can undo their own pause; if the key is lost, the protocol
    // admin rotates it with `set_guardian` to get the capability back.
    await mustFail(E.unauthorized, [protocolPauseIx(f, f.wallet.publicKey, true)], [f.wallet]);
    await mustFail(E.unauthorized, [protocolPauseIx(f, f.operator.publicKey, true)], [f.operator]);
    await mustSucceed([protocolPauseIx(f, f.guardian.publicKey, true)], [f.guardian]);
    await mustSucceed([protocolPauseIx(f, f.guardian.publicKey, false)], [f.guardian]);
  });

  it("the whole-vault pause is the guardian's alone", async () => {
    await mustFail(E.unauthorized, [vaultOpIx(f, "set_vault_paused_status", f.wallet.publicKey, paused(true))], [f.wallet]);
    await mustFail(E.unauthorized, [vaultOpIx(f, "set_vault_paused_status", f.operator.publicKey, paused(true))], [f.operator]);
    await mustSucceed([vaultOpIx(f, "set_vault_paused_status", f.guardian.publicKey, paused(true))], [f.guardian]);
    await mustSucceed([vaultOpIx(f, "set_vault_paused_status", f.guardian.publicKey, paused(false))], [f.guardian]);
  });
});
