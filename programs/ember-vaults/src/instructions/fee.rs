/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Platform fee setters and collection from `ember_vaults::vault`.
//!
//! Accrual itself lives in [`crate::state::Vault::charge_accrued_platform_fees`],
//! which every state-changing path calls first. As in Move, the aborting
//! pre-`_v2` stubs are not reproduced.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{now_ms, ProtocolConfig, Vault};

/// Port of `vault::update_vault_fee_percentage_v2`.
///
/// Settles accrual at the old percentage before the new one takes effect, so
/// the closing window is charged at the rate that actually applied to it.
pub fn update_vault_fee_percentage(
    ctx: Context<UpdateVaultFeePercentage>,
    fee_percentage: u64,
) -> Result<()> {
    let max_fee_percentage = ctx.accounts.config.max_fee_percentage;

    let vault_key = ctx.accounts.vault.key();
    let total_shares = ctx.accounts.share_mint.supply;
    let current_time = now_ms()?;

    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );
    require!(
        fee_percentage <= max_fee_percentage,
        EmberError::InvalidFeePercentage
    );
    require!(
        fee_percentage != vault.fee_percentage,
        EmberError::SameValue
    );

    if let Some(event) =
        vault.charge_accrued_platform_fees(vault_key, total_shares, current_time)?
    {
        emit_cpi!(event);
    }

    let previous_fee_percentage = vault.fee_percentage;
    vault.fee_percentage = fee_percentage;

    // Bump for VaultFeePercentageUpdated, distinct from any bump the accrual
    // above made for its own emit.
    vault.sequence_number += 1;

    emit_cpi!(events::VaultFeePercentageUpdatedEvent {
        vault_id: vault_key,
        previous_fee_percentage,
        new_fee_percentage: fee_percentage,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::charge_accrued_platform_fees_by_operator` (gateway
/// `charge_accrued_platform_fees`).
///
/// Operator-gated. Settles platform-fee accrual up to now without collecting
/// it, so `Vault.fee.accrued` reflects real time. Like Move, it does not check
/// the privileged-operations pause.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the operator
pub fn charge_accrued_platform_fees_by_operator(
    ctx: Context<ChargeAccruedPlatformFees>,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let vault_key = ctx.accounts.vault.key();
    let total_shares = ctx.accounts.share_mint.supply;
    let current_time = now_ms()?;

    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.operator.key(),
        vault.operator,
        EmberError::InvalidPermission
    );

    if let Some(event) =
        vault.charge_accrued_platform_fees(vault_key, total_shares, current_time)?
    {
        emit_cpi!(event);
    }
    Ok(())
}

/// Port of `vault::collect_platform_fee_v2`.
///
/// Operator-gated. Accrual is settled up to now before payout: without that
/// step the operator under-collects by the last-state-change-to-now window on
/// every call. Nothing is lost either way, since `last_charged_at` stays
/// pinned and the shortfall rolls into the next accrual, but the figure in the
/// event would stop representing real-time accrual.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the operator
/// - [`EmberError::ZeroAmount`] — nothing accrued
/// - [`EmberError::InsufficientBalance`] — vault balance below the accrued fee
/// - [`EmberError::InvalidAccount`] — the configured recipient is unset, or the
///   supplied token account is not theirs
pub fn collect_platform_fee(ctx: Context<CollectPlatformFee>) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let recipient = ctx.accounts.config.platform_fee_recipient;
    let vault_key = ctx.accounts.vault.key();
    let total_shares = ctx.accounts.share_mint.supply;
    let current_time = now_ms()?;

    // Refuse to sink collateral to an unconfigured recipient, which would burn
    // the payout. Mirrors the EVM `AtomicLiquidity.collectPlatformFee` guard.
    require!(recipient != Pubkey::default(), EmberError::InvalidAccount);
    require_keys_eq!(
        ctx.accounts.fee_recipient_collateral.owner,
        recipient,
        EmberError::InvalidAccount
    );
    // Same reason as the sub-account withdrawal path: if the fee recipient is
    // the vault PDA, the payout account and the custody account are the same,
    // so the transfer is a no-op while the accrued fee is still cleared.
    require_keys_neq!(
        ctx.accounts.fee_recipient_collateral.key(),
        ctx.accounts.vault_collateral.key(),
        EmberError::InvalidAccount
    );

    let custody_balance = ctx.accounts.vault_collateral.amount;
    let collected_fee = {
        let vault = &mut ctx.accounts.vault;
        vault.verify_privileged_operations_not_paused()?;
        require_keys_eq!(
            ctx.accounts.operator.key(),
            vault.operator,
            EmberError::InvalidPermission
        );

        if let Some(event) =
            vault.charge_accrued_platform_fees(vault_key, total_shares, current_time)?
        {
            emit_cpi!(event);
        }

        let collected_fee = vault.fee.accrued;
        require!(collected_fee > 0, EmberError::ZeroAmount);
        require!(
            custody_balance >= collected_fee,
            EmberError::InsufficientBalance
        );

        vault.fee.accrued = 0;
        collected_fee
    };

    let share_mint_key = ctx.accounts.vault.share_mint;
    let bump = [ctx.accounts.vault.bump];
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&seeds];

    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.collateral_token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault_collateral.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.fee_recipient_collateral.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer_seeds,
        ),
        collected_fee,
        ctx.accounts.collateral_mint.decimals,
    )?;

    ctx.accounts.vault_collateral.reload()?;
    let current_vault_balance = ctx.accounts.vault_collateral.amount;

    let vault = &mut ctx.accounts.vault;

    // Bump for ProtocolFeeCollected, distinct from any bump the accrual made.
    vault.sequence_number += 1;

    emit_cpi!(events::ProtocolFeeCollectedEvent {
        vault_id: vault_key,
        collected_fee,
        current_vault_balance,
        recipient,
        sequence_number: vault.sequence_number,
    });

    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct UpdateVaultFeePercentage<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, Mint>,
    pub signer: Signer<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ChargeAccruedPlatformFees<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, Mint>,
    pub operator: Signer<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct CollectPlatformFee<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.collateral_mint @ EmberError::InvalidAccount)]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
    )]
    pub vault_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    pub operator: Signer<'info>,

    /// Must belong to `ProtocolConfig.platform_fee_recipient`.
    #[account(
        mut,
        constraint = fee_recipient_collateral.mint == vault.collateral_mint @ EmberError::InvalidAccount,
    )]
    pub fee_recipient_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
}
