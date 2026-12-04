/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * The vault's sub-account list: the curator addresses the operator may send
 * collateral to with `withdraw_from_vault_without_redeeming_shares`.
 *
 * Listing an address is what lets vault collateral leave without shares being
 * burned, so the list is the boundary between the vault and whoever trades
 * its funds. Only the vault admin can change it.
 *
 * The program refuses to list an address that already holds a role on the
 * vault, and refuses a blacklisted one, so that no single key can both
 * authorise a transfer and receive it. Removal is unguarded on purpose: an
 * address that took a role after being listed must still be removable.
 */

import {
  type Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import { createInterface } from "node:readline/promises";

import {
  type Cluster,
  CLUSTERS,
  rpcUrlFor,
  assertProgramDeployed,
  bold,
  connect,
  die,
  dim,
  eventCpiAccounts,
  green,
  info,
  instructionDiscriminator,
  loadEnvFile,
  ok,
  protocolConfigPda,
  red,
  readAnchorToml,
  resolveProgramId,
  resolveWallet,
  runMain,
  step,
  vaultPdas,
  warn,
  yellow,
} from "./common";
import { decodeVault, resolveShareMint } from "./vault";

/** `MAX_SUB_ACCOUNTS` in programs/ember-vaults/src/constants.rs. */
const MAX_SUB_ACCOUNTS = 16;

const USAGE = `Manage a vault's sub-account list.

Usage
  yarn sub-account show   --cluster <name> [--vault <v>]
  yarn sub-account add    --cluster <name> [--vault <v>] --account <pubkey>
  yarn sub-account remove --cluster <name> [--vault <v>] --account <pubkey>

Commands
  show     The current list, and how much room is left.
  add      List an address. Admin-signed.
  remove   Take an address off the list. Admin-signed.

A listed sub-account can receive vault collateral without shares being burned.
Removing one does not recall what it already holds.

Options
  -c, --cluster <name>    Target cluster. Never defaulted.
  -v, --vault <v>         The vault: its share mint, its vault account, or
                          the name it was created with. The last two come from
                          the cluster's manifest. Default: the manifest's only
                          vault, if there is exactly one.
  -a, --account <pubkey>  The sub-account to add or remove.
  -w, --wallet <path>     Signer. Must be the vault admin.
  -e, --env-file <path>   Env file. Default: solana/.env if it exists.
  -u, --url <rpc-url>     RPC endpoint.
  -p, --program-id <pubkey>  Default: [programs.<cluster>] in Anchor.toml.
      --dry-run           Simulate, send nothing.
  -y, --yes               Skip the confirmation prompt. Ignored on mainnet.
  -h, --help              Show this help.

Exit codes
  0 success    1 error or aborted`;

type Command = "show" | "add" | "remove";

interface Options {
  command: Command;
  cluster: Cluster;
  vault?: string;
  account?: string;
  wallet?: string;
  envFile?: string;
  url?: string;
  programId?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

function parseArgs(argv: string[]): Options {
  const command = argv[0];
  if (command === "-h" || command === "--help" || command === undefined) {
    info(USAGE);
    process.exit(command === undefined ? 1 : 0);
  }
  if (!["show", "add", "remove"].includes(command)) {
    info(USAGE);
    info("");
    die(`unknown command: ${command}`);
  }

  const o: Options = {
    command: command as Command,
    cluster: "localnet",
    dryRun: false,
    assumeYes: false,
  };
  let cluster: string | undefined;

  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c": case "--cluster": cluster = next(i, arg); i++; break;
      case "-v": case "--vault": o.vault = next(i, arg); i++; break;
      case "-a": case "--account": o.account = next(i, arg); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, arg); i++; break;
      case "-e": case "--env-file": o.envFile = next(i, arg); i++; break;
      case "-u": case "--url": o.url = next(i, arg); i++; break;
      case "-p": case "--program-id": o.programId = next(i, arg); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }

  if (!cluster) {
    info(USAGE);
    info("");
    die("--cluster is required");
  }
  if (!CLUSTERS.includes(cluster as Cluster)) {
    die(`unknown cluster '${cluster}' (expected ${CLUSTERS.join(", ")})`);
  }
  o.cluster = cluster as Cluster;

  if (o.command === "show") {
    if (o.account) die("--account is not used by show");
  } else if (!o.account) {
    die(`--account is required for ${o.command}`);
  }
  return o;
}

function pubkey(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    return die(`${what}: '${value}' is not a public key`);
  }
}

function row(label: string, value: string): void {
  info(`  ${label.padEnd(16)}${value}`);
}

/**
 * Mainnet demands the command typed back and ignores `--yes`: a sub-account is
 * an address vault collateral can be sent to, so adding one is not something
 * to do because a flag was left in a shell history.
 */
async function confirm(cluster: Cluster, what: string, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This ${what}s a sub-account on MAINNET.`)));
      const reply = await rl.question(`Type ${bold(what)} to continue: `);
      if (reply.trim() !== what) die("aborted");
      return;
    }
    if (assumeYes) return;
    const reply = await rl.question(`${what} on ${cluster}? [y/N] `);
    if (!/^y$/i.test(reply.trim())) die("aborted");
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  loadEnvFile(opts.envFile);

  const { cluster } = opts;
  const anchorToml = readAnchorToml();
  const programId = resolveProgramId(opts.programId, anchorToml, cluster);
  const rpcUrl = opts.url ?? rpcUrlFor(cluster);
  const connection = await connect(cluster, rpcUrl);
  await assertProgramDeployed(connection, programId, cluster);

  const shareMint = resolveShareMint(cluster, opts.vault);
  const { vault } = vaultPdas(programId, shareMint);
  const vaultInfo = await connection.getAccountInfo(vault);
  if (!vaultInfo) {
    // --vault is the share mint, but the vault account is the address most
    // things else call "the vault" - it is the event's vault_id and the
    // manifest's `vault`. Say so rather than reporting a derived PDA nobody
    // asked about.
    const asVault = await connection.getAccountInfo(shareMint);
    let itsShareMint: PublicKey | null = null;
    if (asVault?.owner.equals(programId)) {
      // `die` throws, so it must stay out of this try: inside it, the catch
      // meant to absorb a failed decode would swallow the message instead.
      try {
        itsShareMint = decodeVault(asVault.data).shareMint;
      } catch {
        itsShareMint = null;
      }
    }
    if (itsShareMint) {
      die(
        `${shareMint.toBase58()} is the vault account, not its share mint.\n` +
          `       --vault takes the share mint. For this vault that is:\n` +
          `         ${itsShareMint.toBase58()}`,
      );
    }
    die(`no vault for share mint ${shareMint.toBase58()} (looked at ${vault.toBase58()})`);
  }
  const state = decodeVault(vaultInfo.data);

  step("Vault");
  row("share mint", shareMint.toBase58());
  row("vault", vault.toBase58());
  row("name", state.name);
  row("admin", state.admin.toBase58());

  step(`Sub-accounts (${state.subAccounts.length}/${MAX_SUB_ACCOUNTS})`);
  if (state.subAccounts.length === 0) {
    info(`  ${dim("none")}`);
  } else {
    for (const [i, a] of state.subAccounts.entries()) {
      info(`  ${String(i).padStart(2)}  ${a.toBase58()}`);
    }
  }

  if (opts.command === "show") return;

  const account = pubkey(opts.account as string, "--account");
  const adding = opts.command === "add";
  const listed = state.subAccounts.some((a) => a.equals(account));

  // Each of these is a `require!` in set_sub_account or update_accounts.
  // Checking here turns a bare error code from simulation into a sentence
  // naming the account, before anything is signed.
  if (adding) {
    if (listed) die(`${account.toBase58()} is already a sub-account`);
    if (state.subAccounts.length >= MAX_SUB_ACCOUNTS) {
      die(`the list is full (${MAX_SUB_ACCOUNTS}); remove one first`);
    }
    if (account.equals(PublicKey.default)) die("--account cannot be the default pubkey");
    if (state.blacklisted.some((a) => a.equals(account))) {
      die(`${account.toBase58()} is blacklisted on this vault`);
    }
    for (const [role, key] of [
      ["admin", state.admin],
      ["operator", state.operator],
      ["rate manager", state.rateManager],
    ] as const) {
      if (account.equals(key)) {
        die(
          `${account.toBase58()} is the vault's ${role}.\n` +
            `       A sub-account receives collateral the operator sends out, so it must\n` +
            `       not be a key that can authorise sending it.`,
        );
      }
    }
  } else if (!listed) {
    die(`${account.toBase58()} is not a sub-account of this vault`);
  }

  const { wallet, source } = resolveWallet(opts.wallet, anchorToml);
  info(dim(`  signer: ${wallet.publicKey.toBase58()} (${source})`));
  if (!wallet.publicKey.equals(state.admin)) {
    die(
      `set_sub_account must be signed by the vault admin.\n` +
        `       admin:  ${state.admin.toBase58()}\n` +
        `       wallet: ${wallet.publicKey.toBase58()}`,
    );
  }

  step(opts.command === "add" ? "Adding" : "Removing");
  row("account", account.toBase58());
  row("signer", wallet.publicKey.toBase58());
  if (!adding) {
    warn(
      "removing a sub-account does not recall collateral it already holds;\n" +
        "         it only stops further transfers to it",
    );
  }

  const ix = new TransactionInstruction({
    programId,
    // Order must match `VaultAdminOp` in instructions/vault_admin.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([
      instructionDiscriminator("set_sub_account"),
      account.toBuffer(),
      Buffer.from([adding ? 1 : 0]),
    ]),
  });

  await send(connection, ix, wallet, cluster, opts, opts.command);
}

async function send(
  connection: Connection,
  ix: TransactionInstruction,
  wallet: Keypair,
  cluster: Cluster,
  opts: Options,
  what: string,
): Promise<void> {
  const tx = new Transaction().add(ix);
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  info("");
  step(`Simulating ${what}`);
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err) {
    for (const l of sim.value.logs ?? []) info(dim(`       ${l}`));
    die(`simulation failed: ${JSON.stringify(sim.value.err)}`);
  }
  ok(`simulation passed (${sim.value.unitsConsumed?.toLocaleString("en-US") ?? "?"} CU)`);

  if (opts.dryRun) {
    step("Dry run - nothing sent");
    return;
  }

  await confirm(cluster, what, opts.assumeYes);

  step(`Sending ${what} on ${cluster}`);
  try {
    const signature = await sendAndConfirmTransaction(connection, tx, [wallet]);
    ok(`signature: ${signature}`);
  } catch (e) {
    die(`${what} failed: ${(e as Error).message}`);
  }

  const after = await connection.getAccountInfo(ix.keys[1]?.pubkey as PublicKey);
  if (after) {
    const list = decodeVault(after.data).subAccounts;
    step(`Sub-accounts now (${list.length}/${MAX_SUB_ACCOUNTS})`);
    if (list.length === 0) info(`  ${dim("none")}`);
    for (const [i, a] of list.entries()) {
      info(`  ${String(i).padStart(2)}  ${green(a.toBase58())}`);
    }
  } else {
    warn(`could not read the vault back; check with ${yellow("yarn sub-account show")}`);
  }
}

runMain(main);
