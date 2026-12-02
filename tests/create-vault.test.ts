/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * What `create_vault` refuses.
 *
 * None of these can be fixed after the fact - a mint's authorities and
 * extensions are fixed when it is made, and the vault PDA is derived from the
 * mint's address - so this instruction is the only place the protocol gets to
 * say no. Each case builds a real mint with the defect and watches it bounce.
 */
import { before, describe, it } from "node:test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  E, PROGRAM_ID, connection, initializeMint2T22, loadKey, mustFail, mustSucceed,
} from "./harness";
import { args, bool, buildIx, pubkey, str, u64, vecPubkey } from "./idl";
import {
  MINT_SIZE, T22_MINT_LEN_WITH_DELEGATE, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
  associatedTokenAddress, eventCpiAccounts, initializeMint2, initializePermanentDelegate,
  mintToChecked, protocolConfigPda, setMintAuthority, vaultPdas,
} from "../scripts/common";
import { createAta } from "./harness";

const DECIMALS = 6;

describe("create_vault refusals", { timeout: 600_000 }, () => {
  const wallet = loadKey("wallet");
  const operator = loadKey("operator");
  const rateManager = loadKey("rate-manager");
  const outsider = loadKey("outsider");
  const config = protocolConfigPda(PROGRAM_ID);
  let collateralMint: PublicKey;

  before(async () => {
    const mint = Keypair.generate();
    const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
    await mustSucceed([
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey, newAccountPubkey: mint.publicKey,
        lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID,
      }),
      initializeMint2(mint.publicKey, DECIMALS, wallet.publicKey, null),
    ], [wallet, mint]);
    collateralMint = mint.publicKey;
  });

  /** A classic SPL share mint owned by its own vault PDA. */
  async function classicShareMint(opts: { freezeAuthority?: PublicKey | "vault" | null; supply?: bigint } = {}) {
    const mint = Keypair.generate();
    const pdas = vaultPdas(PROGRAM_ID, mint.publicKey);
    const freeze = opts.freezeAuthority === "vault" ? pdas.vault : (opts.freezeAuthority ?? null);
    // Mint authority stays with the wallet when a supply is wanted, then moves.
    const needsSupply = (opts.supply ?? 0n) > 0n;
    const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
    await mustSucceed([
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey, newAccountPubkey: mint.publicKey,
        lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID,
      }),
      initializeMint2(mint.publicKey, DECIMALS, needsSupply ? wallet.publicKey : pdas.vault, freeze),
    ], [wallet, mint]);
    if (needsSupply) {
      const holder = associatedTokenAddress(wallet.publicKey, mint.publicKey, TOKEN_PROGRAM_ID);
      await mustSucceed([
        createAta(wallet.publicKey, wallet.publicKey, mint.publicKey, TOKEN_PROGRAM_ID),
        mintToChecked(mint.publicKey, holder, wallet.publicKey, opts.supply!, DECIMALS),
        // Hand the authority over so only the supply is wrong.
        buildIx("set_guardian", { programId: PROGRAM_ID, accounts: {}, args: Buffer.alloc(0) }), // placeholder, replaced below
      ].slice(0, 2), [wallet]);
    }
    return { mint: mint.publicKey, pdas, tokenProgram: TOKEN_PROGRAM_ID };
  }

  /** A Token-2022 share mint carrying a permanent delegate. */
  async function t22ShareMintWithDelegate(delegate: PublicKey | "vault", freeze: PublicKey | "vault" | null) {
    const mint = Keypair.generate();
    const pdas = vaultPdas(PROGRAM_ID, mint.publicKey);
    const rent = await connection.getMinimumBalanceForRentExemption(T22_MINT_LEN_WITH_DELEGATE);
    await mustSucceed([
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey, newAccountPubkey: mint.publicKey,
        lamports: rent, space: T22_MINT_LEN_WITH_DELEGATE, programId: TOKEN_2022_PROGRAM_ID,
      }),
      initializePermanentDelegate(mint.publicKey, delegate === "vault" ? pdas.vault : delegate),
      initializeMint2T22(mint.publicKey, DECIMALS, pdas.vault, freeze === "vault" ? pdas.vault : freeze),
    ], [wallet, mint]);
    return { mint: mint.publicKey, pdas, tokenProgram: TOKEN_2022_PROGRAM_ID };
  }

  const createVaultIx = (
    share: { mint: PublicKey; pdas: ReturnType<typeof vaultPdas>; tokenProgram: PublicKey },
    overrides: { admin?: PublicKey; operator?: PublicKey; rateManager?: PublicKey; permissioned?: boolean; subAccounts?: PublicKey[] } = {},
  ) =>
    buildIx("create_vault", {
      programId: PROGRAM_ID,
      accounts: {
        config,
        protocol_admin: wallet.publicKey,
        vault: share.pdas.vault,
        collateral_mint: collateralMint,
        share_mint: share.mint,
        vault_collateral: share.pdas.vaultCollateral,
        vault_pending_shares: share.pdas.vaultPendingShares,
        withdrawal_queue: share.pdas.withdrawalQueue,
        payer: wallet.publicKey,
        collateral_token_program: TOKEN_PROGRAM_ID,
        share_token_program: share.tokenProgram,
        system_program: SystemProgram.programId,
        ...Object.fromEntries(eventCpiAccounts(PROGRAM_ID).map((a, i) => [i === 0 ? "event_authority" : "program", a.pubkey])),
      },
      args: args(
        str("Refusal Case"),
        pubkey(overrides.admin ?? wallet.publicKey),
        pubkey(overrides.operator ?? operator.publicKey),
        u64(10_000_000n),
        u64(0n),
        u64(1n),
        u64(3_600_000n),
        u64(1_000_000_000_000n),
        vecPubkey(overrides.subAccounts ?? []),
        pubkey(overrides.rateManager ?? rateManager.publicKey),
        bool(overrides.permissioned ?? false),
      ),
    });

  it("an ordinary vault refuses a share mint that has a freeze authority", async () => {
    const share = await classicShareMint({ freezeAuthority: outsider.publicKey });
    await mustFail(E.invalidAccount, [createVaultIx(share)], [wallet]);
  });

  it("a permissioned vault refuses a share mint with NO freeze authority", async () => {
    const share = await classicShareMint({ freezeAuthority: null });
    await mustFail(E.invalidAccount, [createVaultIx(share, { permissioned: true })], [wallet]);
  });

  it("a permissioned vault refuses a freeze authority that is not the vault", async () => {
    const share = await classicShareMint({ freezeAuthority: outsider.publicKey });
    await mustFail(E.invalidAccount, [createVaultIx(share, { permissioned: true })], [wallet]);
  });

  it("accepts a classic SPL mint whose freeze authority IS the vault", async () => {
    // Freeze and thaw without a permanent delegate: seizure is unavailable,
    // the rest of the permissioned surface is not.
    const share = await classicShareMint({ freezeAuthority: "vault" });
    await mustSucceed([createVaultIx(share, { permissioned: true })], [wallet]);
  });

  it("refuses a permanent delegate that is not the vault, even when permissioned", async () => {
    const share = await t22ShareMintWithDelegate(outsider.publicKey, "vault");
    await mustFail(E.invalidAccount, [createVaultIx(share, { permissioned: true })], [wallet]);
  });

  it("refuses a permanent delegate on an ORDINARY vault, whoever holds it", async () => {
    // The extension is on the permissioned-only denylist: an ordinary vault's
    // shares must not be seizable by anyone, including the vault.
    const share = await t22ShareMintWithDelegate("vault", null);
    await mustFail(E.unsupportedMintExtension, [createVaultIx(share)], [wallet]);
  });

  it("refuses a share mint that already has a supply", async () => {
    const mint = Keypair.generate();
    const pdas = vaultPdas(PROGRAM_ID, mint.publicKey);
    const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
    const holder = associatedTokenAddress(wallet.publicKey, mint.publicKey, TOKEN_PROGRAM_ID);
    await mustSucceed([
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey, newAccountPubkey: mint.publicKey,
        lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID,
      }),
      initializeMint2(mint.publicKey, DECIMALS, wallet.publicKey, null),
      createAta(wallet.publicKey, wallet.publicKey, mint.publicKey, TOKEN_PROGRAM_ID),
      mintToChecked(mint.publicKey, holder, wallet.publicKey, 1n, DECIMALS),
    ], [wallet, mint]);
    // Hand the mint authority over, so the ONLY thing wrong with this mint is
    // its supply. Without this the Anchor constraint on `mint_authority`
    // fires first and the test passes even with the supply check deleted.
    await mustSucceed([setMintAuthority(mint.publicKey, wallet.publicKey, pdas.vault)], [wallet]);
    await mustFail(
      E.receiptTokenSupplyNotEmpty,
      [createVaultIx({ mint: mint.publicKey, pdas, tokenProgram: TOKEN_PROGRAM_ID })],
      [wallet],
    );
  });

  it("refuses roles that collide or are unset", async () => {
    const same = await classicShareMint();
    await mustFail(E.invalidAccount, [createVaultIx(same, { operator: wallet.publicKey })], [wallet]);

    const rm = await classicShareMint();
    await mustFail(E.invalidAccount, [createVaultIx(rm, { rateManager: wallet.publicKey })], [wallet]);

    const rmOperator = await classicShareMint();
    await mustFail(E.invalidAccount, [createVaultIx(rmOperator, { rateManager: operator.publicKey })], [wallet]);

    const unset = await classicShareMint();
    await mustFail(E.invalidAccount, [createVaultIx(unset, { operator: PublicKey.default })], [wallet]);
  });

  it("refuses a sub-account that is one of the roles", async () => {
    const share = await classicShareMint();
    await mustFail(E.invalidAccount, [createVaultIx(share, { subAccounts: [operator.publicKey] })], [wallet]);
  });

  it("only the protocol admin may create a vault at all", async () => {
    const share = await classicShareMint();
    const notAdmin = buildIx("create_vault", {
      programId: PROGRAM_ID,
      accounts: {
        config,
        protocol_admin: outsider.publicKey,
        vault: share.pdas.vault,
        collateral_mint: collateralMint,
        share_mint: share.mint,
        vault_collateral: share.pdas.vaultCollateral,
        vault_pending_shares: share.pdas.vaultPendingShares,
        withdrawal_queue: share.pdas.withdrawalQueue,
        payer: outsider.publicKey,
        collateral_token_program: TOKEN_PROGRAM_ID,
        share_token_program: share.tokenProgram,
        system_program: SystemProgram.programId,
        ...Object.fromEntries(eventCpiAccounts(PROGRAM_ID).map((a, i) => [i === 0 ? "event_authority" : "program", a.pubkey])),
      },
      args: args(
        str("Not Yours"), pubkey(wallet.publicKey), pubkey(operator.publicKey),
        u64(10_000_000n), u64(0n), u64(1n), u64(3_600_000n), u64(1_000_000_000_000n),
        vecPubkey([]), pubkey(rateManager.publicKey), bool(false),
      ),
    });
    await mustFail(E.unauthorized, [notAdmin], [outsider]);
  });
});
