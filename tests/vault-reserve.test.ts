/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * `Vault._reserved`: the space a later upgrade takes its new fields from.
 *
 * A vault is allocated at its maximum size and Anchor rewrites it from the
 * start, so when a list shrinks the old bytes stay behind after the new end.
 * Fields appended past the end would sit on those bytes, and an operator
 * chooses them. The reserve sits inside the encoding instead, written as
 * zeros on every save, so a field carved from it reads zero on every vault
 * that existed before it, and the account never has to grow.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair } from "@solana/web3.js";

import { VAULT_RESERVED_LEN, decodeVault } from "../scripts/vault";
import { connection, mustSucceed, setupPermissionedVault, vaultOpIx } from "./harness";
import { args, bool, pubkey } from "./idl";

/** `8 + Vault::INIT_SPACE` without the reserve. */
const VAULT_LEN_WITHOUT_RESERVE = 5030;

describe("the vault's reserved space", { timeout: 300_000 }, () => {
  it("is allocated at creation and reads as zeros", async () => {
    const f = await setupPermissionedVault();
    const data = (await connection.getAccountInfo(f.pdas.vault))!.data;
    assert.equal(data.length, VAULT_LEN_WITHOUT_RESERVE + VAULT_RESERVED_LEN);
    assert.ok(decodeVault(data).reserved.equals(Buffer.alloc(VAULT_RESERVED_LEN)));
  });

  it("stays zero when a list shrinks and leaves old bytes behind", async () => {
    const f = await setupPermissionedVault();
    const keys = [0, 1, 2].map(() => Keypair.generate().publicKey);
    const blacklist = (key: (typeof keys)[number], status: boolean) =>
      vaultOpIx(f, "guardian_set_blacklisted_account", f.guardian.publicKey, args(pubkey(key), bool(status)));
    await mustSucceed(keys.map((k) => blacklist(k, true)), [f.guardian]);
    await mustSucceed([blacklist(keys[0]!, false), blacklist(keys[1]!, false)], [f.guardian]);
    const vault = decodeVault((await connection.getAccountInfo(f.pdas.vault))!.data);
    assert.deepEqual(vault.blacklisted.map(String), [keys[2]!.toBase58()]);
    assert.ok(vault.reserved.equals(Buffer.alloc(VAULT_RESERVED_LEN)));
  });
});
