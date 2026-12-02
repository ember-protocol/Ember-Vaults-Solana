/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Port of `ember_vaults::admin`.
//!
//! Move gates every setter on an `AdminCap` object the caller must own and
//! pass in. Solana has no capability objects, so the holder is recorded as
//! `ProtocolConfig.admin` and must sign; `_: &AdminCap` in the Move signature
//! corresponds to the `admin: Signer` account here.

use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::ProtocolConfig;

/// Port of `admin::init`.
///
/// Move runs this automatically on publish and shares the resulting object.
/// Solana has no module initializer, so this is an explicit one-shot
/// instruction; the PDA seed makes it unrepeatable.
///
/// Gated on the program's upgrade authority. Move's `init` runs under the
/// publisher's authority as part of the publish transaction; on Solana the
/// deploy and this call are two transactions, so without the gate whoever
/// lands this first owns the protocol — and because the `ProtocolConfig` PDA
/// can never be closed and `init` refuses a second call, that is permanent.
/// See [`InitializeProtocol`].
///
/// The upgrade authority gates the call but does not have to *hold* the role:
/// `admin` is a separate signer, so the two can be different keys from the
/// first transaction. Pass the same account twice to make them one key.
pub fn initialize_protocol(ctx: Context<InitializeProtocol>) -> Result<()> {
    let config = &mut ctx.accounts.config;
    let admin = ctx.accounts.admin.key();

    config.bump = ctx.bumps.config;
    config.admin = admin;
    config.pending_admin = Pubkey::default();
    config.pause_non_admin_operations = false;
    config.platform_fee_recipient = admin;
    config.min_rate = MIN_RATE;
    config.max_rate = MAX_RATE;
    config.default_rate = DEFAULT_RATE;
    config.min_rate_interval = MIN_RATE_INTERVAL;
    config.max_rate_interval = MAX_RATE_INTERVAL;
    config.max_fee_percentage = MAX_FEE_PERCENTAGE;

    Ok(())
}

/// Solana-only. Step 1 of 2: nominate `new_admin` as the next protocol admin.
///
/// Move hands the role over by transferring the `AdminCap` object; a plain
/// `admin: Pubkey` has no equivalent, so the rotation is spelled out here.
/// Two-step on purpose — a one-step setter would strand the role permanently
/// on a typo, and `ProtocolConfig.admin` gates `change_vault_admin` on every
/// vault as well as `increase_supported_package_version`, which every other
/// instruction depends on after a program upgrade.
///
/// Calling it again replaces the nomination. The transfer takes effect only
/// when the nominee calls [`accept_protocol_admin`].
pub fn transfer_protocol_admin(
    ctx: Context<UpdateProtocolConfig>,
    new_admin: Pubkey,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(new_admin != Pubkey::default(), EmberError::InvalidAccount);
    require!(new_admin != config.admin, EmberError::ProtocolSameValue);

    let previous_pending_admin = config.pending_admin;
    config.pending_admin = new_admin;

    emit_cpi!(events::ProtocolAdminTransferInitiatedEvent {
        current_admin: config.admin,
        previous_pending_admin,
        pending_admin: new_admin,
    });
    Ok(())
}

/// Solana-only. Step 2 of 2: the nominee claims the role.
///
/// Deliberately not gated on the protocol pause: a paused protocol must not be
/// able to lock the admin role, since unpausing is itself an admin action.
pub fn accept_protocol_admin(ctx: Context<AcceptProtocolAdmin>) -> Result<()> {
    let config = &mut ctx.accounts.config;

    require!(
        config.pending_admin != Pubkey::default(),
        EmberError::NoPendingAdmin
    );
    require_keys_eq!(
        ctx.accounts.pending_admin.key(),
        config.pending_admin,
        EmberError::Unauthorized
    );

    let previous_admin = config.admin;
    let new_admin = config.pending_admin;
    config.admin = new_admin;
    config.pending_admin = Pubkey::default();

    emit_cpi!(events::ProtocolAdminTransferredEvent {
        previous_admin,
        new_admin,
    });
    Ok(())
}

/// Solana-only. Withdraw a pending nomination made by
/// [`transfer_protocol_admin`].
pub fn cancel_protocol_admin_transfer(ctx: Context<UpdateProtocolConfig>) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        config.pending_admin != Pubkey::default(),
        EmberError::NoPendingAdmin
    );

    let cancelled_admin = config.pending_admin;
    config.pending_admin = Pubkey::default();

    emit_cpi!(events::ProtocolAdminTransferCancelledEvent {
        current_admin: config.admin,
        cancelled_admin,
    });
    Ok(())
}

/// Port of `admin::set_guardian`. Protocol-admin gated.
///
/// Pass [`Pubkey::default`] to unset, matching Move's `@0x0`. The guardian is
/// a break-glass role: it can pause the protocol and a vault's individual
/// operations, and blacklist an account. It can never move funds or change
/// configuration.
pub fn set_guardian(ctx: Context<UpdateProtocolConfig>, new_guardian: Pubkey) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    let previous_guardian = config.guardian;
    require_keys_neq!(
        previous_guardian,
        new_guardian,
        EmberError::ProtocolSameValue
    );

    config.guardian = new_guardian;

    emit_cpi!(events::GuardianUpdatedEvent {
        previous_guardian,
        new_guardian,
    });
    Ok(())
}

/// Port of `admin::guardian_pause_non_admin_operations`.
///
/// GUARDIAN-ONLY, diverging from Move: the protocol-admin path is gone, so
/// this is the only way to pause or unpause the protocol. Pausing is
/// containment, and it is what holds `seize_shares` back, so it sits with the
/// role whose whole job is containment rather than being reachable by two.
///
/// It takes a bool rather than being one-way, so the guardian can lift their
/// own pause. If the guardian key is lost or unset, the protocol admin
/// recovers the capability with [`set_guardian`]: `verify_guardian` refuses an
/// unset guardian, so rotating to a live key is the way back.
///
/// Errors:
/// - [`EmberError::Unauthorized`] — caller is not the guardian, or none is set
/// - [`EmberError::ProtocolSameValue`] — already in that state
pub fn guardian_pause_non_admin_operations(
    ctx: Context<UpdateProtocolConfig>,
    pause: bool,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_guardian(&ctx.accounts.admin.key())?;

    require!(
        pause != config.pause_non_admin_operations,
        EmberError::ProtocolSameValue
    );
    config.pause_non_admin_operations = pause;

    emit_cpi!(events::PauseNonAdminOperationsEvent { status: pause });
    Ok(())
}

/// Port of `admin::update_platform_fee_recipient`.
pub fn update_platform_fee_recipient(
    ctx: Context<UpdateProtocolConfig>,
    recipient: Pubkey,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        recipient != Pubkey::default() && recipient != config.platform_fee_recipient,
        EmberError::InvalidRecipient
    );

    let previous_recipient = config.platform_fee_recipient;
    config.platform_fee_recipient = recipient;

    emit_cpi!(events::PlatformFeeRecipientUpdateEvent {
        previous_recipient,
        new_recipient: recipient,
    });
    Ok(())
}

/// Port of `admin::update_min_rate`.
/// Validated only against the protocol's own `max_rate`/`default_rate`, never
/// against live vaults — as in Move (`admin::update_min_rate`) and EVM
/// (`EmberProtocolConfig.updateMinRate`), which check the same conjunction.
///
/// The consequence is shared by all three: `update_vault_rate` requires both
/// `rate >= min_rate` and `|old - new| / old <= max_rate_change_per_update`,
/// and that cap is bounded strictly below 100%. So a new rate can never be
/// more than double the current one, and a `min_rate` raised to `2x` a vault's
/// current rate or beyond leaves it with no reachable target — frozen until
/// the protocol admin lowers `min_rate` again. Below `2x` the vault admin can
/// escape by raising the cap. Deposits and withdrawals continue throughout at
/// the frozen rate; no funds are at risk.
pub fn update_min_rate(ctx: Context<UpdateProtocolConfig>, min_rate: u64) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        min_rate > 0
            && min_rate <= config.max_rate
            && min_rate <= config.default_rate
            && min_rate != config.min_rate,
        EmberError::ProtocolInvalidRate
    );

    let previous_min_rate = config.min_rate;
    config.min_rate = min_rate;

    emit_cpi!(events::MinRateUpdateEvent {
        previous_min_rate,
        new_min_rate: min_rate,
    });
    Ok(())
}

/// Port of `admin::update_max_rate`.
pub fn update_max_rate(ctx: Context<UpdateProtocolConfig>, max_rate: u64) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        max_rate >= config.min_rate
            && max_rate >= config.default_rate
            && max_rate != config.max_rate,
        EmberError::ProtocolInvalidRate
    );

    let previous_max_rate = config.max_rate;
    config.max_rate = max_rate;

    emit_cpi!(events::MaxRateUpdateEvent {
        previous_max_rate,
        new_max_rate: max_rate,
    });
    Ok(())
}

/// Port of `admin::update_default_rate`.
pub fn update_default_rate(ctx: Context<UpdateProtocolConfig>, default_rate: u64) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        default_rate >= config.min_rate
            && default_rate <= config.max_rate
            && default_rate != config.default_rate,
        EmberError::ProtocolInvalidRate
    );

    let previous_default_rate = config.default_rate;
    config.default_rate = default_rate;

    emit_cpi!(events::DefaultRateUpdateEvent {
        previous_default_rate,
        new_default_rate: default_rate,
    });
    Ok(())
}

/// Port of `admin::update_max_fee_percentage`.
pub fn update_max_fee_percentage(
    ctx: Context<UpdateProtocolConfig>,
    max_fee_percentage: u64,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        max_fee_percentage < PERCENT_MAX && max_fee_percentage != config.max_fee_percentage,
        EmberError::ProtocolInvalidFeePercentage
    );

    let previous_max_fee_percentage = config.max_fee_percentage;
    config.max_fee_percentage = max_fee_percentage;

    emit_cpi!(events::MaxAllowedFeePercentageUpdatedEvent {
        previous_max_fee_percentage,
        new_max_fee_percentage: max_fee_percentage,
    });
    Ok(())
}

/// Port of `admin::update_min_rate_interval`.
pub fn update_min_rate_interval(
    ctx: Context<UpdateProtocolConfig>,
    min_rate_interval: u64,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        min_rate_interval >= 60 * 1000
            && min_rate_interval <= config.max_rate_interval
            && min_rate_interval != config.min_rate_interval,
        EmberError::InvalidRateInterval
    );

    let previous_min_rate_interval = config.min_rate_interval;
    config.min_rate_interval = min_rate_interval;

    emit_cpi!(events::MinRateIntervalUpdateEvent {
        previous_min_rate_interval,
        new_min_rate_interval: min_rate_interval,
    });
    Ok(())
}

/// Port of `admin::update_max_rate_interval`.
pub fn update_max_rate_interval(
    ctx: Context<UpdateProtocolConfig>,
    max_rate_interval: u64,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    config.verify_admin(&ctx.accounts.admin.key())?;

    require!(
        max_rate_interval >= config.min_rate_interval
            && max_rate_interval <= MAX_RATE_INTERVAL
            && max_rate_interval != config.max_rate_interval,
        EmberError::InvalidRateInterval
    );

    let previous_max_rate_interval = config.max_rate_interval;
    config.max_rate_interval = max_rate_interval;

    emit_cpi!(events::MaxRateIntervalUpdateEvent {
        previous_max_rate_interval,
        new_max_rate_interval: max_rate_interval,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct InitializeProtocol<'info> {
    #[account(
        init,
        payer = upgrade_authority,
        space = 8 + ProtocolConfig::INIT_SPACE,
        seeds = [PROTOCOL_CONFIG_SEED],
        bump,
    )]
    pub config: Box<Account<'info, ProtocolConfig>>,

    /// Gates the call and pays the rent. Must be the program's upgrade
    /// authority. An immutable program has no upgrade authority, so
    /// `upgrade_authority_address` is `None` and this never matches — such a
    /// program cannot be initialised, which is correct: nobody could ever
    /// claim its admin role safely.
    ///
    /// This key is *not* recorded anywhere. It proves the caller is the
    /// deployer; [`Self::admin`] is who ends up holding the role.
    #[account(
        mut,
        constraint = program_data.upgrade_authority_address == Some(upgrade_authority.key())
            @ EmberError::Unauthorized,
    )]
    pub upgrade_authority: Signer<'info>,

    /// Becomes [`ProtocolConfig::admin`] and the initial
    /// [`ProtocolConfig::platform_fee_recipient`].
    ///
    /// A signer, not a bare pubkey, on purpose. Nothing can rotate the admin
    /// except the admin itself, so an address typed wrong here would own the
    /// protocol forever and no one could take it back — the same failure the
    /// upgrade-authority gate above exists to prevent. Requiring a signature
    /// proves the key exists and is controlled.
    ///
    /// May be the same account as [`Self::upgrade_authority`], in which case
    /// one signature covers both.
    pub admin: Signer<'info>,

    /// This program. Present only to prove that `program_data` really is this
    /// program's `ProgramData` account rather than some other program's.
    #[account(
        constraint = program.programdata_address()? == Some(program_data.key())
            @ EmberError::InvalidAccount,
    )]
    pub program: Program<'info, crate::program::EmberVaults>,

    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

/// Accounts for `accept_protocol_admin`: the nominee signs for themselves.
#[event_cpi]
#[derive(Accounts)]
pub struct AcceptProtocolAdmin<'info> {
    #[account(mut, seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    /// Must equal [`ProtocolConfig::pending_admin`].
    pub pending_admin: Signer<'info>,
}

/// Shared accounts for every `AdminCap`-gated setter.
#[event_cpi]
#[derive(Accounts)]
pub struct UpdateProtocolConfig<'info> {
    #[account(mut, seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    pub admin: Signer<'info>,
}
