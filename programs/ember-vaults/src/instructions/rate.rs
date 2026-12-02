/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Rate setters from `ember_vaults::vault`.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::Mint;

use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::math;
use crate::state::{now_ms, ProtocolConfig, Vault};

/// Port of `vault::update_vault_rate`. Rate-manager-gated.
///
/// Two orderings here are load-bearing and carried over deliberately:
///
/// 1. `last_updated_at` is persisted only after the rate-bounds, max-change
///    and same-value checks pass. Move reverts state on abort so writing
///    earlier is harmless there, but it is brittle under refactor — any later
///    code reading `last_updated_at` between the write and an abort would see
///    a value that should never have been observed. On Solana the same
///    reasoning applies to a failed CPI leaving a partially-mutated account.
///
/// 2. Fees accrue *before* the new rate lands, so the window that just closed
///    is charged at the rate that was actually in force for it.
pub fn update_vault_rate(ctx: Context<UpdateVaultRate>, rate: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;

    let total_shares = ctx.accounts.share_mint.supply;
    let (min_rate, max_rate) = (config.min_rate, config.max_rate);
    let vault = &mut ctx.accounts.vault;
    vault.verify_privileged_operations_not_paused()?;

    require!(
        vault.rate_manager != Pubkey::default() && vault.rate_manager == ctx.accounts.signer.key(),
        EmberError::InvalidPermission
    );

    let current_time = now_ms()?;
    let elapsed = current_time
        .checked_sub(vault.rate.last_updated_at)
        .ok_or(EmberError::InvalidInterval)?;
    require!(
        elapsed >= vault.rate.rate_update_interval,
        EmberError::InvalidInterval
    );

    let diff = math::percent_change_from(vault.rate.value, rate)?;
    require!(
        rate >= min_rate && rate <= max_rate && diff <= vault.rate.max_rate_change_per_update,
        EmberError::InvalidRate
    );
    require!(rate != vault.rate.value, EmberError::SameValue);

    vault.rate.last_updated_at = current_time;

    let vault_key = vault.key();
    if let Some(event) =
        vault.charge_accrued_platform_fees(vault_key, total_shares, current_time)?
    {
        emit_cpi!(event);
    }

    let previous_rate = vault.rate.value;
    vault.rate.value = rate;

    // Bump for VaultRateUpdated. Distinct from any bump the fee charge made
    // for its own emit — one sequence number per event.
    vault.sequence_number += 1;

    emit_cpi!(events::VaultRateUpdatedEvent {
        vault_id: vault_key,
        previous_rate,
        new_rate: rate,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::change_vault_rate_update_interval`.
pub fn change_vault_rate_update_interval(
    ctx: Context<UpdateVaultRate>,
    interval: u64,
) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    let (min_interval, max_interval) = (config.min_rate_interval, config.max_rate_interval);

    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    require!(
        interval >= min_interval && interval <= max_interval,
        EmberError::InvalidInterval
    );
    require!(
        interval != vault.rate.rate_update_interval,
        EmberError::SameValue
    );

    let previous_interval = vault.rate.rate_update_interval;
    vault.rate.rate_update_interval = interval;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultRateUpdateIntervalChangedEvent {
        vault_id: vault.key(),
        previous_interval,
        new_interval: interval,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::update_vault_max_rate_change_per_update`.
///
/// Bounded below by zero (a zero cap freezes the rate permanently, since every
/// update is bounded by it) and above by 100% exclusive (a cap of 100% or more
/// is no cap at all).
pub fn update_vault_max_rate_change_per_update(
    ctx: Context<UpdateVaultRate>,
    max_rate_change_percentage: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    require!(
        max_rate_change_percentage > 0
            && max_rate_change_percentage < PERCENT_MAX
            && max_rate_change_percentage != vault.rate.max_rate_change_per_update,
        EmberError::InvalidAmount
    );

    let previous_max_rate_change_per_update = vault.rate.max_rate_change_per_update;
    vault.rate.max_rate_change_per_update = max_rate_change_percentage;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultMaxRateChangePerUpdateUpdatedEvent {
        vault_id: vault.key(),
        previous_max_rate_change_per_update,
        new_max_rate_change_per_update: max_rate_change_percentage,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct UpdateVaultRate<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// Needed for the share supply that drives TVL in the fee accrual.
    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, Mint>,
    /// The rate manager for `update_vault_rate`, the vault admin for the other two.
    pub signer: Signer<'info>,
}
