/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * How a vault is named and found: the manifest key, and what `--vault`
 * accepts. These decide which vault a fund-moving script acts on, so they are
 * tested away from the chain, where every case can be stated at once.
 *
 *   yarn test:manifest
 *
 * The cases that read the committed manifests use `mainnet`, since that file
 * is the one an operator types against.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type VaultRecord,
  findVault,
  matchVaults,
  readManifest,
  vaultKey,
  vaultSlug,
} from "./deployments";
import { resolveShareMint } from "./vault";

const record = (over: Partial<VaultRecord>): VaultRecord =>
  ({ name: "Ember USD", vault: "V", shareMint: "S", ...over }) as VaultRecord;

const mainnet = readManifest("mainnet").vaults ?? {};
const [liveKey, live] = Object.entries(mainnet)[0] as [string, VaultRecord];

test("vaultKey keys the way the EVM manifests do", () => {
  assert.equal(vaultKey("Ember UDL"), "emberUdl");
  assert.equal(vaultKey("Metaversal USD"), "metaversalUsd");
  assert.equal(vaultKey("Ember USD Beta"), "emberUsdBeta");
});

test("vaultKey collapses case, padding and punctuation", () => {
  for (const name of ["Ember USD Beta", "  ember  usd beta ", "EMBER-USD_BETA", "ember.usd.beta"]) {
    assert.equal(vaultKey(name), "emberUsdBeta", name);
  }
});

test("vaultKey cannot produce a key that is already on every object", () => {
  assert.equal(vaultKey("__proto__"), "proto");
  assert.equal(vaultKey("✦✦"), "");
});

test("a key compares equal to the name it came from", () => {
  for (const name of ["Ember USD Beta", "Metaversal USD", "a"]) {
    assert.equal(vaultSlug(vaultKey(name)), vaultSlug(name), name);
  }
});

test("matchVaults finds a vault by its key and by its recorded name", () => {
  const vaults = { emberUsd: record({ name: "Ember USD" }) };
  for (const flag of ["emberUsd", "EMBERUSD", "Ember USD", " ember-usd "]) {
    assert.deepEqual(
      matchVaults(vaults, flag).map(([k]) => k),
      ["emberUsd"],
      flag,
    );
  }
});

test("matchVaults reads a manifest this script did not write", () => {
  // Keyed by share mint, as every manifest was before the key was derived
  // from the name, and as an un-migrated localnet.json still is.
  const vaults = { Ay3Buiuz: record({ name: "Ember USD", shareMint: "Ay3Buiuz" }) };
  assert.equal(matchVaults(vaults, "Ember USD").length, 1);
});

test("matchVaults reports an ambiguity rather than picking", () => {
  const vaults = {
    emberUsd: record({ name: "Ember USD", shareMint: "S1" }),
    stale: record({ name: "ember-usd", shareMint: "S2" }),
  };
  assert.equal(matchVaults(vaults, "Ember USD").length, 2);
});

test("matchVaults does not mistake a prototype property for a vault", () => {
  for (const flag of ["constructor", "toString", "__proto__", ""]) {
    assert.deepEqual(matchVaults({}, flag), [], flag);
  }
});

test("findVault reads the record's share mint, not the key", () => {
  const vaults = { somethingElse: record({ shareMint: "S1" }) };
  assert.equal(findVault({ cluster: "mainnet", rpcUrl: "", vaults }, "S1")?.shareMint, "S1");
  assert.equal(findVault({ cluster: "mainnet", rpcUrl: "", vaults }, "S2"), undefined);
});

test("--vault takes the name, the key, the share mint or the vault account", () => {
  for (const flag of [live.name, liveKey, live.shareMint, live.vault, undefined]) {
    assert.equal(resolveShareMint("mainnet", flag).toBase58(), live.shareMint, String(flag));
  }
});

test("--vault does not lowercase an address into a different one", () => {
  // Base58 is case-sensitive, so a mangled mint must fail rather than resolve
  // through the name path.
  assert.throws(() => resolveShareMint("mainnet", live.shareMint.toLowerCase()), /no vault named/);
});

test("--vault refuses a name nothing records", () => {
  assert.throws(() => resolveShareMint("mainnet", "No Such Vault"), /no vault named/);
});

test("--vault passes an unrecorded public key through", () => {
  const stranger = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
  assert.equal(resolveShareMint("mainnet", stranger).toBase58(), stranger);
});
