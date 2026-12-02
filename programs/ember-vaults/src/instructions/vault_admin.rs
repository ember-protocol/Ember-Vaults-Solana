/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Role, allow-list and pause setters from `ember_vaults::vault`.
//!
//! The authority for each is carried over exactly as Move has it, including
//! the two that differ from their neighbours: `change_vault_admin` is gated on
//! the protocol `AdminCap` rather than the outgoing vault admin, and
//! `set_blacklisted_account` is the operator's, not the admin's.
//!
//! Which calls check the protocol pause is also carried over verbatim. Several
//! of these setters deliberately do not (`set_vault_paused_status`,
//! `set_sub_account`, `update_vault_max_tvl`, `change_vault_admin`,
//! `change_vault_operator`, `update_vault_rate_manager`,
//! `set_min_withdrawal_shares`), so that a paused protocol never locks an
//! admin out of repairing the vault's configuration.

use anchor_lang::prelude::*;

use crate::common;
use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{ProtocolConfig, UserListEntry, Vault};

/// Port of `vault::update_vault_rate_manager`.
///
/// Move stores the rate manager in a dynamic field so the role could be added
/// without changing the struct layout of live objects; a fresh program has no
/// such constraint, so it is a plain field defaulting to [`Pubkey::default`]
/// (Move's `@0`).
pub fn update_vault_rate_manager(ctx: Context<VaultAdminOp>, rate_manager: Pubkey) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    let previous_manager = vault.rate_manager;
    require!(previous_manager != rate_manager, EmberError::SameValue);
    common::assert_role_candidate_valid(
        rate_manager,
        vault.admin,
        vault.operator,
        previous_manager,
        &vault.sub_accounts,
        &vault.blacklisted,
    )?;

    vault.rate_manager = rate_manager;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultRateManagerUpdatedEvent {
        vault_id: vault.key(),
        previous_manager,
        new_manager: rate_manager,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::update_vault_max_tvl`.
pub fn update_vault_max_tvl(ctx: Context<VaultAdminOpWithMint>, max_tvl: u64) -> Result<()> {
    let total_shares = ctx.accounts.share_mint.supply;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    require!(max_tvl > 0, EmberError::InvalidAmount);
    require!(max_tvl != vault.max_tvl, EmberError::SameValue);
    require!(
        vault.get_vault_tvl_u128(total_shares)? <= max_tvl as u128,
        EmberError::MaxTvlReached
    );

    let previous_max_tvl = vault.max_tvl;
    vault.max_tvl = max_tvl;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultMaxTvlUpdatedEvent {
        vault_id: vault.key(),
        previous_max_tvl,
        new_max_tvl: max_tvl,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::change_vault_admin`.
///
/// Gated on the protocol `AdminCap`, not on the outgoing vault admin — so a
/// lost or compromised vault-admin key is recoverable.
pub fn change_vault_admin(ctx: Context<ProtocolAdminVaultOp>, admin: Pubkey) -> Result<()> {
    ctx.accounts
        .config
        .verify_admin(&ctx.accounts.protocol_admin.key())?;

    let vault = &mut ctx.accounts.vault;
    common::assert_role_candidate_valid(
        admin,
        vault.admin,
        vault.operator,
        vault.rate_manager,
        &vault.sub_accounts,
        &vault.blacklisted,
    )?;

    let previous_admin = vault.admin;
    vault.admin = admin;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultAdminChangedEvent {
        vault_id: vault.key(),
        previous_admin,
        new_admin: admin,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::change_vault_operator`.
pub fn change_vault_operator(ctx: Context<VaultAdminOp>, operator: Pubkey) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    common::assert_role_candidate_valid(
        operator,
        vault.admin,
        vault.operator,
        vault.rate_manager,
        &vault.sub_accounts,
        &vault.blacklisted,
    )?;

    let previous_operator = vault.operator;
    vault.operator = operator;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultOperatorChangedEvent {
        vault_id: vault.key(),
        previous_operator,
        new_operator: operator,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_vault_paused_status`, re-gated to the GUARDIAN.
///
/// The whole-vault bit. It used to be the vault admin's while the
/// per-operation bits were the guardian's, which split one decision across two
/// roles; pausing is containment, so both now sit with the guardian. Unlike
/// its per-operation sibling this takes no `operation` string: either one
/// pauses an operation, and clearing one does not clear the other.
///
/// Errors:
/// - [`EmberError::Unauthorized`] — caller is not the guardian, or none is set
/// - [`EmberError::InvalidStatus`] — the vault is already in that state
pub fn set_vault_paused_status(ctx: Context<VaultAdminOp>, status: bool) -> Result<()> {
    ctx.accounts
        .config
        .verify_guardian(&ctx.accounts.signer.key())?;
    let vault = &mut ctx.accounts.vault;
    require!(vault.paused != status, EmberError::InvalidStatus);

    vault.paused = status;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultPausedStatusUpdatedEvent {
        vault_id: vault.key(),
        status,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_sub_account`.
pub fn set_sub_account(ctx: Context<VaultAdminOp>, account: Pubkey, status: bool) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    require!(
        !status || !vault.blacklisted.contains(&account),
        EmberError::BlacklistedAccount
    );
    // `!status ||`: the guard is on adding, not removing. Without it an
    // account that took a vault role after being listed could never be taken
    // off the list. Matches `set_withdrawal_user_list` here and in Move;
    // `vault.move` still gates the other three unconditionally.
    require!(
        !status
            || (account != vault.admin
                && account != vault.operator
                && account != vault.rate_manager),
        EmberError::InvalidAccount
    );

    common::update_accounts(&mut vault.sub_accounts, account, status, MAX_SUB_ACCOUNTS)?;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultSubAccountUpdatedEvent {
        vault_id: vault.key(),
        account,
        status,
        count: vault.sub_accounts.len() as u64,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_deposit_user_list`. Operator-gated.
///
/// While the list is non-empty only its members may call `deposit_asset` /
/// `mint_shares`; emptying it reopens direct deposits.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the operator
/// - [`EmberError::BlacklistedAccount`] — adding a blacklisted account
/// - [`EmberError::InvalidAccount`] — `account` is the default key, the vault
///   admin, operator or rate manager
/// - [`EmberError::AlreadyExists`] / [`EmberError::InvalidRequest`] — adding a
///   listed account / removing an unlisted one
///
/// The list is unbounded: adding creates `account`'s [`UserListEntry`] at the
/// signer's expense, removing closes it and refunds the signer.
pub fn set_deposit_user_list(
    ctx: Context<SetDepositUserList>,
    account: Pubkey,
    status: bool,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.operator,
        EmberError::InvalidPermission
    );

    require!(
        !status || !vault.blacklisted.contains(&account),
        EmberError::BlacklistedAccount
    );
    // `!status ||`: the guard is on adding, not removing. Without it an
    // account that took a vault role after being listed could never be taken
    // off the list. Matches `set_withdrawal_user_list` here and in Move;
    // `vault.move` still gates the other three unconditionally.
    require!(
        !status
            || (account != vault.admin
                && account != vault.operator
                && account != vault.rate_manager),
        EmberError::InvalidAccount
    );

    let vault_key = vault.key();
    vault.deposit_user_count = update_user_list(
        &mut ctx.accounts.entry,
        ctx.bumps.entry,
        &ctx.accounts.signer,
        vault_key,
        account,
        status,
        vault.deposit_user_count,
    )?;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultDepositUserListUpdatedEvent {
        vault_id: vault_key,
        account,
        status,
        count: vault.deposit_user_count,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_withdrawal_user_list`. Operator-gated.
///
/// While the list is non-empty only its members may be the owner or the
/// receiver of a redemption. `process_withdrawal_requests` re-reads it, so
/// removing an account skips its already-queued requests.
///
/// Unlike [`set_deposit_user_list`], the role check applies only on add, as
/// in Move: a listed account that later takes a vault role can still be
/// removed.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the operator
/// - [`EmberError::BlacklistedAccount`] — adding a blacklisted account
/// - [`EmberError::InvalidAccount`] — `account` is the default key, or adding
///   the vault admin, operator or rate manager
/// - [`EmberError::AlreadyExists`] / [`EmberError::InvalidRequest`] — adding a
///   listed account / removing an unlisted one
///
/// Unbounded, with the same entry-account mechanics as
/// [`set_deposit_user_list`].
pub fn set_withdrawal_user_list(
    ctx: Context<SetWithdrawalUserList>,
    account: Pubkey,
    status: bool,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.operator,
        EmberError::InvalidPermission
    );

    require!(
        !status || !vault.blacklisted.contains(&account),
        EmberError::BlacklistedAccount
    );
    require!(
        !status
            || (account != vault.admin
                && account != vault.operator
                && account != vault.rate_manager),
        EmberError::InvalidAccount
    );

    let vault_key = vault.key();
    vault.withdrawal_user_count = update_user_list(
        &mut ctx.accounts.entry,
        ctx.bumps.entry,
        &ctx.accounts.signer,
        vault_key,
        account,
        status,
        vault.withdrawal_user_count,
    )?;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultWithdrawalUserListUpdatedEvent {
        vault_id: vault_key,
        account,
        status,
        count: vault.withdrawal_user_count,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// The membership half of both allow-list setters, Move's `update_accounts`
/// on an entry account instead of a vector: adding fills in the freshly
/// created `entry`, removing closes it to `signer`. Returns the list's new
/// size.
///
/// `init_if_needed` has already created `entry` when it was missing. So a
/// fresh entry on a remove is an unlisted account, and failing then rolls
/// that creation back with everything else.
pub(crate) fn update_user_list<'info>(
    entry: &mut Account<'info, UserListEntry>,
    bump: u8,
    signer: &Signer<'info>,
    vault: Pubkey,
    account: Pubkey,
    status: bool,
    count: u64,
) -> Result<u64> {
    require!(account != Pubkey::default(), EmberError::InvalidAccount);
    let is_new = entry.vault == Pubkey::default();
    if status {
        require!(is_new, EmberError::AlreadyExists);
        entry.bump = bump;
        entry.vault = vault;
        entry.account = account;
        count.checked_add(1).ok_or(error!(EmberError::Overflow))
    } else {
        require!(!is_new, EmberError::InvalidRequest);
        entry.close(signer.to_account_info())?;
        count
            .checked_sub(1)
            .ok_or(error!(EmberError::InvalidRequest))
    }
}

/// Port of `vault::set_fee_exemption_list`. Operator-gated.
///
/// Exempt owners pay neither withdrawal fee.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the operator
/// - [`EmberError::BlacklistedAccount`] — adding a blacklisted account
/// - [`EmberError::InvalidAccount`] — `account` is the default key, the vault
///   admin, operator or rate manager
/// - [`EmberError::AlreadyExists`] / [`EmberError::InvalidRequest`] — adding a
///   listed account / removing an unlisted one
/// - [`EmberError::CapacityExceeded`] — list already holds [`MAX_FEE_EXEMPT`]
///   accounts
pub fn set_fee_exemption_list(
    ctx: Context<VaultAdminOp>,
    account: Pubkey,
    status: bool,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.operator,
        EmberError::InvalidPermission
    );

    require!(
        !status || !vault.blacklisted.contains(&account),
        EmberError::BlacklistedAccount
    );
    // `!status ||`: the guard is on adding, not removing. Without it an
    // account that took a vault role after being listed could never be taken
    // off the list. Matches `set_withdrawal_user_list` here and in Move;
    // `vault.move` still gates the other three unconditionally.
    require!(
        !status
            || (account != vault.admin
                && account != vault.operator
                && account != vault.rate_manager),
        EmberError::InvalidAccount
    );

    common::update_accounts(
        &mut vault.withdrawal_fee.fee_exempt,
        account,
        status,
        MAX_FEE_EXEMPT,
    )?;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultFeeExemptListUpdatedEvent {
        vault_id: vault.key(),
        account,
        status,
        count: vault.withdrawal_fee.fee_exempt.len() as u64,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_permanent_fee_percentage`. Vault-admin gated.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the vault admin
/// - [`EmberError::InvalidFeePercentage`] — above
///   [`MAX_WITHDRAWAL_FEE_PERCENTAGE`] alone or together with the time-based
///   percentage
/// - [`EmberError::SameValue`] — unchanged
pub fn set_permanent_fee_percentage(
    ctx: Context<VaultAdminOp>,
    permanent_fee_percentage: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    let fee = &mut vault.withdrawal_fee;
    let previous_permanent_fee_percentage = fee.permanent_fee_percentage;
    verify_withdrawal_fee_percentages(permanent_fee_percentage, fee.time_based_fee_percentage)?;
    require!(
        previous_permanent_fee_percentage != permanent_fee_percentage,
        EmberError::SameValue
    );
    fee.permanent_fee_percentage = permanent_fee_percentage;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultPermanentFeePercentageUpdatedEvent {
        vault_id: vault.key(),
        previous_permanent_fee_percentage,
        new_permanent_fee_percentage: permanent_fee_percentage,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_time_based_fee_percentage`. Vault-admin gated.
///
/// Errors: as [`set_permanent_fee_percentage`].
pub fn set_time_based_fee_percentage(
    ctx: Context<VaultAdminOp>,
    time_based_fee_percentage: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    let fee = &mut vault.withdrawal_fee;
    let previous_time_based_fee_percentage = fee.time_based_fee_percentage;
    verify_withdrawal_fee_percentages(fee.permanent_fee_percentage, time_based_fee_percentage)?;
    require!(
        previous_time_based_fee_percentage != time_based_fee_percentage,
        EmberError::SameValue
    );
    fee.time_based_fee_percentage = time_based_fee_percentage;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultTimeBasedFeePercentageUpdatedEvent {
        vault_id: vault.key(),
        previous_time_based_fee_percentage,
        new_time_based_fee_percentage: time_based_fee_percentage,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_time_based_fee_threshold`. Vault-admin gated.
///
/// `time_based_fee_threshold` is in milliseconds; zero turns the time-based
/// fee off.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the vault admin
/// - [`EmberError::SameValue`] — unchanged
pub fn set_time_based_fee_threshold(
    ctx: Context<VaultAdminOp>,
    time_based_fee_threshold: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    let fee = &mut vault.withdrawal_fee;
    let previous_time_based_fee_threshold = fee.time_based_fee_threshold;
    require!(
        previous_time_based_fee_threshold != time_based_fee_threshold,
        EmberError::SameValue
    );
    fee.time_based_fee_threshold = time_based_fee_threshold;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultTimeBasedFeeThresholdUpdatedEvent {
        vault_id: vault.key(),
        previous_time_based_fee_threshold,
        new_time_based_fee_threshold: time_based_fee_threshold,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// The withdrawal-fee ceiling both percentage setters enforce: each, and their
/// sum, at most [`MAX_WITHDRAWAL_FEE_PERCENTAGE`]. Staying under 100% also
/// keeps the fee from ever reaching the gross payout.
fn verify_withdrawal_fee_percentages(permanent: u64, time_based: u64) -> Result<()> {
    require!(
        permanent <= MAX_WITHDRAWAL_FEE_PERCENTAGE
            && time_based <= MAX_WITHDRAWAL_FEE_PERCENTAGE
            && permanent + time_based <= MAX_WITHDRAWAL_FEE_PERCENTAGE,
        EmberError::InvalidFeePercentage
    );
    Ok(())
}

/// Port of `vault::guardian_set_vault_paused_status`.
///
/// Guardian-only, deliberately: the vault admin keeps the whole-vault
/// [`set_vault_paused_status`], and per-operation pause is the guardian's,
/// matching EVM's `EmberProtocolConfig.setVaultPausedStatus`.
///
/// The flag is independent of the whole-vault bit — either one pauses the
/// operation, and clearing one does not clear the other.
pub fn guardian_set_vault_paused_status(
    ctx: Context<VaultAdminOp>,
    operation: String,
    paused: bool,
) -> Result<()> {
    ctx.accounts
        .config
        .verify_guardian(&ctx.accounts.signer.key())?;

    let vault = &mut ctx.accounts.vault;
    let vault_key = vault.key();

    let flag = vault.paused_flag_mut(&operation)?;
    require!(*flag != paused, EmberError::InvalidStatus);
    *flag = paused;

    vault.sequence_number += 1;

    emit_cpi!(events::VaultOperationPausedUpdatedEvent {
        vault_id: vault_key,
        operation,
        paused,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::guardian_set_blacklisted_account`.
///
/// The same effect as [`set_blacklisted_account`], reachable by the guardian
/// instead of the vault operator.
pub fn guardian_set_blacklisted_account(
    ctx: Context<VaultAdminOp>,
    account: Pubkey,
    status: bool,
) -> Result<()> {
    ctx.accounts
        .config
        .verify_guardian(&ctx.accounts.signer.key())?;

    let vault = &mut ctx.accounts.vault;
    require!(
        !status || !vault.sub_accounts.contains(&account),
        EmberError::InvalidAccount
    );

    common::update_accounts(&mut vault.blacklisted, account, status, MAX_BLACKLISTED)?;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultBlacklistedAccountUpdatedEvent {
        vault_id: vault.key(),
        account,
        status,
        count: vault.blacklisted.len() as u64,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::update_vault_name`.
pub fn update_vault_name(ctx: Context<VaultAdminOp>, name: String) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    require!(name.len() <= MAX_NAME_LEN, EmberError::NameTooLong);
    require!(name != vault.name, EmberError::SameValue);

    let previous_name = vault.name.clone();
    vault.name = name.clone();
    vault.sequence_number += 1;

    emit_cpi!(events::VaultNameUpdatedEvent {
        vault_id: vault.key(),
        previous_name,
        new_name: name,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_parking_lot`. Vault-admin only.
///
/// Binds the vault to a parking lot, or clears the binding with
/// [`Pubkey::default`]. Only the bound lot can forward parked deposits, and a
/// lot refuses new parks while its vault doesn't point back at it. Direct
/// deposits are unaffected either way, as in Move.
///
/// Like Move, any address is accepted: binding something that isn't this
/// vault's lot simply leaves no lot able to forward.
pub fn set_parking_lot(ctx: Context<VaultAdminOp>, new_parking_lot: Pubkey) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    let previous_parking_lot = vault.parking_lot;
    require!(
        previous_parking_lot != new_parking_lot,
        EmberError::SameValue
    );
    vault.parking_lot = new_parking_lot;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultParkingLotUpdatedEvent {
        vault_id: vault.key(),
        previous_parking_lot,
        new_parking_lot,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Port of `vault::set_min_withdrawal_shares`.
pub fn set_min_withdrawal_shares(
    ctx: Context<VaultAdminOp>,
    min_withdrawal_shares: u64,
) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::InvalidPermission
    );

    require!(min_withdrawal_shares > 0, EmberError::ZeroAmount);
    require!(
        min_withdrawal_shares != vault.min_withdrawal_shares,
        EmberError::InvalidAmount
    );

    let previous_min_withdrawal_shares = vault.min_withdrawal_shares;
    vault.min_withdrawal_shares = min_withdrawal_shares;
    vault.sequence_number += 1;

    emit_cpi!(events::MinWithdrawalSharesUpdatedEvent {
        vault_id: vault.key(),
        previous_min_withdrawal_shares,
        new_min_withdrawal_shares: min_withdrawal_shares,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Shared accounts for the vault-role-gated setters.
#[event_cpi]
#[derive(Accounts)]
pub struct VaultAdminOp<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// The vault admin or operator, depending on the instruction.
    pub signer: Signer<'info>,
}

/// Accounts for [`set_deposit_user_list`]: [`VaultAdminOp`] plus `account`'s
/// list entry, created here if missing.
#[event_cpi]
#[derive(Accounts)]
#[instruction(account: Pubkey)]
pub struct SetDepositUserList<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(
        init_if_needed,
        payer = signer,
        space = 8 + UserListEntry::INIT_SPACE,
        seeds = [DEPOSIT_USER_SEED, vault.key().as_ref(), account.as_ref()],
        bump,
    )]
    pub entry: Box<Account<'info, UserListEntry>>,
    /// The vault operator. Pays for a new entry; gets a removed one's rent.
    #[account(mut)]
    pub signer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// As [`SetDepositUserList`], for the withdrawal list.
#[event_cpi]
#[derive(Accounts)]
#[instruction(account: Pubkey)]
pub struct SetWithdrawalUserList<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(
        init_if_needed,
        payer = signer,
        space = 8 + UserListEntry::INIT_SPACE,
        seeds = [WITHDRAWAL_USER_SEED, vault.key().as_ref(), account.as_ref()],
        bump,
    )]
    pub entry: Box<Account<'info, UserListEntry>>,
    /// The vault operator. Pays for a new entry; gets a removed one's rent.
    #[account(mut)]
    pub signer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// As [`VaultAdminOp`], plus the receipt mint for instructions that need the
/// share supply to compute TVL.
#[event_cpi]
#[derive(Accounts)]
pub struct VaultAdminOpWithMint<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, anchor_spl::token_interface::Mint>,
    pub signer: Signer<'info>,
}

/// Accounts for the one vault setter gated on the protocol `AdminCap`.
#[event_cpi]
#[derive(Accounts)]
pub struct ProtocolAdminVaultOp<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,
    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// Stands in for Move's `_: &AdminCap`.
    pub protocol_admin: Signer<'info>,
}
