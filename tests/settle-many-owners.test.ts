/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * A full batch drawn from as many DIFFERENT owners as it has slots, each of
 * them holding a full account.
 *
 * Every other settlement test in this suite settles one owner's requests,
 * which is the cheap shape and not the honest one. `settle` deserializes the
 * owner's whole `VaultAccount` once per request, so one owner's account
 * SHRINKS as the batch walks it — the second request sees one fewer pending
 * entry than the first. Six different owners, each holding
 * `MAX_PENDING_REQUESTS_PER_ACCOUNT`, never shrink: every request in the
 * batch pays for a full account, and the batch also carries four distinct
 * accounts per owner instead of four shared ones.
 *
 * That shape does not fit a legacy transaction — `scripts/withdraw.ts` says
 * so and tells the operator to use an address lookup table — so this test
 * uses one. It is the only coverage of settlement over a v0 transaction.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import {
  AddressLookupTableProgram, ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey,
  SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import {
  PROGRAM_ID, ataFor, closeToTransfersIxs, connection, createAta, freezeIx,
  mustSucceed, setupPermissionedVault, tokenBalance, vaultOpIx, type Fixture,
} from "./harness";
import { args, bool, pubkey, str, u64 } from "./idl";
import {
  MAX_REQUESTS_PER_BATCH, SETTLEMENT_COMPUTE_UNITS, TOKEN_PROGRAM_ID, depositUserPda,
  eventCpiAccounts, instructionDiscriminator, mintToChecked, u64le, u128le,
  vaultAccountPda, withdrawalRequestPda, withdrawalUserPda,
} from "../scripts/common";
import { decodeVaultAccount } from "../scripts/vault";

const BATCH = MAX_REQUESTS_PER_BATCH;
const MAX_PENDING = 8;
const SHARES = 2_000_000n;
const MAX_BLACKLISTED = 64;
const MAX_FEE_EXEMPT = 64;
const MAX_SUB_ACCOUNTS = 16;
const MAX_NAME_LEN = 64;
const PER_TX = 8;

/** Solana's per-transaction default, which this shape deliberately exceeds. */
const DEFAULT_COMPUTE_UNITS = 200_000;

const chunk = <T>(xs: T[], n: number): T[][] =>
  xs.length === 0 ? [] : [xs.slice(0, n), ...chunk(xs.slice(n), n)];

/** One owner with a funded, deposited, full account of their own. */
interface Party {
  keypair: Keypair;
  account: PublicKey;
  shares: PublicKey;
  collateral: PublicKey;
  requests: PublicKey[];
}

/** `deposit_asset` for an owner who is not the fixture's. */
const depositIxFor = (f: Fixture, p: Party, amount: bigint): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.collateralMint, isSigner: false, isWritable: false },
      { pubkey: f.shareMint, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: p.keypair.publicKey, isSigner: true, isWritable: true },
      { pubkey: p.account, isSigner: false, isWritable: true },
      { pubkey: depositUserPda(PROGRAM_ID, f.pdas.vault, p.keypair.publicKey), isSigner: false, isWritable: false },
      { pubkey: p.collateral, isSigner: false, isWritable: true },
      { pubkey: p.shares, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([instructionDiscriminator("deposit_asset"), u64le(amount), u64le(0n)]),
  });

/** `redeem_shares` for an owner who is not the fixture's. */
const redeemIxFor = (f: Fixture, p: Party, shares: bigint, request: PublicKey): TransactionInstruction => {
  const entry = withdrawalUserPda(PROGRAM_ID, f.pdas.vault, p.keypair.publicKey);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.shareMint, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: f.pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: p.account, isSigner: false, isWritable: true },
      { pubkey: p.keypair.publicKey, isSigner: true, isWritable: true },
      { pubkey: request, isSigner: false, isWritable: true },
      { pubkey: p.shares, isSigner: false, isWritable: true },
      { pubkey: entry, isSigner: false, isWritable: false },
      { pubkey: entry, isSigner: false, isWritable: false },
      { pubkey: f.collateralMint, isSigner: false, isWritable: false },
      { pubkey: p.collateral, isSigner: false, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([
      instructionDiscriminator("redeem_shares"), u64le(shares), p.keypair.publicKey.toBuffer(),
    ]),
  });
};

/** `cancel_pending_withdrawal_request` for an owner who is not the fixture's. */
const cancelIxFor = (f: Fixture, p: Party, sequenceNumber: bigint): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: false },
      { pubkey: p.account, isSigner: false, isWritable: true },
      { pubkey: p.keypair.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
    ],
    data: Buffer.concat([
      instructionDiscriminator("cancel_pending_withdrawal_request"), u128le(sequenceNumber),
    ]),
  });

/** Settlement over one request from each of several owners, in queue order. */
const processIxFor = (f: Fixture, groups: { request: PublicKey; party: Party }[]): TransactionInstruction =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: f.config, isSigner: false, isWritable: false },
      { pubkey: f.pdas.vault, isSigner: false, isWritable: true },
      { pubkey: f.collateralMint, isSigner: false, isWritable: false },
      { pubkey: f.shareMint, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultCollateral, isSigner: false, isWritable: true },
      { pubkey: f.pdas.vaultPendingShares, isSigner: false, isWritable: true },
      { pubkey: f.pdas.withdrawalQueue, isSigner: false, isWritable: true },
      { pubkey: f.operator.publicKey, isSigner: true, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: f.shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(PROGRAM_ID),
      ...groups.flatMap(({ request, party }) => [
        { pubkey: request, isSigner: false, isWritable: true },
        { pubkey: party.account, isSigner: false, isWritable: true },
        { pubkey: party.shares, isSigner: false, isWritable: true },
        { pubkey: party.collateral, isSigner: false, isWritable: true },
        { pubkey: party.keypair.publicKey, isSigner: false, isWritable: true },
      ]),
    ],
    data: Buffer.concat([
      instructionDiscriminator("process_withdrawal_requests"), u64le(BigInt(groups.length)),
    ]),
  });

/**
 * Sends `ixs` in a v0 transaction behind a lookup table built for them.
 *
 * Program ids and the fee payer stay static — a v0 message cannot resolve an
 * instruction's program from a table — and everything else is looked up. The
 * table also cannot be used in a slot it was extended in, hence the wait.
 *
 * Returns the units the same transaction simulates at, measured on the
 * version actually sent rather than on a legacy stand-in.
 */
async function sendOverLookupTable(
  ixs: TransactionInstruction[], payer: Keypair,
): Promise<number> {
  const [createIx, table] = AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey,
    payer: payer.publicKey,
    recentSlot: await connection.getSlot("finalized"),
  });
  await mustSucceed([createIx], [payer]);

  const programs = new Set(ixs.map((i) => i.programId.toBase58()));
  const lookupable = [
    ...new Map(
      ixs
        .flatMap((i) => i.keys)
        .filter((k) => !programs.has(k.pubkey.toBase58()) && !k.pubkey.equals(payer.publicKey))
        .map((k) => [k.pubkey.toBase58(), k.pubkey] as const),
    ).values(),
  ];
  for (const group of chunk(lookupable, 20)) {
    await mustSucceed(
      [AddressLookupTableProgram.extendLookupTable({
        payer: payer.publicKey, authority: payer.publicKey, lookupTable: table, addresses: group,
      })],
      [payer],
    );
  }
  await new Promise((done) => setTimeout(done, 1_500));

  const fetched = (await connection.getAddressLookupTable(table)).value;
  assert.notEqual(fetched, null, "the lookup table must be readable before it is used");
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: (await connection.getLatestBlockhash()).blockhash,
    instructions: ixs,
  }).compileToV0Message([fetched!]);

  const tx = new VersionedTransaction(message);
  tx.sign([payer]);
  const sim = await connection.simulateTransaction(tx, { sigVerify: false });
  assert.equal(
    sim.value.err, null,
    `settlement over a lookup table failed: ${JSON.stringify(sim.value.err)} ${JSON.stringify(sim.value.logs?.slice(-8))}`,
  );
  const signature = await connection.sendTransaction(tx);
  const confirmation = await connection.confirmTransaction(signature, "confirmed");
  assert.equal(confirmation.value.err, null, `settlement did not land: ${JSON.stringify(confirmation.value.err)}`);
  return sim.value.unitsConsumed ?? 0;
}

describe("a full batch from as many owners as it has slots", { timeout: 900_000 }, () => {
  let f: Fixture;
  const parties: Party[] = [];

  before(async () => {
    f = await setupPermissionedVault();

    // The same full vault settle-heap.test.ts builds: what the batch loop
    // starts from is the same whoever owns the requests.
    for (const group of chunk(Array.from({ length: MAX_BLACKLISTED }, () => Keypair.generate().publicKey), PER_TX)) {
      await mustSucceed(
        group.map((a) => vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args(pubkey(a), bool(true)))),
        [f.guardian],
      );
    }
    for (const group of chunk(Array.from({ length: MAX_FEE_EXEMPT }, () => Keypair.generate().publicKey), PER_TX)) {
      await mustSucceed(
        group.map((a) => vaultOpIx(f, "set_fee_exemption_list", f.operator.publicKey, args(pubkey(a), bool(true)))),
        [f.operator],
      );
    }
    for (const group of chunk(Array.from({ length: MAX_SUB_ACCOUNTS }, () => Keypair.generate().publicKey), PER_TX)) {
      await mustSucceed(
        group.map((a) => vaultOpIx(f, "set_sub_account", f.wallet.publicKey, args(pubkey(a), bool(true)))),
        [f.wallet],
      );
    }
    await mustSucceed(
      [vaultOpIx(f, "update_vault_name", f.wallet.publicKey, str("N".repeat(MAX_NAME_LEN)))],
      [f.wallet],
    );
    await mustSucceed([
      vaultOpIx(f, "set_permanent_fee_percentage", f.wallet.publicKey, args(u64(10_000_000n))),
      vaultOpIx(f, "set_time_based_fee_percentage", f.wallet.publicKey, args(u64(10_000_000n))),
      vaultOpIx(f, "set_time_based_fee_threshold", f.wallet.publicKey, args(u64(86_400_000n))),
    ], [f.wallet]);

    // BATCH owners, each with a FULL account: MAX_PENDING requests, every one
    // cancelled, share account frozen and closed to transfers.
    for (let i = 0; i < BATCH; i++) {
      const keypair = Keypair.generate();
      const party: Party = {
        keypair,
        account: vaultAccountPda(PROGRAM_ID, f.pdas.vault, keypair.publicKey),
        shares: ataFor(keypair.publicKey, f.shareMint, f.shareTokenProgram),
        collateral: ataFor(keypair.publicKey, f.collateralMint, TOKEN_PROGRAM_ID),
        requests: [],
      };
      await connection.confirmTransaction(
        await connection.requestAirdrop(keypair.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed",
      );
      await mustSucceed([
        createAta(f.wallet.publicKey, keypair.publicKey, f.collateralMint, TOKEN_PROGRAM_ID),
        createAta(f.wallet.publicKey, keypair.publicKey, f.shareMint, f.shareTokenProgram),
        mintToChecked(f.collateralMint, party.collateral, f.wallet.publicKey, 500_000_000n, f.decimals),
      ], [f.wallet]);
      await mustSucceed([depositIxFor(f, party, 200_000_000n)], [keypair]);
      parties.push(party);
    }

    // Queued ROUND BY ROUND, not owner by owner. The withdrawal queue is one
    // FIFO for the whole vault, so eight requests from one owner followed by
    // eight from the next puts the first owner's entire run at the head and
    // a batch could never span owners at all. Interleaving makes round 0 -
    // one request from each party, in party order - the first BATCH entries
    // in the queue, while every party still ends up holding MAX_PENDING.
    for (let round = 0; round < MAX_PENDING; round++) {
      for (const party of parties) {
        const request = withdrawalRequestPda(
          PROGRAM_ID, f.pdas.vault, party.keypair.publicKey, BigInt(round),
        );
        await mustSucceed([redeemIxFor(f, party, SHARES, request)], [party.keypair]);
        party.requests.push(request);
      }
    }

    // Cancelled and closed only once every redeem is done: a frozen account
    // cannot send its shares to the escrow, so freezing earlier would block
    // the rounds that follow.
    for (const party of parties) {
      const info = await connection.getAccountInfo(party.account);
      for (const r of decodeVaultAccount(info!.data).pendingWithdrawalRequests) {
        await mustSucceed([cancelIxFor(f, party, r.sequenceNumber)], [party.keypair]);
      }
      await mustSucceed(
        closeToTransfersIxs(party.shares, party.keypair.publicKey, f.shareTokenProgram),
        [party.keypair],
      );
      await mustSucceed([freezeIx(f, f.wallet.publicKey, true, party.shares)], [f.wallet]);
    }
  });

  it("settles one request from each, every account full, over a lookup table", async () => {
    // Queue order is the order the parties were built in, one request each,
    // and settlement checks each against the head, so a wrong order is
    // rejected rather than settled.
    const groups = parties.map((party) => ({ request: party.requests[0]!, party }));
    const before = await Promise.all(parties.map((p) => tokenBalance(p.shares)));

    const units = await sendOverLookupTable(
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLEMENT_COMPUTE_UNITS }),
        processIxFor(f, groups),
      ],
      f.operator,
    );

    for (const [i, party] of parties.entries()) {
      assert.equal(
        await tokenBalance(party.shares), before[i]! + SHARES,
        "each owner gets their shares back down the burn-and-mint fallback",
      );
      assert.equal(
        await connection.getAccountInfo(party.requests[0]!), null,
        "each settled request account is closed",
      );
      const info = await connection.getAccountInfo(party.account);
      assert.equal(
        decodeVaultAccount(info!.data).pendingWithdrawalRequests.length, MAX_PENDING - 1,
        "and the rest of that owner's requests stay queued",
      );
    }
    // Both bounds, and together they are the standing justification for
    // SETTLEMENT_COMPUTE_UNITS: the heaviest batch does not fit Solana's
    // 200,000 default, and does fit what the settlement script asks for. The
    // whole batch is one instruction, so a run that does not fit completes
    // none of it and leaves the request at the head of a FIFO queue. If the
    // lower bound ever fails, the raised budget has stopped earning its place
    // and should be argued again rather than carried.
    assert.equal(
      units > DEFAULT_COMPUTE_UNITS, true,
      `the heaviest batch took ${units} CU, inside the ${DEFAULT_COMPUTE_UNITS} default: SETTLEMENT_COMPUTE_UNITS needs re-justifying`,
    );
    assert.equal(
      units < SETTLEMENT_COMPUTE_UNITS, true,
      `a batch of ${BATCH} full accounts must fit the operator's budget; it took ${units} of ${SETTLEMENT_COMPUTE_UNITS}`,
    );
  });
});
