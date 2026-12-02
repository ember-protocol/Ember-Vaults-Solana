/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The deployment manifest: one committed JSON file per cluster recording what
 * exists on chain and when it got there.
 *
 * Modelled on `deployments/<network>-deployment.json` in the EVM repo, with
 * `slot` standing in for `deploymentBlockNumber`.
 *
 * Every write **merges** into the existing file rather than replacing it, so
 * creating a second vault does not disturb the program or protocol sections,
 * and re-running a step is idempotent. The file is written atomically, via a
 * temporary file and a rename, so an interrupted script cannot leave a
 * half-written manifest behind.
 *
 * Addresses recorded here are not a source of truth — the chain is. The
 * manifest is what lets `yarn deployment --verify` check the two agree, and
 * what gives the chain-events listener its `START_SLOT`.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { Connection, PublicKey } from "@solana/web3.js";

import { type Cluster, RPC_URL, WORKSPACE_DIR, die } from "./common";

export const DEPLOYMENTS_DIR = join(WORKSPACE_DIR, "deployments");

/** How long to wait for another process's manifest lock before giving up. */
const LOCK_TIMEOUT_MS = 30_000;
/** A lock directory older than this is assumed to be from a killed process. */
const LOCK_STALE_MS = 120_000;
const LOCK_POLL_MS = 50;

/** `deployments/<cluster>.json`. */
export const manifestPath = (cluster: Cluster): string =>
  join(DEPLOYMENTS_DIR, `${cluster}.json`);

// --- shape -------------------------------------------------------------------

export interface ProgramRecord {
  programId: string;
  programDataAddress: string;
  upgradeAuthority: string | null;
  /** Bytes of the deployed `.so`, for rent and verifiable-build comparison. */
  programSize: number;
  /** First deploy. Never rewritten, so the listener keeps a stable START_SLOT. */
  deployedAt: string;
  deploySlot: number;
  /** Most recent upgrade, absent until the program has been upgraded once. */
  lastUpgradedAt?: string;
  lastUpgradeSlot?: number;
  /**
   * Git commit the deployed binary was built from, rewritten by every deploy
   * and upgrade. The base `yarn check-upgrade --cluster` and `yarn deploy`
   * compare against. Absent for deploys made before this was recorded.
   */
  gitCommit?: string;
  /** True when the program sources had uncommitted changes at build time. */
  gitDirty?: boolean;
}

export interface ProtocolConfigRecord {
  address: string;
  admin: string;
  guardian: string | null;
  platformFeeRecipient: string;
  initializedAt: string;
  slot: number;
}

export interface TokenRecord {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  tokenProgram: string;
  createdAt: string;
  slot: number;
}

export interface VaultRecord {
  name: string;
  vault: string;
  collateralMint: string;
  shareMint: string;
  /** Null when the vault was created with --no-metadata. */
  shareName: string | null;
  shareSymbol: string | null;
  /** The Metaplex Token Metadata PDA holding those two. */
  shareMetadata: string | null;
  admin: string;
  operator: string;
  /** Unset at creation; the admin wires it up with update_vault_rate_manager. */
  rateManager: string | null;
  subAccounts: string[];
  /** PDAs derived from the vault, recorded so ops tooling need not re-derive. */
  vaultCollateral: string;
  vaultPendingShares: string;
  withdrawalQueue: string;
  /**
   * The lot `create_parking_lot` made, and absent once `close` removes it.
   *
   * Recorded at creation, which is BEFORE the bind, so this says a lot exists
   * and not that the vault reads it - `create` and `bind` are different
   * signers whenever the protocol admin and the vault admin differ. Whether a
   * vault is bound is `vault.parking_lot` on chain, and nothing else.
   */
  parkingLot?: string | null;
  parkingLotEscrow?: string | null;
  parkingLotOperator?: string | null;
  feePercentage: string;
  maxRateChangePerUpdate: string;
  rateUpdateInterval: string;
  maxTvl: string;
  minWithdrawalShares: string;
  createdAt: string;
  slot: number;
}

export interface Manifest {
  cluster: Cluster;
  rpcUrl: string;
  program?: ProgramRecord;
  protocolConfig?: ProtocolConfigRecord;
  /** Keyed by symbol. */
  tokens?: Record<string, TokenRecord>;
  /** Keyed by share mint, which is unique per vault and is the vault PDA's seed. */
  vaults?: Record<string, VaultRecord>;
}

// --- read and write ------------------------------------------------------------

/** The manifest for `cluster`, or an empty one if nothing is recorded yet. */
export function readManifest(cluster: Cluster): Manifest {
  const path = manifestPath(cluster);
  if (!existsSync(path)) return { cluster, rpcUrl: RPC_URL[cluster] };
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Manifest;
  } catch (e) {
    return die(`${path} is not valid JSON: ${(e as Error).message}`);
  }
}

/**
 * Holds a cross-process lock on `cluster`'s manifest for the duration of `fn`.
 *
 * `mkdir` is the mutex: it is atomic on every platform and fails if the
 * directory exists, unlike an `existsSync` + create pair. A stale directory
 * older than `LOCK_STALE_MS` is reclaimed, so a script killed mid-write does
 * not wedge every later run.
 */
function withManifestLock<T>(cluster: Cluster, fn: () => T): T {
  if (!existsSync(DEPLOYMENTS_DIR)) mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  const lock = `${manifestPath(cluster)}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue; // released between the mkdir and the stat; retry at once.
      }
      if (age > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        return die(
          `timed out waiting for ${lock}.\n` +
            `       Another deployment script is writing this manifest. If none is ` +
            `running, remove that directory.`,
        );
      }
      // Synchronous on purpose: every caller of updateManifest is sync.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Applies `edit` to the manifest and writes the result.
 *
 * Atomic against a crash: the new contents land in a temp file which is then
 * renamed over the target, so an interrupted write cannot truncate what is
 * already there. The temp name carries this process's pid, because a shared
 * `.tmp` lets one process's rename consume another's staged contents and the
 * loser then fails with ENOENT.
 *
 * Atomic against a concurrent run: the whole read-edit-write sits inside a
 * lock. A unique temp name alone would not be enough — both processes would
 * still read the same old manifest and the second rename would silently drop
 * the first one's record, which on mainnet means a deployment that happened
 * but is not in the file.
 */
export function updateManifest(cluster: Cluster, edit: (m: Manifest) => void): string {
  return withManifestLock(cluster, () => {
    const manifest = readManifest(cluster);
    manifest.cluster = cluster;
    manifest.rpcUrl = RPC_URL[cluster];
    edit(manifest);

    const path = manifestPath(cluster);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
    return path;
  });
}

// --- helpers -------------------------------------------------------------------

/** The slot the cluster is currently on, for stamping a record. */
export async function currentSlot(connection: Connection): Promise<number> {
  try {
    return await connection.getSlot("confirmed");
  } catch {
    return 0;
  }
}

export const nowIso = (): string => new Date().toISOString();

/** `PublicKey.default` records as null, so "unset" reads clearly in the JSON. */
export const orNull = (key: PublicKey): string | null =>
  key.equals(PublicKey.default) ? null : key.toBase58();
