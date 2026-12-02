/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Create a vault's deposit parking lot, and bind it to the vault.
 *
 *   yarn parking-lot show   --cluster testnet --vault <share-mint>
 *   yarn parking-lot create --cluster testnet --vault <share-mint> --operator <pubkey>
 *   yarn parking-lot bind   --cluster testnet --vault <share-mint>
 *
 * WHAT A PARKING LOT IS. A queue in front of the vault. A depositor pays
 * collateral into the lot's escrow and gets a sequence number, not shares; the
 * lot's operator later calls `parking_lot_process_deposits` to move parked
 * collateral into the vault and mint shares at the rate prevailing THEN. Until
 * that runs, the depositor holds a claim on the escrow and can cancel it.
 *
 * It exists so deposits can be accepted while the vault itself cannot take
 * them — capacity, a rate update window, an operator batching for cost. The
 * lot is per vault: seeds are `["parking_lot", vault]`, so one vault has at
 * most one, and the address is defined whether or not an account sits there.
 *
 * TWO STEPS, TWO ROLES. Creating the lot does not wire it up:
 *
 *   1. `create_parking_lot`  PROTOCOL-ADMIN gated. Creates the lot account and
 *                            its escrow token account, and sets the operator.
 *   2. `set_parking_lot`     VAULT-ADMIN gated. Points `vault.parking_lot` at
 *                            it. Until this lands the lot exists but nothing
 *                            reads it.
 *
 * `create` runs step 1 and then offers step 2; `bind` runs step 2 alone, which
 * is what you want when the two roles are different keys. On this deployment
 * they are the same key, so `create` does both in one go.
 *
 * THE OPERATOR IS NOT THE VAULT'S OPERATOR. `create_parking_lot` takes its own
 * operator pubkey, stored on the lot. It can be the vault's operator and
 * usually is, but the program does not require it and never reads one from the
 * other. `--operator` with no value reads the vault's operator from the
 * manifest; pass a pubkey to use a different key. It cannot be the default
 * pubkey — the program rejects that with `ParkingLotInvalidAccount`.
 *
 * WHAT IT TAKES TO UNDO. A lot's address is derived from the vault, so there
 * is only ever one per vault and rebuilding means closing the old one first:
 * `unbind`, drain the queue with `process`, then `close`. `close_parking_lot`
 * refuses while the vault still points at the lot, while anything is queued,
 * and while any refund is still claimable - and a claim can only be cleared by
 * the depositor who owns it. Creating one on the wrong vault costs rent and a
 * round trip through that sequence; it does not endanger funds.
 */

import {
  type AccountMeta,
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  type Cluster,
  EXPLORER_SUFFIX,
  RPC_URL,
  accountDiscriminator,
  assertProgramDeployed,
  associatedTokenAddress,
  bold,
  connect,
  createAssociatedTokenAccountIdempotent,
  cyan,
  decodeMint,
  depositRequestPda,
  fetchParkedRequests,
  dim,
  die,
  eventCpiAccounts,
  fetchProtocolConfig,
  formatUnits,
  green,
  info,
  instructionDiscriminator,
  isListed,
  loadEnvFile,
  ok,
  parkingLotPdas,
  parkingLotUserPda,
  parseCluster,
  parsePubkey,
  parseUnits,
  printTxLogs,
  protocolConfigPda,
  readAnchorToml,
  red,
  resolveKeypair,
  resolveProgramId,
  resolveWallet,
  runMain,
  step,
  u64le,
  vaultAccountPda,
  vaultPdas,
  warn,
  yellow,
  MAX_DEPOSITS_PER_BATCH,
} from "./common";
import { decodeVault, fetchVaultAccount } from "./vault";
import { readManifest, updateManifest } from "./deployments";

const SYSTEM_PROGRAM = new PublicKey("11111111111111111111111111111111");


type Command = "show" | "create" | "bind" | "unbind" | "set-operator" | "deposit" | "process" | "close";

interface Options {
  command: Command;
  cluster: Cluster;
  vault?: string;
  operator?: string;
  useVaultOperator: boolean;
  amount?: string;
  receiver?: string;
  count?: string;
  operatorKeypair?: string;
  rentRecipient?: string;
  surplusDestination?: string;
  envFile?: string;
  wallet?: string;
  url?: string;
  dryRun: boolean;
  assumeYes: boolean;
}

const USAGE = `Create a vault's deposit parking lot and bind it to the vault.

Usage
  yarn parking-lot show         --cluster <name> --vault <share-mint> [options]
  yarn parking-lot create       --cluster <name> --vault <share-mint> [--operator <pubkey>] [options]
  yarn parking-lot bind         --cluster <name> --vault <share-mint> [options]
  yarn parking-lot set-operator --cluster <name> --vault <share-mint> --operator <pubkey> [options]
  yarn parking-lot deposit      --cluster <name> --vault <share-mint> --amount <n> [options]
  yarn parking-lot process      --cluster <name> --vault <share-mint> [--count <n>] [options]
  yarn parking-lot unbind       --cluster <name> --vault <share-mint> [options]
  yarn parking-lot close        --cluster <name> --vault <share-mint> [options]

Commands
  show          Print the lot's address, whether it exists, and its state.
  create        create_parking_lot (protocol admin), then offer to bind it.
  bind          set_parking_lot (vault admin) only.
  unbind        set_parking_lot with the default pubkey (vault admin). Clears
                vault.parking_lot, which close requires. Parked requests are
                untouched; nothing can be forwarded while unbound.
  set-operator  parking_lot_set_operator (vault admin). Rotates who may process.
  deposit       parking_lot_deposit. Escrows collateral and takes a queue slot.
  process       parking_lot_process_deposits (lot operator). Drains the head of
                the queue into the vault, minting shares at the rate prevailing
                now rather than at park time.
  close         close_parking_lot (protocol admin). Closes a lot that owes
                nobody anything, freeing its address so a fresh one can be
                created there. The lot's address is derived from the vault, so
                this is the only way to rebuild one. Unbind it first, settle
                the queue out and clear the allow list; the escrow's surplus,
                if anyone transferred into it, is swept on the way.

Required
  -c, --cluster <name>     Target cluster. Never defaulted.
  -v, --vault <share-mint> The vault's share mint, or its name in the manifest.

Options
  -o, --operator <pubkey>  create / set-operator: the lot's operator. For
                           create, default: the vault's operator from
                           deployments/<cluster>.json.
  -a, --amount <n>         deposit: collateral to park, in whole tokens.
      --receiver <pubkey>  deposit: who receives the shares when the request is
                           forwarded. Default: the depositor.
      --rent-recipient <pubkey>
                           close: takes the lot's and the escrow's rent.
                           Default: the signing wallet.
      --surplus-destination <pubkey>
                           close: takes anything left in the escrow. Default:
                           the rent recipient's collateral token account.
  -n, --count <n>          process: how many requests to settle. Default: every
                           pending one, capped at the program's batch maximum.
      --operator-keypair <path>
                           process: the lot operator's keypair, which must sign.
                           Default: $EMBER_OPERATOR, else the wallet.
  -e, --env-file <path>    Env file. Default: solana/.env if it exists.
  -w, --wallet <path>      Signer / payer. Default: the Anchor.toml wallet.
  -u, --url <rpc-url>      RPC endpoint. Default: the cluster's public one.
      --dry-run            Validate and simulate, send nothing.
  -y, --yes                Skip the confirmation prompt. Ignored on mainnet.
  -h, --help               Show this help.

Exit codes
  0 success    1 error or aborted`;

function parseArgs(argv: string[]): Options {
  const o: Partial<Options> & {
    dryRun: boolean;
    assumeYes: boolean;
    useVaultOperator: boolean;
  } = { dryRun: false, assumeYes: false, useVaultOperator: true };
  let cluster: string | undefined;
  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v;
  };
  const cmd = argv[0];
  if (cmd === "-h" || cmd === "--help" || cmd === undefined) {
    info(USAGE);
    process.exit(cmd === undefined ? 1 : 0);
  }
  const commands: Command[] = ["show", "create", "bind", "unbind", "set-operator", "deposit", "process", "close"];
  if (!commands.includes(cmd as Command)) {
    die(`unknown command "${cmd}". One of: ${commands.join(", ")}`);
  }
  o.command = cmd as Command;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-c": case "--cluster": cluster = next(i, a); i++; break;
      case "-v": case "--vault": o.vault = next(i, a); i++; break;
      case "-o": case "--operator":
        o.operator = next(i, a); o.useVaultOperator = false; i++; break;
      case "-a": case "--amount": o.amount = next(i, a); i++; break;
      case "--receiver": o.receiver = next(i, a); i++; break;
      case "-n": case "--count": o.count = next(i, a); i++; break;
      case "--operator-keypair": o.operatorKeypair = next(i, a); i++; break;
      case "--rent-recipient": o.rentRecipient = next(i, a); i++; break;
      case "--surplus-destination": o.surplusDestination = next(i, a); i++; break;
      case "-e": case "--env-file": o.envFile = next(i, a); i++; break;
      case "-w": case "--wallet": o.wallet = next(i, a); i++; break;
      case "-u": case "--url": o.url = next(i, a); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "-y": case "--yes": o.assumeYes = true; break;
      case "-h": case "--help": info(USAGE); process.exit(0);
      default: die(`unknown option "${a}"`);
    }
  }
  if (!cluster) die("--cluster is required and is never defaulted");
  if (!o.vault) die("--vault is required (the share mint, or the vault's name)");
  if (o.command === "set-operator" && !o.operator) {
    die("--operator <pubkey> is required for set-operator");
  }
  if (o.command === "deposit" && !o.amount) die("--amount is required for deposit");
  o.cluster = parseCluster(cluster);
  return o as Options;
}

const row = (k: string, v: string) => info(`  ${k.padEnd(22)}${v}`);

/** Resolve `--vault` as a share mint, or as a vault name in the manifest. */
function resolveVault(cluster: Cluster, value: string): { shareMint: PublicKey; name: string } {
  const manifest = readManifest(cluster);
  const vaults = manifest.vaults ?? {};
  const direct = vaults[value];
  if (direct) return { shareMint: new PublicKey(value), name: direct.name };
  for (const [mint, rec] of Object.entries(vaults)) {
    if (rec.name === value) return { shareMint: new PublicKey(mint), name: rec.name };
  }
  const known = Object.keys(vaults);
  try {
    return { shareMint: parsePubkey(value, "--vault"), name: value };
  } catch {
    return die(
      `no vault "${value}" in deployments/${cluster}.json, and it is not a pubkey.\n` +
        (known.length ? `       Known: ${known.join(", ")}` : "       The manifest has no vaults."),
    );
  }
}

/**
 * `DepositParkingLot` as laid out by Anchor: 8-byte discriminator, then the
 * fields in declaration order. Only the ones worth printing are read.
 */
function decodeLot(data: Buffer) {
  let o = 8;
  const pk = () => { const v = new PublicKey(data.subarray(o, o + 32)); o += 32; return v; };
  const u8 = () => data.readUInt8(o++);
  const u64 = () => { const v = data.readBigUInt64LE(o); o += 8; return v; };
  const u128 = () => {
    const lo = data.readBigUInt64LE(o);
    const hi = data.readBigUInt64LE(o + 8);
    o += 16;
    return (hi << 64n) | lo;
  };
  const bump = u8();
  const vault = pk();
  const operator = pk();
  const depositsPaused = u8() === 1;
  const cancellationsPaused = u8() === 1;
  const sequenceNumber = u128();
  const queueStartIndex = u128();
  const totalPendingAssets = u64();
  const totalClaimableAssets = u64();
  const depositAllowListCount = u64();
  return {
    bump, vault, operator, depositsPaused, cancellationsPaused,
    sequenceNumber, queueStartIndex, totalPendingAssets, totalClaimableAssets,
    depositAllowListCount,
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const envPath = loadEnvFile(opts.envFile);
  if (envPath) info(dim(`env: ${envPath}`));

  const cluster = opts.cluster;
  const anchorToml = readAnchorToml();
  const programId = resolveProgramId(undefined, anchorToml, cluster);
  const connection = await connect(cluster, opts.url ?? RPC_URL[cluster]);
  await assertProgramDeployed(connection, programId, cluster);

  const { shareMint, name } = resolveVault(cluster, opts.vault!);
  const { vault } = vaultPdas(programId, shareMint);
  const { parkingLot, escrow } = parkingLotPdas(programId, vault);

  const lotInfo = await connection.getAccountInfo(parkingLot);
  // Owned by the program AND carrying the right discriminator. Anyone can
  // fund a System account at this address; treating that as a live lot makes
  // `decodeLot` read past the end of an empty buffer and kills every command
  // before dispatch, `show` and `create` included.
  const lotDiscriminator = accountDiscriminator("DepositParkingLot");
  const squatted =
    lotInfo !== null &&
    (!lotInfo.owner.equals(programId) || !lotInfo.data.subarray(0, 8).equals(lotDiscriminator));
  const exists = lotInfo !== null && !squatted;

  // The vault's own record of which lot it reads, which is a separate fact
  // from whether the lot account exists.
  const vaultInfo = await connection.getAccountInfo(vault);
  if (!vaultInfo) die(`no vault at ${vault.toBase58()} (share mint ${shareMint.toBase58()})`);
  const vaultState = decodeVault(vaultInfo.data);
  const manifest = readManifest(cluster);
  const record = manifest.vaults?.[shareMint.toBase58()];

  info("");
  info(bold(`  ${name}`));
  row("share mint", shareMint.toBase58());
  row("vault", vault.toBase58());
  row("parking lot", parkingLot.toBase58());
  row("escrow", escrow.toBase58());
  row(
    "lot account",
    exists ? green("exists") : squatted ? red("occupied by a foreign account") : yellow("not created"),
  );
  // The vault's binding is a separate fact from the lot existing: a created
  // lot that nothing points at looks identical otherwise.
  row(
    "vault binding",
    vaultState.parkingLot.equals(PublicKey.default)
      ? yellow("unset")
      : vaultState.parkingLot.equals(parkingLot)
        ? green("this lot")
        : red(`another lot: ${vaultState.parkingLot.toBase58()}`),
  );
  if (exists) {
    const lot = decodeLot(lotInfo.data);
    row("lot operator", lot.operator.toBase58());
    row("deposits", lot.depositsPaused ? red("paused") : green("open"));
    row("cancellations", lot.cancellationsPaused ? red("paused") : green("open"));
    row("sequence number", lot.sequenceNumber.toString());
    row("queue start", lot.queueStartIndex.toString());
    row("pending assets", lot.totalPendingAssets.toString());
    row("claimable assets", lot.totalClaimableAssets.toString());
    row(
      "deposit allow list",
      lot.depositAllowListCount === 0n
        ? green("open to all")
        : yellow(`${lot.depositAllowListCount} listed`),
    );
  }
  info("");

  if (opts.command === "show") return;

  const { wallet, source } = resolveWallet(opts.wallet, anchorToml);
  const config = await fetchProtocolConfig(connection, programId);
  if (!config) die("no ProtocolConfig on chain; run initialize-protocol first");
  info(dim(`  signer: ${wallet.publicKey.toBase58()} (${source})`));
  const configPda = protocolConfigPda(programId);

  /** The lot's four admin settings share one account list. */
  const lotSetting = (instruction: string, signer: PublicKey, arg: Buffer) =>
    new TransactionInstruction({
      programId,
      // Order must match `ParkingLotVaultOp` in instructions/parking_lot.rs.
      keys: [
        { pubkey: configPda, isSigner: false, isWritable: false },
        { pubkey: vault, isSigner: false, isWritable: false },
        { pubkey: parkingLot, isSigner: false, isWritable: true },
        { pubkey: signer, isSigner: true, isWritable: false },
        ...eventCpiAccounts(programId),
      ],
      data: Buffer.concat([instructionDiscriminator(instruction), arg]),
    });

  // --- set-operator -------------------------------------------------------
  if (opts.command === "close") {
    if (!exists) die(`no parking lot at ${parkingLot.toBase58()}; nothing to close`);
    const lot = decodeLot(lotInfo.data);

    if (!config.admin.equals(wallet.publicKey)) {
      die(
        `close_parking_lot is protocol-admin gated. The protocol admin is ` +
          `${config.admin.toBase58()},\n       but the wallet is ${wallet.publicKey.toBase58()}.`,
      );
    }

    const mintAccount = await connection.getAccountInfo(vaultState.collateralMint);
    if (!mintAccount) die("the vault's collateral mint is missing");
    const collateralProgram = mintAccount.owner;
    const decimals = decodeMint(mintAccount.data).decimals;

    // Every one of these is a guard in the program. Naming the failing one
    // here beats reading ParkingLotNotEmpty off a simulation.
    const blockers: string[] = [];
    if (vaultState.parkingLot.equals(parkingLot)) {
      blockers.push(
        `the vault is still bound to this lot: run "yarn parking-lot unbind --cluster ` +
          `${cluster} --vault ${shareMint.toBase58()}" first`,
      );
    }
    if (lot.queueStartIndex !== lot.sequenceNumber) {
      const left = lot.sequenceNumber - lot.queueStartIndex;
      blockers.push(`${left} slot(s) still queued: settle or let them be cancelled, then "process"`);
    }
    if (lot.totalPendingAssets !== 0n) blockers.push(`${lot.totalPendingAssets} raw still escrowed for pending requests`);
    if (lot.totalClaimableAssets !== 0n) blockers.push(`${lot.totalClaimableAssets} raw still waiting to be claimed`);
    if (lot.depositAllowListCount !== 0n) {
      blockers.push(
        `${lot.depositAllowListCount} allow-list entr(ies) remain: a lot rebuilt at this ` +
          `address would inherit them, so clear the list first`,
      );
    }
    if (blockers.length > 0) {
      die(`this lot is not finished:\n       - ${blockers.join("\n       - ")}`);
    }

    const rentRecipient = opts.rentRecipient
      ? parsePubkey(opts.rentRecipient, "--rent-recipient")
      : wallet.publicKey;
    const surplusDestination = opts.surplusDestination
      ? parsePubkey(opts.surplusDestination, "--surplus-destination")
      : associatedTokenAddress(rentRecipient, vaultState.collateralMint, collateralProgram);
    if ((await connection.getAccountInfo(surplusDestination)) === null) {
      die(
        `the surplus destination ${surplusDestination.toBase58()} does not exist. ` +
          `Create it, or pass --surplus-destination.`,
      );
    }

    const escrowBalance = await connection.getTokenAccountBalance(escrow).catch(() => null);
    const surplus = escrowBalance === null ? 0n : BigInt(escrowBalance.value.amount);

    info(bold("  Closing the parking lot"));
    row("lot", parkingLot.toBase58());
    row("rent to", rentRecipient.toBase58());
    // Anyone can transfer into the escrow, and the token program will not
    // close an account holding a balance, so the program sweeps whatever is
    // there. With the queue drained and both counters at zero it is owed to
    // nobody.
    row("escrow surplus", surplus === 0n ? dim("none") : `${formatUnits(surplus, decimals)} -> ${surplusDestination.toBase58()}`);
    info(dim("  the lot and its escrow are closed; a new lot can be created at the same address"));
    info("");

    await runIx(
      connection,
      [
        new TransactionInstruction({
          programId,
          // Order must match `CloseParkingLot` in instructions/parking_lot.rs.
          keys: [
            { pubkey: configPda, isSigner: false, isWritable: false },
            { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
            { pubkey: vault, isSigner: false, isWritable: false },
            { pubkey: rentRecipient, isSigner: false, isWritable: true },
            { pubkey: parkingLot, isSigner: false, isWritable: true },
            { pubkey: escrow, isSigner: false, isWritable: true },
            { pubkey: vaultState.collateralMint, isSigner: false, isWritable: false },
            { pubkey: surplusDestination, isSigner: false, isWritable: true },
            { pubkey: collateralProgram, isSigner: false, isWritable: false },
            ...eventCpiAccounts(programId),
          ],
          data: instructionDiscriminator("close_parking_lot"),
        }),
      ],
      [wallet],
      cluster,
      opts,
      "close_parking_lot",
    );
    if (opts.dryRun) return;

    // The accounts are gone; leaving them recorded makes `deployment --verify`
    // report drift forever and makes a rebuilt lot look like the old one.
    updateManifest(cluster, (m) => {
      const r = m.vaults?.[shareMint.toBase58()];
      if (!r) return;
      delete r.parkingLot;
      delete r.parkingLotEscrow;
      delete r.parkingLotOperator;
    });
    ok("cleared from the deployment manifest");
    return;
  }

  if (opts.command === "set-operator") {
    if (!exists) die(`no parking lot at ${parkingLot.toBase58()}; run "create" first`);
    const lot = decodeLot(lotInfo.data);
    const newOperator = parsePubkey(opts.operator!, "--operator");
    if (newOperator.equals(PublicKey.default)) {
      die("the operator cannot be the default pubkey; the program rejects it");
    }
    if (newOperator.equals(lot.operator)) {
      die(`the lot's operator is already ${newOperator.toBase58()} (ParkingLotSameValue)`);
    }
    if (!vaultState.admin.equals(wallet.publicKey)) {
      die(
        `parking_lot_set_operator is vault-admin gated. The vault admin is ` +
          `${vaultState.admin.toBase58()},\n       but the wallet is ${wallet.publicKey.toBase58()}.`,
      );
    }
    if (vaultState.blacklisted.some((a) => a.equals(newOperator))) {
      die("that address is blacklisted on this vault");
    }

    info(bold("  Rotating the lot operator"));
    row("from", lot.operator.toBase58());
    row("to", green(newOperator.toBase58()));
    info("");

    await runIx(
      connection,
      [lotSetting("parking_lot_set_operator", wallet.publicKey, newOperator.toBuffer())],
      [wallet],
      cluster,
      opts,
      "parking_lot_set_operator",
    );
    if (opts.dryRun) return;
    updateManifest(cluster, (m) => {
      const r = m.vaults?.[shareMint.toBase58()];
      if (r) r.parkingLotOperator = newOperator.toBase58();
    });
    ok("recorded in the deployment manifest");
    return;
  }

  if (opts.command === "deposit" || opts.command === "process") {
    if (!exists) die(`no parking lot at ${parkingLot.toBase58()}; run "create" first`);
    const lot = decodeLot(lotInfo.data);

    const collateralAccount = await connection.getAccountInfo(vaultState.collateralMint);
    if (!collateralAccount) die("the vault's collateral mint is missing");
    const collateralProgram = collateralAccount.owner;
    const decimals = decodeMint(collateralAccount.data).decimals;

    // --- deposit ----------------------------------------------------------
    if (opts.command === "deposit") {
      if (lot.depositsPaused) die("this lot is not accepting deposits");
      if (!vaultState.parkingLot.equals(parkingLot)) {
        // Processing reads the binding once and refunds every request in the
        // batch when it does not match, so parking here would only cost rent.
        die(
          `the vault does not read this lot: vault.parking_lot is ` +
            `${vaultState.parkingLot.equals(PublicKey.default) ? "unset" : vaultState.parkingLot.toBase58()}.\n` +
            `       Run "bind" first, or every parked request is refunded at processing.`,
        );
      }

      const depositor = wallet.publicKey;
      const receiver = opts.receiver ? parsePubkey(opts.receiver, "--receiver") : depositor;
      const amount = parseUnits(opts.amount!, decimals, "--amount");
      if (amount <= 0n) die("--amount must be above 0");

      // "Zero means open to all"; otherwise only an existing entry may park.
      const entry = parkingLotUserPda(programId, parkingLot, depositor);
      if (lot.depositAllowListCount > 0n && !(await isListed(connection, programId, entry))) {
        die(`this lot's allow list has ${lot.depositAllowListCount} entries and ${depositor.toBase58()} is not one`);
      }

      const depositorCollateral = associatedTokenAddress(depositor, vaultState.collateralMint, collateralProgram);
      const held = await connection.getAccountInfo(depositorCollateral);
      if (held === null) die(`the depositor has no ${vaultState.collateralMint.toBase58()} token account`);
      const balance = await connection.getTokenAccountBalance(depositorCollateral);
      if (BigInt(balance.value.amount) < amount) {
        die(`the depositor holds ${balance.value.uiAmountString} but is parking ${formatUnits(amount, decimals)}`);
      }

      // The queue position is still the lot's sequence number plus one, but
      // the ADDRESS comes from this depositor's own park nonce, so two people
      // parking in the same slot no longer race for one account.
      const sequenceNumber = lot.sequenceNumber + 1n;
      const depositorAccount = vaultAccountPda(programId, vault, depositor);
      const parkNonce = (await fetchVaultAccount(connection, depositorAccount))?.nextParkNonce ?? 0n;
      const request = depositRequestPda(programId, parkingLot, depositor, parkNonce);

      const shareAccount = await connection.getAccountInfo(shareMint);
      if (!shareAccount) die("the vault's share mint is missing");
      const receiverShares = associatedTokenAddress(receiver, shareMint, shareAccount.owner);
      const sharesExist = (await connection.getAccountInfo(receiverShares)) !== null;

      info(bold("  Parking a deposit"));
      row("depositor", depositor.toBase58());
      row("receiver", receiver.toBase58());
      row("amount", `${formatUnits(amount, decimals)} (${amount} raw)`);
      // An estimate: another depositor landing first moves the real position.
      // The request ADDRESS is not at risk - that comes from the park nonce
      // below, which is this depositor's own counter.
      row("sequence number", `${green(sequenceNumber.toString())} ${dim("(estimated)")}`);
      row("park nonce", parkNonce.toString());
      row("request account", request.toBase58());
      if (!sharesExist) {
        info(dim("  creating the receiver's share account first: the program"));
        info(dim("  now requires it, so the depositor pays its rent"));
      }
      info("");

      const ixs: TransactionInstruction[] = [];
      if (!sharesExist) {
        ixs.push(createAssociatedTokenAccountIdempotent(depositor, receiver, shareMint, shareAccount.owner));
      }
      ixs.push(
        new TransactionInstruction({
          programId,
          // Order must match `ParkDeposit` in instructions/parking_lot.rs.
          keys: [
            { pubkey: configPda, isSigner: false, isWritable: false },
            { pubkey: vault, isSigner: false, isWritable: false },
            { pubkey: parkingLot, isSigner: false, isWritable: true },
            { pubkey: entry, isSigner: false, isWritable: false },
            { pubkey: escrow, isSigner: false, isWritable: true },
            { pubkey: vaultState.collateralMint, isSigner: false, isWritable: false },
            { pubkey: depositor, isSigner: true, isWritable: true },
            { pubkey: depositorAccount, isSigner: false, isWritable: true },
            { pubkey: request, isSigner: false, isWritable: true },
            { pubkey: depositorCollateral, isSigner: false, isWritable: true },
            { pubkey: shareMint, isSigner: false, isWritable: false },
            { pubkey: receiverShares, isSigner: false, isWritable: false },
            { pubkey: collateralProgram, isSigner: false, isWritable: false },
            { pubkey: shareAccount.owner, isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
            ...eventCpiAccounts(programId),
          ],
          data: Buffer.concat([
            instructionDiscriminator("parking_lot_deposit"),
            u64le(amount),
            receiver.toBuffer(),
          ]),
        }),
      );

      await runIx(connection, ixs, [wallet], cluster, opts, "parking_lot_deposit");
      return;
    }

    // --- process ----------------------------------------------------------
    const operator =
      opts.operatorKeypair ?? process.env["EMBER_OPERATOR"]
        ? resolveKeypair({
            flagPath: opts.operatorKeypair,
            envName: "EMBER_OPERATOR",
            what: "lot operator",
          }).keypair
        : wallet;
    if (!operator.publicKey.equals(lot.operator)) {
      die(
        `parking_lot_process_deposits is gated on the LOT's operator, which is ` +
          `${lot.operator.toBase58()},\n       but the signer is ${operator.publicKey.toBase58()}.\n` +
          `       Pass --operator-keypair <path>, set $EMBER_OPERATOR, or rotate the lot with\n` +
          `       "set-operator". The vault's operator is a separate field and is not read here.`,
      );
    }

    const pending = lot.sequenceNumber - lot.queueStartIndex;
    if (pending === 0n) die("the queue is drained: queue_start_index already equals sequence_number");
    const asked = opts.count ? BigInt(opts.count) : pending;
    if (asked <= 0n) die("--count must be above 0");
    // What the program would walk. How much of it fits one transaction is a
    // separate question, settled below.
    const reachable = asked < pending ? asked : pending;
    const cap = BigInt(MAX_DEPOSITS_PER_BATCH);
    const wanted = reachable > cap ? cap : reachable;

    const shareAccount = await connection.getAccountInfo(shareMint);
    if (!shareAccount) die("the vault's share mint is missing");
    const shareProgram = shareAccount.owner;

    // A request's address is `[lot, depositor, nonce]`, so it cannot be
    // derived from the queue position any more: look them up and index by
    // sequence number, which is what the program checks against the head.
    const requests = await fetchParkedRequests(connection, programId, parkingLot);

    const groups: { accounts: AccountMeta[]; cancelled: boolean }[] = [];
    for (let seq = lot.queueStartIndex + 1n; seq <= lot.queueStartIndex + wanted; seq++) {
      const request = requests.get(seq);
      if (request === undefined) die(`no request account for sequence number ${seq}`);
      // Every slot costs the same five accounts whether or not it was
      // cancelled. A cancelled one uses the first two and carries the rest
      // unused, so a cancellation landing between here and the send cannot
      // shift the groups behind it.
      groups.push({
        cancelled: request.cancelled,
        accounts: [
          { pubkey: request.address, isSigner: false, isWritable: true },
          { pubkey: request.depositor, isSigner: false, isWritable: true },
          {
            pubkey: associatedTokenAddress(request.depositor, vaultState.collateralMint, collateralProgram),
            isSigner: false,
            isWritable: true,
          },
          {
            pubkey: associatedTokenAddress(request.receiver, shareMint, shareProgram),
            isSigner: false,
            isWritable: true,
          },
          { pubkey: vaultAccountPda(programId, vault, request.depositor), isSigner: false, isWritable: true },
        ],
      });
    }

    const signers = operator.publicKey.equals(wallet.publicKey) ? [wallet] : [wallet, operator];

    const ixFor = (n: number): TransactionInstruction =>
      new TransactionInstruction({
        programId,
        // Order must match `ProcessParkedDeposits` in instructions/parking_lot.rs.
        keys: [
          { pubkey: configPda, isSigner: false, isWritable: false },
          { pubkey: vault, isSigner: false, isWritable: true },
          { pubkey: parkingLot, isSigner: false, isWritable: true },
          { pubkey: escrow, isSigner: false, isWritable: true },
          { pubkey: vaultState.collateralMint, isSigner: false, isWritable: false },
          { pubkey: shareMint, isSigner: false, isWritable: true },
          { pubkey: vaultPdas(programId, shareMint).vaultCollateral, isSigner: false, isWritable: true },
          { pubkey: operator.publicKey, isSigner: true, isWritable: false },
          { pubkey: collateralProgram, isSigner: false, isWritable: false },
          { pubkey: shareProgram, isSigner: false, isWritable: false },
          ...eventCpiAccounts(programId),
          ...groups.slice(0, n).flatMap((g) => g.accounts),
        ],
        data: Buffer.concat([
          instructionDiscriminator("parking_lot_process_deposits"),
          u64le(BigInt(n)),
        ]),
      });

    /**
     * Whether a settlement of the first `n` slots fits one legacy transaction.
     *
     * The real limit, and not a function of `n` alone: a slot whose depositor
     * is new to the batch brings five accounts, 165 bytes, while one that
     * repeats a depositor already in it shares four of the five and costs 37.
     * So a batch of 10 from one depositor fits in 1,079 bytes and a batch of
     * 4 from four different ones does not fit at all, and no fixed `--count`
     * is right for both. Build the candidate and ask.
     *
     * The blockhash is a placeholder: any 32-byte value serializes to the
     * same length, and `runIx` fetches a real one to send with.
     */
    const fitsInOneTransaction = (n: number): boolean => {
      const tx = new Transaction();
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: settlementComputeUnits(n) }));
      tx.add(ixFor(n));
      tx.feePayer = signers[0]!.publicKey;
      tx.recentBlockhash = PublicKey.default.toBase58();
      try {
        tx.serialize({ requireAllSignatures: false, verifySignatures: false });
        return true;
      } catch {
        return false;
      }
    };

    let count = Number(wanted);
    while (count > 0 && !fitsInOneTransaction(count)) count--;
    if (count === 0) {
      die(
        "not even one slot fits a legacy transaction. The queue head is unusually\n" +
          "       expensive, or the vault's accounts have changed; settle it with an\n" +
          "       address lookup table.",
      );
    }

    const chosen = groups.slice(0, count);
    const cancelled = chosen.filter((g) => g.cancelled).length;
    const live = count - cancelled;

    info(bold("  Processing parked deposits"));
    row("lot operator", operator.publicKey.toBase58());
    row("queue head", lot.queueStartIndex.toString());
    row("queue tail", lot.sequenceNumber.toString());
    row("settling", `${count} slot(s): ${live} live, ${cancelled} already cancelled`);
    row("vault rate", `${vaultState.rate} (shares per unit collateral, 1e9)`);
    row("remaining accounts", (count * 5).toString());
    if (!vaultState.parkingLot.equals(parkingLot)) {
      warn("the vault does not read this lot; every request in the batch will be refunded");
    }
    if (BigInt(count) < wanted) {
      info("");
      info(
        `  ${wanted} slot(s) were in reach but only ${count} fit one transaction, because a
` +
          `  slot whose depositor is new to the batch costs five accounts and one that
` +
          `  repeats a depositor costs a fifth of that. The queue is FIFO and resumes
` +
          `  where this leaves off, so run process again for the rest - or settle a full
` +
          `  batch in one call with an address lookup table.`,
      );
    }
    info("");

    await runIx(
      connection,
      [ixFor(count)],
      signers,
      cluster,
      opts,
      "parking_lot_process_deposits",
      settlementComputeUnits(count),
    );
    return;
  }

  // --- create -------------------------------------------------------------
  if (opts.command === "create") {
    if (exists) {
      die(
        `a parking lot already exists at ${parkingLot.toBase58()}.\n` +
          `       There is no close instruction; use "bind" to point the vault at it,\n` +
          `       or "show" to read its state.`,
      );
    }
    if (!config.admin.equals(wallet.publicKey)) {
      die(
        `create_parking_lot is protocol-admin gated. The admin is ${config.admin.toBase58()},\n` +
          `       but the wallet is ${wallet.publicKey.toBase58()}.\n` +
          `       Pass --wallet <keypair>, or set EMBER_WALLET.`,
      );
    }

    const operator = opts.useVaultOperator
      ? (() => {
          const op = record?.operator;
          if (!op) {
            die(
              "--operator was not given and the manifest has no operator for this vault.\n" +
                "       Pass --operator <pubkey>.",
            );
          }
          return new PublicKey(op);
        })()
      : parsePubkey(opts.operator!, "--operator");

    if (operator.equals(PublicKey.default)) {
      die("the operator cannot be the default pubkey; the program rejects it");
    }

    // From the chain, not the manifest. The old lookup keyed the token
    // program off `shareSymbol`, which names the SHARE token: a Token-2022
    // share mint with classic collateral resolved to the wrong program, and
    // a vault with no manifest entry could not be reached at all.
    const collateralMint = vaultState.collateralMint;
    const collateralInfo = await connection.getAccountInfo(collateralMint);
    if (collateralInfo === null) {
      die(`the vault's collateral mint ${collateralMint.toBase58()} does not exist`);
    }
    const tokenProgram = collateralInfo.owner;

    info(bold("  Creating a parking lot"));
    row("lot operator", green(operator.toBase58()));
    row("collateral mint", collateralMint.toBase58());
    row("token program", tokenProgram.toBase58());
    row("payer", wallet.publicKey.toBase58());
    if (opts.useVaultOperator) info(dim("  (operator read from the deployment manifest)"));
    info("");

    const ix = new TransactionInstruction({
      programId,
      // Order must match `CreateParkingLot` in instructions/parking_lot.rs.
      keys: [
        { pubkey: configPda, isSigner: false, isWritable: false },
        { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
        { pubkey: vault, isSigner: false, isWritable: false },
        { pubkey: parkingLot, isSigner: false, isWritable: true },
        { pubkey: escrow, isSigner: false, isWritable: true },
        { pubkey: collateralMint, isSigner: false, isWritable: false },
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: tokenProgram, isSigner: false, isWritable: false },
        { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
        ...eventCpiAccounts(programId),
      ],
      data: Buffer.concat([
        instructionDiscriminator("create_parking_lot"),
        operator.toBuffer(),
      ]),
    });

    await runIx(connection, [ix], [wallet], cluster, opts, "create_parking_lot");
    if (opts.dryRun) return;

    // Recorded, or `deployment --verify` reports the lot as drift forever.
    updateManifest(cluster, (m) => {
      const r = m.vaults?.[shareMint.toBase58()];
      if (!r) return;
      r.parkingLot = parkingLot.toBase58();
      r.parkingLotEscrow = escrow.toBase58();
      r.parkingLotOperator = operator.toBase58();
    });
    ok("recorded in the deployment manifest");
  }

  // --- bind ---------------------------------------------------------------
  // Runs for `bind`, and after a successful `create` when the same wallet is
  // also the vault admin. The vault stores `parking_lot` itself; until this
  // lands the lot exists and nothing reads it.
  // The live admin. A rotation the manifest has not caught up with used to
  // reject the real admin before simulation, and a vault with no manifest
  // entry could not be bound at all.
  const vaultAdmin = vaultState.admin;
  if (opts.command === "create" && !vaultAdmin.equals(wallet.publicKey)) {
    warn(
      `the lot is created but NOT bound: set_parking_lot is vault-admin gated and\n` +
        `         the vault admin is ${vaultAdmin.toBase58()}.\n` +
        `         Run: yarn parking-lot bind --cluster ${cluster} --vault ${shareMint.toBase58()}`,
    );
    return;
  }
  if (opts.command === "bind" && !exists) {
    die(`no parking lot at ${parkingLot.toBase58()}; run "create" first`);
  }
  // Unbinding is about the VAULT's field, so it does not care whether the lot
  // account is still there - a closed lot leaves a dangling binding, which is
  // exactly the case worth clearing.
  if (opts.command === "unbind" && vaultState.parkingLot.equals(PublicKey.default)) {
    die(`vault ${vault.toBase58()} is not bound to any parking lot`);
  }
  if (opts.command === "bind" && vaultState.parkingLot.equals(parkingLot)) {
    die(`vault ${vault.toBase58()} already reads this lot (SameValue)`);
  }
  if (!vaultAdmin.equals(wallet.publicKey)) {
    die(
      `set_parking_lot is vault-admin gated. The vault admin is ${vaultAdmin.toBase58()},\n` +
        `       but the wallet is ${wallet.publicKey.toBase58()}.`,
    );
  }

  const unbinding = opts.command === "unbind";
  info("");
  info(bold(unbinding ? "  Unbinding the lot from the vault" : "  Binding the lot to the vault"));
  row("vault.parking_lot", unbinding ? yellow("unset") : green(parkingLot.toBase58()));
  if (unbinding) {
    info(dim("  parked requests stay where they are; nothing can be forwarded while unbound"));
  }
  info("");

  const bindIx = new TransactionInstruction({
    programId,
    // Order must match `VaultAdminOp` in instructions/vault_admin.rs.
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      ...eventCpiAccounts(programId),
    ],
    data: Buffer.concat([
      instructionDiscriminator("set_parking_lot"),
      (opts.command === "unbind" ? PublicKey.default : parkingLot).toBuffer(),
    ]),
  });

  await runIx(
    connection,
    [bindIx],
    [wallet],
    cluster,
    opts,
    opts.command === "unbind" ? "set_parking_lot (unbind)" : "set_parking_lot",
  );
  if (opts.dryRun) return;
  ok(
    unbinding
      ? `vault ${vault.toBase58()} is no longer bound to a parking lot`
      : `vault ${vault.toBase58()} now reads ${parkingLot.toBase58()}`,
  );
}

/**
 * Compute units to request for a settlement of `slots` slots.
 *
 * Measured on a local validator at five accounts per live slot: ~29,200 CU
 * fixed plus ~23,100 a slot, so a full batch of 10 costs ~260,600. Solana's
 * default is 200,000, which fits only 7 - the eighth slot dies with
 * `exceeded CUs meter` whatever the heap and transaction size allow. So a
 * settlement always asks, with a margin over the measured line because a
 * cancelled slot costs more than the forwarded ones that were measured.
 *
 * See MAX_DEPOSITS_PER_BATCH in constants.rs for the measurements.
 */
const settlementComputeUnits = (slots: number): number =>
  Math.min(1_400_000, 60_000 + 30_000 * slots);

/**
 * Simulate, confirm, send, print. Shared by every instruction here.
 *
 * `signers[0]` pays: a role key that is not the wallet rides along as an extra
 * signer rather than funding the transaction itself.
 */
async function runIx(
  connection: Awaited<ReturnType<typeof connect>>,
  ixs: TransactionInstruction[],
  signers: import("@solana/web3.js").Keypair[],
  cluster: Cluster,
  opts: Options,
  what: string,
  computeUnits?: number,
): Promise<void> {
  const tx = new Transaction();
  if (computeUnits !== undefined) {
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }));
  }
  tx.add(...ixs);
  tx.feePayer = signers[0]!.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

  step(`Simulating ${what}`);
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err) {
    printTxLogs({ logs: sim.value.logs ?? [] });
    die(`simulation failed: ${JSON.stringify(sim.value.err)}`);
  }
  ok(`simulation passed (${sim.value.unitsConsumed?.toLocaleString("en-US") ?? "?"} CU)`);

  if (opts.dryRun) {
    step("Dry run - nothing sent");
    return;
  }
  await confirm(cluster, what, opts.assumeYes);

  step(`Sending ${what} on ${cluster}`);
  let signature: string;
  try {
    signature = await sendAndConfirmTransaction(connection, tx, signers);
  } catch (e) {
    printTxLogs(e);
    return die(`${what} failed: ${(e as Error).message}`);
  }
  ok(`signature: ${signature}`);
  const suffix = EXPLORER_SUFFIX[cluster];
  if (suffix) info(dim(`       https://explorer.solana.com/tx/${signature}${suffix}`));
}

/** Mainnet always prompts, whatever `--yes` says. */
async function confirm(cluster: Cluster, what: string, assumeYes: boolean): Promise<void> {
  if (assumeYes && cluster !== "mainnet") return;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${cyan("?")} ${what} on ${bold(cluster)}? [y/N] `);
  rl.close();
  if (answer.trim().toLowerCase() !== "y") die("aborted");
}

runMain(main);
