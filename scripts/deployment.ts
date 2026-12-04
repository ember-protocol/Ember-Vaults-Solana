/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Show what a cluster's deployment manifest records, and optionally check it
 * against the chain.
 *
 *   yarn deployment --cluster devnet
 *   yarn deployment --cluster mainnet --verify
 *
 * The manifest is a record, not a source of truth. `--verify` reads every
 * address back and reports anything that disagrees — a program upgraded out of
 * band, an admin handed over, a guardian set, a vault that no longer exists.
 * It exits non-zero on any mismatch, so CI can run it.
 */

import { PublicKey } from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  rpcUrlFor,
  WORKSPACE_DIR,
  bold,
  connect,
  decodeProtocolConfig,
  die,
  dim,
  green,
  info,
  ok,
  parseCluster,
  readUpgradeAuthority,
  red,
  runMain,
  step,
  warn,
  yellow,
} from "./common";
import { type Manifest, manifestPath, orNull, readManifest, vaultKey } from "./deployments";
import { decodeVault } from "./vault";

interface Options {
  cluster: Cluster;
  verify: boolean;
}

const USAGE = `Show, and optionally verify, a cluster's deployment manifest.

Usage
  yarn deployment --cluster <localnet|devnet|testnet|mainnet> [--verify]

Required
  -c, --cluster <name>   Which manifest to read.

Options
      --verify           Read every recorded address back from the chain and
                         report anything that disagrees. Exits 1 on mismatch.
  -h, --help             Show this help.

Exit codes
  0  the manifest was shown, and with --verify everything matched
  1  no manifest, or --verify found a mismatch`;

function parseArgs(argv: string[]): Options {
  let cluster: string | undefined;
  let verifyFlag = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c":
      case "--cluster": {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("-")) die(`${arg} requires a value`);
        cluster = value;
        i++;
        break;
      }
      case "--verify":
        verifyFlag = true;
        break;
      case "-h":
      case "--help":
        info(USAGE);
        process.exit(0);
        break;
      default:
        info(USAGE);
        info("");
        die(`unknown argument: ${arg}`);
    }
  }

  if (!cluster) {
    info(USAGE);
    info("");
    die("--cluster is required");
  }
  return { cluster: parseCluster(cluster as string), verify: verifyFlag };
}

// --- display -------------------------------------------------------------------

const row = (key: string, value: string) => info(`  ${key.padEnd(22)} ${value}`);
const indent = (value: string) => info(`  ${"".padEnd(22)} ${value}`);

function show(manifest: Manifest, cluster: Cluster): void {
  const suffix = EXPLORER_SUFFIX[cluster];

  const program = manifest.program;
  if (program) {
    info(bold("  Program"));
    row("program id", program.programId);
    row("program data", program.programDataAddress);
    row("upgrade authority", program.upgradeAuthority ?? yellow("none (immutable)"));
    row("size", `${program.programSize.toLocaleString("en-US")} bytes`);
    row("deployed", `${program.deployedAt}  (slot ${program.deploySlot.toLocaleString("en-US")})`);
    if (program.lastUpgradedAt !== undefined) {
      const slot = (program.lastUpgradeSlot ?? 0).toLocaleString("en-US");
      row("last upgraded", `${program.lastUpgradedAt}  (slot ${slot})`);
    }
    if (suffix !== null) {
      info(dim(`  https://explorer.solana.com/address/${program.programId}${suffix}`));
    }
    info("");
  }

  const config = manifest.protocolConfig;
  if (config) {
    info(bold("  ProtocolConfig"));
    row("address", config.address);
    row("admin", config.admin);
    row("guardian", config.guardian ?? dim("(unset)"));
    row("fee recipient", config.platformFeeRecipient);
    row("initialized", `${config.initializedAt}  (slot ${config.slot.toLocaleString("en-US")})`);
    info("");
  }

  const tokens = Object.values(manifest.tokens ?? {});
  if (tokens.length > 0) {
    info(bold(`  Tokens (${tokens.length})`));
    for (const token of tokens) {
      row(token.symbol, `${token.mint}  ${dim(`${token.decimals} decimals`)}`);
      if (token.freezeAuthority !== null) {
        indent(yellow(`freeze authority: ${token.freezeAuthority}`));
      }
    }
    info("");
  }

  const vaults = Object.values(manifest.vaults ?? {});
  if (vaults.length > 0) {
    info(bold(`  Vaults (${vaults.length})`));
    for (const vault of vaults) {
      row(vault.name, vault.vault);
      indent(dim(`share ${vault.shareMint}`));
      indent(dim(`collateral ${vault.collateralMint}`));
      if (vault.rateManager === null) {
        indent(yellow("rate manager unset - the rate cannot be updated"));
      }
    }
    info("");
  }

  if (!program && !config && tokens.length === 0 && vaults.length === 0) {
    warn("the manifest exists but records nothing yet");
  }
}

// --- verification ----------------------------------------------------------------

async function verifyAgainstChain(manifest: Manifest, cluster: Cluster): Promise<number> {
  const connection = await connect(cluster);
  let mismatches = 0;

  const bad = (what: string, expected: string, actual: string, actualLabel = "on chain") => {
    mismatches++;
    info(`  ${red("x")} ${what}`);
    info(`      manifest: ${expected}`);
    info(`      ${actualLabel.padEnd(8)}: ${actual}`);
  };

  /**
   * A recorded address, or null if it is not a valid pubkey. The manifest is a
   * checked-in file people edit by hand, so a malformed entry must report as a
   * mismatch rather than throw a stack trace from deep inside web3.js.
   */
  const addressOrBad = (what: string, value: string): PublicKey | null => {
    try {
      return new PublicKey(value);
    } catch {
      bad(what, value, "not a valid base58 address");
      return null;
    }
  };

  const program = manifest.program;
  const programId = program ? addressOrBad("program id", program.programId) : null;
  if (program && programId) {
    const account = await connection.getAccountInfo(programId);
    if (account === null || !account.executable) {
      bad("program", program.programId, "not deployed");
    } else {
      ok(`program ${program.programId} is deployed`);
      const authority = await readUpgradeAuthority(connection, programId);
      const actual = authority?.toBase58() ?? null;
      if (actual !== program.upgradeAuthority) {
        bad("upgrade authority", program.upgradeAuthority ?? "none", actual ?? "none (immutable)");
      } else {
        ok("upgrade authority matches");
      }
    }
  }

  const config = manifest.protocolConfig;
  const configAddress = config ? addressOrBad("ProtocolConfig address", config.address) : null;
  if (config && configAddress) {
    const account = await connection.getAccountInfo(configAddress);
    if (account === null) {
      bad("ProtocolConfig", config.address, "does not exist");
    } else {
      // `decodeProtocolConfig` dies on a bad discriminator. Catching it keeps a
      // single bad record a reported mismatch rather than aborting the run,
      // which would hide every check after it.
      let onChain: ReturnType<typeof decodeProtocolConfig> | null = null;
      try {
        onChain = decodeProtocolConfig(account.data);
      } catch {
        bad("ProtocolConfig", config.address, "exists but is not a ProtocolConfig account");
      }

      if (onChain !== null) {
        if (onChain.admin.toBase58() !== config.admin) {
          bad("protocol admin", config.admin, onChain.admin.toBase58());
        } else {
          ok("protocol admin matches");
        }

        const guardian = onChain.guardian.equals(PublicKey.default)
          ? null
          : onChain.guardian.toBase58();
        if (guardian !== config.guardian) {
          bad("guardian", config.guardian ?? "unset", guardian ?? "unset");
        } else {
          ok("guardian matches");
        }

        if (onChain.platformFeeRecipient.toBase58() !== config.platformFeeRecipient) {
          bad(
            "platform fee recipient",
            config.platformFeeRecipient,
            onChain.platformFeeRecipient.toBase58(),
          );
        } else {
          ok("platform fee recipient matches");
        }

      }
    }
  }

  for (const token of Object.values(manifest.tokens ?? {})) {
    const mint = addressOrBad(`token ${token.symbol} mint`, token.mint);
    if (mint === null) continue;
    const account = await connection.getAccountInfo(mint);
    if (account === null) bad(`token ${token.symbol}`, token.mint, "does not exist");
    else ok(`token ${token.symbol} exists`);
  }

  for (const [key, vault] of Object.entries(manifest.vaults ?? {})) {
    // The key is derived from the record's name, so a hand edit to either -
    // the usual follow-up to an on-chain rename - can leave them disagreeing.
    // Harmless on its own, since `--vault` matches both, but it is how the
    // file stops being readable as one name per vault. The `name` field is
    // checked against the chain further down.
    if (key !== vaultKey(vault.name)) {
      bad(`vault "${vault.name}" manifest key`, key, vaultKey(vault.name), "from name");
    }

    const address = addressOrBad(`vault "${vault.name}" address`, vault.vault);
    if (address === null) continue;
    const account = await connection.getAccountInfo(address);
    if (account === null) {
      bad(`vault "${vault.name}"`, vault.vault, "does not exist");
      continue;
    }

    // "The account exists" is not a match. Without decoding it, swapping the
    // manifest address for any funded account passes, and a changed admin,
    // operator or rate manager goes unreported - which is the whole point of
    // recording them.
    const owner = (account as { owner: PublicKey }).owner;
    if (programId === null) {
      // No usable program id recorded, already reported above. Decoding is
      // still worth doing; only the ownership check needs one.
      ok(`vault "${vault.name}" exists`);
      continue;
    }
    if (!owner.equals(programId)) {
      bad(`vault "${vault.name}" owner`, programId.toBase58(), owner.toBase58());
      continue;
    }
    let onChain: ReturnType<typeof decodeVault> | null = null;
    try {
      onChain = decodeVault((account as { data: Buffer }).data);
    } catch {
      bad(`vault "${vault.name}"`, vault.vault, "exists but is not a Vault account");
      continue;
    }

    ok(`vault "${vault.name}" exists`);
    const field = (what: string, recorded: string | null, live: string | null): void => {
      if (recorded !== live) {
        bad(`vault "${vault.name}" ${what}`, recorded ?? "unset", live ?? "unset");
      }
    };
    field("name", vault.name, onChain.name);
    field("admin", vault.admin, onChain.admin.toBase58());
    field("operator", vault.operator, onChain.operator.toBase58());
    field("rate manager", vault.rateManager, orNull(onChain.rateManager));
    field("collateral mint", vault.collateralMint, onChain.collateralMint.toBase58());
    field("share mint", vault.shareMint, onChain.shareMint.toBase58());
  }

  return mismatches;
}

// --- main ------------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { cluster } = opts;
  const relative = manifestPath(cluster).replace(`${WORKSPACE_DIR}/`, "");

  step(`Deployment manifest for ${cluster}`);
  const manifest = readManifest(cluster);
  if (!manifest.program && !manifest.protocolConfig && !manifest.tokens && !manifest.vaults) {
    die(
      `nothing recorded for ${cluster} (${relative} is missing or empty).\n` +
        `       Deploy first:  yarn deploy --cluster ${cluster}`,
    );
  }
  info(`  ${dim(relative)}`);
  info(`  ${dim(rpcUrlFor(cluster))}`);
  info("");
  show(manifest, cluster);

  if (!opts.verify) {
    info(dim("  Re-run with --verify to check these against the chain."));
    return;
  }

  step("Verifying against the chain");
  const mismatches = await verifyAgainstChain(manifest, cluster);
  info("");
  if (mismatches > 0) {
    die(`${mismatches} mismatch(es) between the manifest and the chain`);
  }
  info(`${green(bold("  Everything matches"))} on ${cluster}`);
}

runMain(main);
