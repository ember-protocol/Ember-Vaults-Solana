/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.
*/

/**
 * Freeze, thaw and seize shares on a permissioned vault.
 *
 * Only works on a vault created with `permissioned: true`, which required the
 * share mint to name the vault PDA as its freeze authority when the MINT was
 * made. That cannot be arranged afterwards, so a vault is either permissioned
 * from birth or never.
 *
 *   yarn permissioned show   --cluster localnet [--vault <vault>]
 *   yarn permissioned freeze --cluster localnet [--vault <vault>] --account <token account>
 *   yarn permissioned thaw   --cluster localnet [--vault <vault>] --account <token account>
 *   yarn permissioned seize  --cluster localnet [--vault <vault>] --account <a> --amount <n> [--to <token account>]
 *
 * `seize` burns by default. With `--to` it transfers instead, which keeps the
 * share supply intact; a burn drops it and leaves the collateral behind as
 * surplus that only reaches holders if the rate manager LOWERS the rate -
 * redemption pays `shares / rate`, so a lower rate is more collateral each.
 *
 * The holder's account is frozen and thawed around a seizure automatically: a
 * permanent delegate cannot touch a frozen account, so the instruction thaws,
 * acts, and restores whatever state it found.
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
  TOKEN_2022_PROGRAM_ID,
  assertProgramDeployed,
  bold,
  connect,
  die,
  dim,
  eventCpiAccounts,
  fetchProtocolConfig,
  green,
  info,
  instructionDiscriminator,
  loadEnvFile,
  ok,
  permanentDelegateOf,
  protocolConfigPda,
  red,
  readAnchorToml,
  resolveProgramId,
  runMain,
  resolveWallet,
  step,
  u64le,
  vaultPdas,
  warn,
  yellow,
} from "./common";
import { decodeVault, resolveShareMint } from "./vault";

const USAGE = `Freeze, thaw and seize shares on a permissioned vault.

Usage
  yarn permissioned show   --cluster <name> [--vault <vault>]
  yarn permissioned freeze --cluster <name> [--vault <vault>] --account <token account>
  yarn permissioned thaw   --cluster <name> [--vault <vault>] --account <token account>
  yarn permissioned seize  --cluster <name> [--vault <vault>] --account <a> --amount <n> [--to <b>]

Commands
  show     Whether the vault is permissioned, and the share mint's authorities.
  freeze   Make one share account immobile. Admin- or guardian-signed.
  thaw     Undo a freeze.
  seize    Take shares from a holder. Burns them, or transfers with --to.

Options
  -c, --cluster <name>    Target cluster. Never defaulted.
  -v, --vault <vault>     The vault: its name, its share mint, or its vault
                          account. Optional when the cluster records one vault.
  -a, --account <pubkey>  The holder's share token account.
  -n, --amount <n>        Shares to seize, in base units. (seize)
      --to <pubkey>       Transfer the seized shares here instead of burning.
  -w, --wallet <path>     Signer. The vault admin or the protocol guardian for
                          freeze/thaw; the vault admin alone for seize.
  -e, --env-file <path>   Env file. Default: solana/.env if it exists.
  -u, --url <rpc-url>     RPC endpoint.
      --dry-run           Simulate, send nothing.
  -y, --yes               Skip the confirmation prompt.
  -h, --help              Show this help.

Exit codes
  0 success    1 error or aborted`;

type Command = "show" | "freeze" | "thaw" | "seize";

interface Options {
  command: Command;
  cluster: Cluster;
  vault?: string;
  account?: string;
  to?: string;
  amount?: bigint;
  wallet?: string;
  envFile?: string;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

function parseArgs(argv: string[]): Options {
  const first = argv[0];
  if (first === undefined || first === "-h" || first === "--help") {
    info(USAGE);
    process.exit(first === undefined ? 1 : 0);
  }
  const command = first as Command;
  if (!["show", "freeze", "thaw", "seize"].includes(command)) {
    info(USAGE);
    die(`unknown command: ${command}`);
  }
  const o: Partial<Options> & { dryRun: boolean; assumeYes: boolean } = {
    dryRun: false,
    assumeYes: false,
  };
  let cluster: string | undefined;
  const rest = argv.slice(1);
  const next = (i: number, flag: string): string => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    switch (a) {
      case "-c": case "--cluster": cluster = next(i, a); i++; break;
      case "-v": case "--vault": o.vault = next(i, a); i++; break;
      case "-a": case "--account": o.account = next(i, a); i++; break;
      case "--to": o.to = next(i, a); i++; break;
      case "-n": case "--amount": o.amount = BigInt(next(i, a)); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, a); i++; break;
      case "-e": case "--env-file": o.envFile = next(i, a); i++; break;
      case "-u": case "--url": o.url = next(i, a); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: die(`unknown option: ${a}`);
    }
  }
  if (!cluster) die("--cluster is required and is never defaulted");
  if (!CLUSTERS.includes(cluster as Cluster)) die(`unknown cluster: ${cluster}`);
  o.command = command;
  o.cluster = cluster as Cluster;
  return o as Options;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const envPath = loadEnvFile(opts.envFile);
  if (envPath) info(dim(`env: ${envPath}`));

  const cluster = opts.cluster;
  const anchorToml = readAnchorToml();
  const programId = resolveProgramId(undefined, anchorToml, cluster);
  const connection = await connect(cluster, opts.url ?? rpcUrlFor(cluster));
  await assertProgramDeployed(connection, programId, cluster);

  const shareMint = resolveShareMint(cluster, opts.vault);
  const { vault } = vaultPdas(programId, shareMint);

  const vaultInfo = await connection.getAccountInfo(vault);
  if (!vaultInfo) die(`no vault at ${vault.toBase58()} (share mint ${shareMint.toBase58()})`);
  const state = decodeVault(vaultInfo.data);

  const mintInfo = await connection.getAccountInfo(shareMint);
  if (!mintInfo) die(`share mint ${shareMint.toBase58()} does not exist`);
  const shareTokenProgram = mintInfo.owner;

  info("");
  info(bold(`  ${state.name}`));
  row("share mint", shareMint.toBase58());
  row("vault", vault.toBase58());
  row("permissioned", state.permissioned ? green("yes") : yellow("no"));
  const isToken2022 = shareTokenProgram.equals(TOKEN_2022_PROGRAM_ID);
  row("token program", `${isToken2022 ? "Token-2022" : "SPL Token"}  ${dim(shareTokenProgram.toBase58())}`);

  // Seizure needs the vault to be the mint's permanent delegate, which only
  // Token-2022 can carry and only from the moment the mint was created. A
  // permissioned vault without one freezes and thaws but can never seize, so
  // say which kind this is before anyone plans around it.
  const delegate = permanentDelegateOf(mintInfo.data, shareTokenProgram);
  const canSeize = delegate !== null && delegate.equals(vault);
  if (state.permissioned) {
    row("permanent delegate", canSeize ? green("the vault") : dim("none"));
    row("available", canSeize ? "freeze, thaw, seize" : "freeze, thaw");
  }

  if (opts.command === "show") {
    info("");
    if (!state.permissioned) {
      info("  This vault's shares are freely transferable. Freeze, thaw and");
      info("  seizure are unavailable and cannot be enabled: the share mint has");
      info("  no freeze authority and can never be given one.");
    } else if (!canSeize) {
      info("  Shares can be frozen and thawed, but never seized: the share mint");
      info(`  carries no permanent delegate${isToken2022 ? "" : ", and a classic SPL mint cannot"}.`);
      info("  A permanent delegate is settable only while a mint is being created,");
      info("  so this is fixed for the life of the vault.");
    } else {
      info("  Shares can be frozen, thawed and seized. The vault is the mint's");
      info("  freeze authority and its permanent delegate, so it can act on any");
      info("  holder's account whatever its state.");
    }
    return;
  }

  if (!state.permissioned) {
    die(
      `this vault is not permissioned, so shares cannot be frozen or seized.\n` +
        `       It cannot be made permissioned either: that needed the share mint to\n` +
        `       name the vault as its freeze authority when the MINT was created.`,
    );
  }

  if (opts.command === "seize" && !canSeize) {
    die(
      `this vault's share mint has no permanent delegate, so shares cannot be seized.\n` +
        `       ${isToken2022 ? "The mint was initialized without the extension." : "Its share mint is classic SPL, which cannot carry one."}\n` +
        `       Freeze and thaw still work. The program would reject this with\n` +
        `       PermanentDelegateMissing (8110).`,
    );
  }

  if (!opts.account) die("--account is required (the holder's share token account)");
  const account = new PublicKey(opts.account);

  const { wallet, source } = resolveWallet(opts.wallet, anchorToml);
  info(dim(`  signer: ${wallet.publicKey.toBase58()} (${source})`));

  // The program accepts either key on freeze/thaw and the vault admin alone
  // on seize. Resolve which one this wallet is from chain state rather than
  // taking it on trust from a flag, so a wrong signer fails here with a name
  // rather than on-chain as 8000.
  const config = await fetchProtocolConfig(connection, programId);
  const isAdmin = wallet.publicKey.equals(state.admin);
  const isGuardian = config !== null && !config.guardian.equals(PublicKey.default)
    && wallet.publicKey.equals(config.guardian);
  const role = isAdmin ? "vault admin" : isGuardian ? "protocol guardian" : null;
  if (role === null) {
    die(
      `this wallet is neither the vault admin nor the protocol guardian.\n` +
        `       vault admin: ${state.admin.toBase58()}\n` +
        `       guardian:    ${config?.guardian.toBase58() ?? "<protocol not initialized>"}`,
    );
  }
  if (opts.command === "seize" && !isAdmin) {
    die("seize is vault-admin only; the guardian can freeze but not seize");
  }
  row("signing as", role as string);

  const ix =
    opts.command === "seize"
      ? buildSeize(programId, vault, shareMint, account, opts, shareTokenProgram, wallet)
      : buildFreeze(programId, vault, shareMint, account, opts, shareTokenProgram, wallet);

  await runIx(connection, ix, wallet, cluster, opts, opts.command);
}

const row = (k: string, v: string) => info(`  ${k.padEnd(20)}${v}`);

/**
 * The prompt `--yes` skips, matching `scripts/guardian.ts`.
 *
 * Mainnet demands the command typed back and ignores `--yes`: freezing a
 * holder, and above all burning their shares, is not something to do because
 * a flag was left in a shell history.
 */
async function confirm(cluster: Cluster, what: string, assumeYes: boolean): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (cluster === "mainnet") {
      info(red(bold(`This ${what}s shares on MAINNET.`)));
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

function buildFreeze(
  programId: PublicKey,
  vault: PublicKey,
  shareMint: PublicKey,
  account: PublicKey,
  opts: Options,
  shareTokenProgram: PublicKey,
  wallet: Keypair,
): TransactionInstruction {
  const frozen = opts.command === "freeze";
  row("action", frozen ? "freeze" : "thaw");
  return new TransactionInstruction({
    programId,
    // Order must match `ShareAccountOp` in instructions/permissioned.rs.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: shareMint, isSigner: false, isWritable: false },
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([
      instructionDiscriminator("set_share_account_frozen"),
      Buffer.from([frozen ? 1 : 0]),
    ]),
  });
}

function buildSeize(
  programId: PublicKey,
  vault: PublicKey,
  shareMint: PublicKey,
  account: PublicKey,
  opts: Options,
  shareTokenProgram: PublicKey,
  wallet: Keypair,
): TransactionInstruction {
  if (opts.amount === undefined || opts.amount <= 0n) die("--amount must be above 0");
  const burn = opts.to === undefined;
  const destination = burn ? null : new PublicKey(opts.to!);
  row("action", burn ? "seize and burn" : `seize to ${destination!.toBase58()}`);
  row("amount", opts.amount.toString());
  if (burn) {
    warn(
      "burning drops the share supply and leaves the collateral behind it in the\n" +
        "       vault. Redemption is priced by the managed rate, not pro rata, so that\n" +
        "       surplus reaches no one until the rate manager LOWERS the rate: a\n" +
        "       redemption pays shares / rate, so a lower rate pays more per share.",
    );
  }
  return new TransactionInstruction({
    programId,
    // Order must match `SeizeShares` in instructions/permissioned.rs. The
    // optional destination is passed as the program id when absent, which is
    // how Anchor encodes a `None` account.
    keys: [
      { pubkey: protocolConfigPda(programId), isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: shareMint, isSigner: false, isWritable: true },
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: destination ?? programId, isSigner: false, isWritable: destination !== null },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: shareTokenProgram, isSigner: false, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([
      instructionDiscriminator("seize_shares"),
      u64le(opts.amount),
      Buffer.from([burn ? 1 : 0]),
    ]),
  });
}

async function runIx(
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

  // Every command that reaches here moves or immobilizes someone else's
  // shares, and a burn cannot be undone. `-y` is advertised, so there has to
  // be something for it to skip. Mainnet is never skippable, as elsewhere.
  await confirm(cluster, what, opts.assumeYes);

  step(`Sending ${what} on ${cluster}`);
  try {
    const signature = await sendAndConfirmTransaction(connection, tx, [wallet]);
    ok(`signature: ${signature}`);
  } catch (e) {
    die(`${what} failed: ${(e as Error).message}`);
  }
}

runMain(main);
