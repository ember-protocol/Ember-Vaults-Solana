/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Roles and configuration: who may rotate what, and the bounds the protocol
 * puts around a vault.
 *
 * Everything here writes to the ONE global `ProtocolConfig` that the whole
 * suite shares, so each test restores what it changed. `run.ts` runs the test
 * files one at a time for the same reason.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  E, PROGRAM_ID, accountsOf, connection, mustFail, mustSucceed, setupPermissionedVault,
  withAccounts, type Fixture,
} from "./harness";
import { args, bool, buildIx, pubkey, str, u64 } from "./idl";
import { decodeProtocolConfig, protocolConfigPda } from "../scripts/common";
import { decodeVault } from "../scripts/vault";

const ix = (name: string, accounts: Record<string, PublicKey>, data?: Buffer) =>
  buildIx(name, { programId: PROGRAM_ID, accounts, args: data });

async function config() {
  const info = await connection.getAccountInfo(protocolConfigPda(PROGRAM_ID));
  assert.notEqual(info, null);
  return decodeProtocolConfig(info!.data);
}
async function vaultState(f: Fixture) {
  const info = await connection.getAccountInfo(f.pdas.vault);
  assert.notEqual(info, null);
  return decodeVault(info!.data);
}

describe("vault roles", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("the vault admin rotates the operator, nobody else does", async () => {
    for (const who of [f.operator, f.guardian, f.outsider]) {
      await mustFail(
        E.invalidPermission,
        [ix("change_vault_operator", withAccounts(f, { signer: who.publicKey }), pubkey(f.outsider.publicKey))],
        [who],
      );
    }
    await mustSucceed([ix("change_vault_operator", accountsOf(f), pubkey(f.outsider.publicKey))], [f.wallet]);
    assert.equal((await vaultState(f)).operator.toBase58(), f.outsider.publicKey.toBase58());
    await mustSucceed([ix("change_vault_operator", accountsOf(f), pubkey(f.operator.publicKey))], [f.wallet]);
  });

  it("only the PROTOCOL admin rotates the vault admin", async () => {
    // Deliberately not the vault admin's own call: losing the key must not
    // also lose the ability to replace it.
    await mustFail(
      E.unauthorized,
      [ix("change_vault_admin", withAccounts(f, { protocol_admin: f.operator.publicKey }), pubkey(f.outsider.publicKey))],
      [f.operator],
    );
    await mustSucceed([ix("change_vault_admin", accountsOf(f), pubkey(f.outsider.publicKey))], [f.wallet]);
    assert.equal((await vaultState(f)).admin.toBase58(), f.outsider.publicKey.toBase58());
    await mustSucceed([ix("change_vault_admin", accountsOf(f), pubkey(f.wallet.publicKey))], [f.wallet]);
  });

  it("the rate manager must differ from the admin and the operator", async () => {
    await mustFail(
      E.invalidAccount,
      [ix("update_vault_rate_manager", accountsOf(f), pubkey(f.wallet.publicKey))],
      [f.wallet],
    );
    await mustSucceed([ix("update_vault_rate_manager", accountsOf(f), pubkey(f.outsider.publicKey))], [f.wallet]);
    await mustSucceed([ix("update_vault_rate_manager", accountsOf(f), pubkey(f.rateManager.publicKey))], [f.wallet]);
  });

  // Sub-accounts are where vault funds may be sent without redeeming, so the
  // list is the vault ADMIN's, unlike the allow lists next door which the
  // operator runs day to day.
  it("sub-accounts are the vault admin's list, not the operator's", async () => {
    await mustFail(
      E.invalidPermission,
      [ix("set_sub_account", withAccounts(f, { signer: f.operator.publicKey }), args(pubkey(f.outsider.publicKey), bool(true)))],
      [f.operator],
    );
    await mustSucceed(
      [ix("set_sub_account", accountsOf(f), args(pubkey(f.outsider.publicKey), bool(true)))],
      [f.wallet],
    );
    assert.equal((await vaultState(f)).subAccounts.map((p) => p.toBase58()).includes(f.outsider.publicKey.toBase58()), true);
    await mustSucceed(
      [ix("set_sub_account", accountsOf(f), args(pubkey(f.outsider.publicKey), bool(false)))],
      [f.wallet],
    );
  });

  it("renaming is the vault admin's, and the name has a ceiling", async () => {
    await mustSucceed([ix("update_vault_name", accountsOf(f), str("Renamed"))], [f.wallet]);
    assert.equal((await vaultState(f)).name, "Renamed");
    await mustFail(E.nameTooLong, [ix("update_vault_name", accountsOf(f), str("x".repeat(200)))], [f.wallet]);
  });
});

describe("protocol configuration", { timeout: 300_000 }, () => {
  let f: Fixture;
  before(async () => { f = await setupPermissionedVault(); });

  it("the admin handover is two-step and can be cancelled", async () => {
    await mustFail(
      E.unauthorized,
      [ix("transfer_protocol_admin", withAccounts(f, { admin: f.outsider.publicKey }), pubkey(f.outsider.publicKey))],
      [f.outsider],
    );

    await mustSucceed([ix("transfer_protocol_admin", accountsOf(f), pubkey(f.outsider.publicKey))], [f.wallet]);
    assert.equal((await config()).pendingAdmin.toBase58(), f.outsider.publicKey.toBase58());
    assert.equal((await config()).admin.toBase58(), f.wallet.publicKey.toBase58(), "not handed over until accepted");

    await mustSucceed([ix("cancel_protocol_admin_transfer", accountsOf(f))], [f.wallet]);
    assert.equal((await config()).pendingAdmin.toBase58(), PublicKey.default.toBase58());
  });

  it("completes a handover and hands it back", async () => {
    await mustSucceed([ix("transfer_protocol_admin", accountsOf(f), pubkey(f.outsider.publicKey))], [f.wallet]);
    // Only the named pending admin may accept.
    await mustFail(
      E.unauthorized,
      [ix("accept_protocol_admin", withAccounts(f, { pending_admin: f.operator.publicKey }))],
      [f.operator],
    );
    await mustSucceed([ix("accept_protocol_admin", withAccounts(f, { pending_admin: f.outsider.publicKey }))], [f.outsider]);
    assert.equal((await config()).admin.toBase58(), f.outsider.publicKey.toBase58());

    // Hand it back, or every later test in the suite loses its admin.
    await mustSucceed(
      [ix("transfer_protocol_admin", withAccounts(f, { admin: f.outsider.publicKey }), pubkey(f.wallet.publicKey))],
      [f.outsider],
    );
    await mustSucceed([ix("accept_protocol_admin", withAccounts(f, { pending_admin: f.wallet.publicKey }))], [f.wallet]);
    assert.equal((await config()).admin.toBase58(), f.wallet.publicKey.toBase58());
  });

  it("the guardian is the protocol admin's to set and to clear", async () => {
    const original = (await config()).guardian;
    await mustFail(
      E.unauthorized,
      [ix("set_guardian", withAccounts(f, { admin: f.outsider.publicKey }), pubkey(f.outsider.publicKey))],
      [f.outsider],
    );
    // Clearing it is what makes every guardian-gated control unreachable, and
    // rotating to a live key is the way back.
    await mustSucceed([ix("set_guardian", accountsOf(f), pubkey(PublicKey.default))], [f.wallet]);
    assert.equal((await config()).guardian.toBase58(), PublicKey.default.toBase58());
    await mustFail(
      E.unauthorized,
      [buildIx("guardian_pause_non_admin_operations", {
        programId: PROGRAM_ID,
        accounts: withAccounts(f, { admin: f.guardian.publicKey }),
        args: bool(true),
      })],
      [f.guardian],
    );
    await mustSucceed([ix("set_guardian", accountsOf(f), pubkey(original))], [f.wallet]);
  });

  it("rate bounds are the admin's and are enforced in order", async () => {
    const before = await config();
    await mustFail(
      E.unauthorized,
      [ix("update_min_rate", withAccounts(f, { admin: f.outsider.publicKey }), u64(before.minRate + 1n))],
      [f.outsider],
    );
    // A minimum above the maximum is rejected rather than stored.
    await mustFail(E.protocolInvalidRate, [ix("update_min_rate", accountsOf(f), u64(before.maxRate + 1n))], [f.wallet]);
    await mustFail(E.protocolInvalidRate, [ix("update_max_rate", accountsOf(f), u64(before.minRate - 1n))], [f.wallet]);

    await mustSucceed([ix("update_min_rate", accountsOf(f), u64(before.minRate + 1n))], [f.wallet]);
    assert.equal((await config()).minRate, before.minRate + 1n);
    await mustSucceed([ix("update_min_rate", accountsOf(f), u64(before.minRate))], [f.wallet]);
  });

  it("the fee ceiling and the fee recipient are the admin's", async () => {
    const before = await config();
    await mustFail(
      E.unauthorized,
      [ix("update_platform_fee_recipient", withAccounts(f, { admin: f.outsider.publicKey }), pubkey(f.outsider.publicKey))],
      [f.outsider],
    );
    await mustSucceed([ix("update_platform_fee_recipient", accountsOf(f), pubkey(f.outsider.publicKey))], [f.wallet]);
    assert.equal((await config()).platformFeeRecipient.toBase58(), f.outsider.publicKey.toBase58());
    await mustSucceed([ix("update_platform_fee_recipient", accountsOf(f), pubkey(before.platformFeeRecipient))], [f.wallet]);

    await mustSucceed([ix("update_max_fee_percentage", accountsOf(f), u64(before.maxFeePercentage - 1n))], [f.wallet]);
    await mustSucceed([ix("update_max_fee_percentage", accountsOf(f), u64(before.maxFeePercentage))], [f.wallet]);
  });

  it("rate intervals keep min below max", async () => {
    const before = await config();
    await mustFail(
      E.invalidRateInterval,
      [ix("update_min_rate_interval", accountsOf(f), u64(before.maxRateInterval + 1n))],
      [f.wallet],
    );
    await mustSucceed([ix("update_min_rate_interval", accountsOf(f), u64(before.minRateInterval + 1n))], [f.wallet]);
    await mustSucceed([ix("update_min_rate_interval", accountsOf(f), u64(before.minRateInterval))], [f.wallet]);
  });
});
