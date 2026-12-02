/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Deposit paths from `ember_vaults::vault`.
//!
//! Move keeps aborting `deposit_asset` / `mint_shares` stubs beside the live
//! `_v2` implementations purely for on-chain upgrade compatibility. A fresh
//! program carries no such obligation, so the `_v2` bodies are ported under
//! the unsuffixed names.
//!
//! Not ported (outside the core-vault scope): the deposit allow-list, and the
//! `last_deposit_ts` write that feeds the time-based withdrawal fee.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Mint, MintTo, TokenAccount, TokenInterface, TransferChecked,
};

use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{now_ms, ProtocolConfig, UserListEntry, Vault, VaultAccount};

/// Port of `vault::deposit_asset_v2`.
///
/// Deposits `amount` of collateral and mints the corresponding receipt tokens
/// to the depositor at the current rate.
///
/// The max-TVL check runs *after* the mint, exactly as Move does it: TVL is
/// derived from total share supply, so the new shares have to exist before the
/// ceiling is meaningful.
///
/// Errors:
/// - [`EmberError::ZeroAmount`] — `amount` is zero, or it rounds to zero shares
/// - [`EmberError::SlippageToleranceExceeded`] — fewer shares than `min_shares`
/// - [`EmberError::MaxTvlReached`], [`EmberError::VaultPaused`],
///   [`EmberError::BlacklistedAccount`], [`EmberError::SubAccount`]
/// - [`EmberError::DepositNotAllowed`] — the vault's deposit user list is
///   non-empty and the depositor is not on it
pub fn deposit_asset(ctx: Context<DepositAsset>, amount: u64, min_shares: u64) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let vault_key = ctx.accounts.vault.key();
    let owner = ctx.accounts.depositor.key();
    let total_shares_before = ctx.accounts.share_mint.supply;
    let current_time = now_ms()?;

    {
        let vault = &mut ctx.accounts.vault;
        vault.verify_deposits_not_paused()?;
        if let Some(event) =
            vault.charge_accrued_platform_fees(vault_key, total_shares_before, current_time)?
        {
            emit_cpi!(event);
        }
        vault.verify_not_blacklisted(&owner)?;
        vault.verify_not_sub_account(&owner)?;
        vault
            .verify_deposit_allowed(UserListEntry::exists(&ctx.accounts.depositor_deposit_user))?;
    }

    let total_amount = amount;
    require!(total_amount > 0, EmberError::ZeroAmount);

    let previous_balance = ctx.accounts.vault_collateral.amount;
    let shares_minted = ctx
        .accounts
        .vault
        .calculate_shares_from_amount(total_amount)?;
    require!(shares_minted > 0, EmberError::ZeroAmount);
    require!(
        shares_minted >= min_shares,
        EmberError::SlippageToleranceExceeded
    );

    // Move joins the caller's `Balance<T>` into the vault's; here the caller's
    // tokens move into the vault's custody account, which is the figure Move
    // reads from `balance::value`.
    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.collateral_token_program.key(),
            TransferChecked {
                from: ctx.accounts.depositor_collateral.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault_collateral.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        total_amount,
        ctx.accounts.collateral_mint.decimals,
    )?;

    let share_mint_key = ctx.accounts.vault.share_mint;
    let bump = [ctx.accounts.vault.bump];
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&seeds];

    token_interface::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.share_token_program.key(),
            MintTo {
                mint: ctx.accounts.share_mint.to_account_info(),
                to: ctx.accounts.depositor_shares.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer_seeds,
        ),
        shares_minted,
    )?;

    ctx.accounts.share_mint.reload()?;
    let total_shares = ctx.accounts.share_mint.supply;
    ctx.accounts.vault_collateral.reload()?;
    let current_balance = ctx.accounts.vault_collateral.amount;

    let vault = &mut ctx.accounts.vault;

    // Floored, as `vault.move` does. Ceil made the same vault with the same
    // numbers answer differently on the two chains; the cost is that a vault
    // can sit a fraction of one collateral unit above `max_tvl`.
    require!(
        vault.get_vault_tvl_u128(total_shares)? <= vault.max_tvl as u128,
        EmberError::MaxTvlReached
    );

    vault.sequence_number += 1;

    emit_cpi!(events::VaultDepositEvent {
        vault_id: vault_key,
        owner,
        total_amount,
        shares_minted,
        previous_balance,
        current_balance,
        total_shares,
        sequence_number: vault.sequence_number,
    });

    record_deposit(
        &mut ctx.accounts.depositor_account,
        ctx.bumps.depositor_account,
        vault_key,
        owner,
        current_time,
    );
    Ok(())
}

/// Port of `vault::mint_shares_v2`.
///
/// The share-first counterpart of [`deposit_asset`]: the caller names the
/// shares they want and caps the collateral they will pay. The cost is
/// ceil-rounded ([`Vault::calculate_amount_from_shares`]) so a share can never
/// be bought for one unit less than it is worth.
pub fn mint_shares(ctx: Context<DepositAsset>, shares: u64, max_amount: u64) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let vault_key = ctx.accounts.vault.key();
    let owner = ctx.accounts.depositor.key();
    let total_shares_before = ctx.accounts.share_mint.supply;
    let current_time = now_ms()?;

    {
        let vault = &mut ctx.accounts.vault;
        vault.verify_deposits_not_paused()?;
        if let Some(event) =
            vault.charge_accrued_platform_fees(vault_key, total_shares_before, current_time)?
        {
            emit_cpi!(event);
        }
        vault.verify_not_blacklisted(&owner)?;
        vault.verify_not_sub_account(&owner)?;
        vault
            .verify_deposit_allowed(UserListEntry::exists(&ctx.accounts.depositor_deposit_user))?;
    }

    require!(shares > 0, EmberError::ZeroAmount);

    let total_amount = ctx.accounts.vault.calculate_amount_from_shares(shares)?;
    require!(total_amount > 0, EmberError::ZeroAmount);
    require!(
        total_amount <= max_amount,
        EmberError::SlippageToleranceExceeded
    );
    require!(
        ctx.accounts.depositor_collateral.amount >= total_amount,
        EmberError::InsufficientBalance
    );

    let previous_balance = ctx.accounts.vault_collateral.amount;

    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.collateral_token_program.key(),
            TransferChecked {
                from: ctx.accounts.depositor_collateral.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault_collateral.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        total_amount,
        ctx.accounts.collateral_mint.decimals,
    )?;

    let share_mint_key = ctx.accounts.vault.share_mint;
    let bump = [ctx.accounts.vault.bump];
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&seeds];

    token_interface::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.share_token_program.key(),
            MintTo {
                mint: ctx.accounts.share_mint.to_account_info(),
                to: ctx.accounts.depositor_shares.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer_seeds,
        ),
        shares,
    )?;

    ctx.accounts.share_mint.reload()?;
    let total_shares = ctx.accounts.share_mint.supply;
    ctx.accounts.vault_collateral.reload()?;
    let current_balance = ctx.accounts.vault_collateral.amount;

    let vault = &mut ctx.accounts.vault;

    // Floored, as `vault.move` does. Ceil made the same vault with the same
    // numbers answer differently on the two chains; the cost is that a vault
    // can sit a fraction of one collateral unit above `max_tvl`.
    require!(
        vault.get_vault_tvl_u128(total_shares)? <= vault.max_tvl as u128,
        EmberError::MaxTvlReached
    );

    vault.sequence_number += 1;

    emit_cpi!(events::VaultDepositEvent {
        vault_id: vault_key,
        owner,
        total_amount,
        shares_minted: shares,
        previous_balance,
        current_balance,
        total_shares,
        sequence_number: vault.sequence_number,
    });

    record_deposit(
        &mut ctx.accounts.depositor_account,
        ctx.bumps.depositor_account,
        vault_key,
        owner,
        current_time,
    );
    Ok(())
}

/// Accounts the vault side of a parking-lot forward uses, fixed for a whole
/// batch. Built once by the lot's settlement loop.
pub(crate) struct ForwardAccounts<'info> {
    pub vault_ai: AccountInfo<'info>,
    pub vault_collateral: AccountInfo<'info>,
    pub collateral_mint: AccountInfo<'info>,
    pub share_mint: AccountInfo<'info>,
    pub escrow: AccountInfo<'info>,
    pub parking_lot: AccountInfo<'info>,
    pub collateral_token_program: Pubkey,
    pub share_token_program: Pubkey,
    pub collateral_decimals: u8,
}

/// What a forward produced, for the caller to emit in order: the fee event
/// (if a fee accrued), then the deposit event.
pub(crate) struct Forwarded {
    pub shares_minted: u64,
    pub fee_event: Option<events::VaultPlatformFeeChargedEvent>,
    pub deposit_event: events::VaultDepositEvent,
}

/// Port of `vault::deposit_from_parking_lot`, the vault half of a parked
/// deposit. Moves `assets` from the lot's escrow into the vault's custody and
/// mints shares to `receiver`, at the current rate.
///
/// `public(package)` in Move, so only the lot module can call it; here it is
/// a crate-internal function, and only the lot's settlement loop calls it.
/// The lot pre-checks every condition below and skips the request instead,
/// so these `require!`s are a backstop that never fires in practice.
///
/// Port of the `last_deposit_ts` write at the end of `vault::deposit_asset_v2`
/// and `vault::mint_shares_v2`: stamps `owner`'s deposit clock for the
/// time-based withdrawal fee, creating the owner's [`VaultAccount`] entry the
/// first time.
fn record_deposit(
    account: &mut Account<VaultAccount>,
    bump: u8,
    vault: Pubkey,
    owner: Pubkey,
    timestamp: u64,
) {
    account.init_if_new(bump, vault, owner);
    account.last_deposit_ts = timestamp;
}

/// Differences from [`deposit_asset`], all as in Move: blacklist and
/// sub-account checks apply to `receiver`, not the signer (the lot's
/// operator), and the deposit allow list does not apply, since the lot vets
/// depositors when they park. The deposit clock for the time-based withdrawal
/// fee is the *depositor's*, not the receiver's, as in Move: a receiver-keyed
/// stamp would let anyone reset a victim's clock by parking dust for them. The
/// caller stamps it, since it holds the depositor's account.
///
/// `running_total_shares` is the share supply and `running_custody_balance`
/// the vault's custody holding, both carried across the batch so neither
/// account has to be re-read after every request.
#[allow(clippy::too_many_arguments)]
pub(crate) fn deposit_from_parking_lot<'info>(
    vault: &mut Account<'info, Vault>,
    accounts: &ForwardAccounts<'info>,
    lot_signer_seeds: &[&[u8]],
    receiver: Pubkey,
    receiver_shares: &AccountInfo<'info>,
    assets: u64,
    current_time: u64,
    running_total_shares: &mut u64,
    running_custody_balance: &mut u64,
) -> Result<Forwarded> {
    let vault_key = vault.key();
    vault.verify_deposits_not_paused()?;
    require_keys_eq!(
        vault.parking_lot,
        accounts.parking_lot.key(),
        EmberError::UseParkingLot
    );
    vault.verify_not_blacklisted(&receiver)?;
    vault.verify_not_sub_account(&receiver)?;

    // Charge before reserving this deposit's sequence number, as Move does.
    let fee_event =
        vault.charge_accrued_platform_fees(vault_key, *running_total_shares, current_time)?;
    vault.sequence_number += 1;

    require!(assets > 0, EmberError::ZeroAmount);

    // Move joins the lot's `Balance<T>` into the vault's; here the escrow's
    // tokens move into the vault's custody, signed by the lot PDA.
    let previous_balance = *running_custody_balance;
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            accounts.collateral_token_program,
            TransferChecked {
                from: accounts.escrow.clone(),
                mint: accounts.collateral_mint.clone(),
                to: accounts.vault_collateral.clone(),
                authority: accounts.parking_lot.clone(),
            },
            &[lot_signer_seeds],
        ),
        assets,
        accounts.collateral_decimals,
    )?;
    *running_custody_balance = running_custody_balance
        .checked_add(assets)
        .ok_or(EmberError::InvalidAmount)?;
    let current_balance = *running_custody_balance;

    let shares_minted = vault.calculate_shares_from_amount(assets)?;
    require!(shares_minted > 0, EmberError::ZeroAmount);

    let share_mint_key = vault.share_mint;
    let bump = [vault.bump];
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    token_interface::mint_to(
        CpiContext::new_with_signer(
            accounts.share_token_program,
            MintTo {
                mint: accounts.share_mint.clone(),
                to: receiver_shares.clone(),
                authority: accounts.vault_ai.clone(),
            },
            &[&seeds],
        ),
        shares_minted,
    )?;
    *running_total_shares = running_total_shares
        .checked_add(shares_minted)
        .ok_or(EmberError::InvalidAmount)?;
    let total_shares = *running_total_shares;

    // Floored, as `vault.move` does. Ceil made the same vault with the same
    // numbers answer differently on the two chains; the cost is that a vault
    // can sit a fraction of one collateral unit above `max_tvl`.
    require!(
        vault.get_vault_tvl_u128(total_shares)? <= vault.max_tvl as u128,
        EmberError::MaxTvlReached
    );

    Ok(Forwarded {
        shares_minted,
        fee_event,
        deposit_event: events::VaultDepositEvent {
            vault_id: vault_key,
            owner: receiver,
            total_amount: assets,
            shares_minted,
            previous_balance,
            current_balance,
            total_shares,
            sequence_number: vault.sequence_number,
        },
    })
}

#[event_cpi]
#[derive(Accounts)]
pub struct DepositAsset<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    // Boxed accounts below keep `try_accounts` under the 4 KB SBF stack
    // frame; it overflowed by 8 bytes when `Vault` gained `parking_lot`.
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.collateral_mint @ EmberError::InvalidAccount)]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
    )]
    pub vault_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut)]
    pub depositor: Signer<'info>,

    /// The depositor's entry in Move's `Vault.accounts`, created here on first
    /// deposit (Move's `last_deposit_ts` table has its own entry; here the
    /// clock lives on this account). Paid for by the depositor.
    #[account(
        init_if_needed,
        payer = depositor,
        space = 8 + VaultAccount::INIT_SPACE,
        seeds = [ACCOUNT_SEED, vault.key().as_ref(), depositor.key().as_ref()],
        bump,
    )]
    pub depositor_account: Box<Account<'info, VaultAccount>>,

    /// CHECK: the depositor's deposit-list entry. The address is pinned by
    /// `seeds`; membership is whether an account exists there, so it is
    /// passed even when the depositor is not listed.
    #[account(seeds = [DEPOSIT_USER_SEED, vault.key().as_ref(), depositor.key().as_ref()], bump)]
    pub depositor_deposit_user: UncheckedAccount<'info>,

    #[account(
        mut,
        constraint = depositor_collateral.mint == vault.collateral_mint @ EmberError::InvalidAccount,
        constraint = depositor_collateral.owner == depositor.key() @ EmberError::InvalidAccount,
    )]
    pub depositor_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        constraint = depositor_shares.mint == vault.share_mint @ EmberError::InvalidAccount,
        // Owner-checked like `depositor_collateral` above. Without it the
        // depositor names any account for the share mint, so the blacklist and
        // sub-account gates that just cleared the depositor say nothing about
        // who ends up holding the shares.
        constraint = depositor_shares.owner == depositor.key() @ EmberError::InvalidAccount,
    )]
    pub depositor_shares: Box<InterfaceAccount<'info, TokenAccount>>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
    pub share_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}
