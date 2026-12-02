/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Read-only quotes modelled on ERC-4626's view functions. Solana-only: Move
//! exposes `get_vault_tvl` and the `calculate_*` helpers as public view funs,
//! but Solana has no views.
//!
//! Each instruction writes its answer as return data and changes no state, so
//! clients call it through `simulateTransaction` (Anchor's `.view()`) without
//! signing or paying. Every figure comes from the same [`Vault`] helper the
//! real instruction uses, so a quote matches what that instruction would do at
//! the current rate.
//!
//! `withdraw` itself is not provided: the vault has no asset-denominated
//! withdrawal. `preview_withdraw`, `max_withdraw` and `max_redeem` are, so the
//! read surface matches `EmberVault.sol` — they describe what `redeem_shares`
//! would queue, not an immediate payout.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::EmberError;
use crate::state::{ProtocolConfig, UserListEntry, Vault, VaultAccount};

/// ERC-4626 `totalAssets`: the vault's TVL, `share_supply / rate`. Port of
/// `vault::get_vault_tvl`.
///
/// This is the rate-implied value of every share, including shares escrowed
/// in pending withdrawals. It is not what the custody account holds, because
/// the operator deploys collateral to sub-accounts.
pub fn total_assets(ctx: Context<Quote>) -> Result<u64> {
    ctx.accounts
        .vault
        .get_vault_tvl(ctx.accounts.share_mint.supply)
}

/// ERC-4626 `convertToShares`: shares for `assets` at the current rate,
/// rounded down.
pub fn convert_to_shares(ctx: Context<Quote>, assets: u64) -> Result<u64> {
    ctx.accounts.vault.calculate_shares_from_amount(assets)
}

/// ERC-4626 `convertToAssets`: collateral for `shares` at the current rate,
/// rounded down.
pub fn convert_to_assets(ctx: Context<Quote>, shares: u64) -> Result<u64> {
    ctx.accounts
        .vault
        .calculate_amount_from_shares_floor(shares)
}

/// ERC-4626 `previewDeposit`: shares `deposit_asset(assets, ..)` would mint.
///
/// Ignores limits, as ERC-4626 requires: a deposit can still fail on pause,
/// blacklist, deposit user list or max TVL. Check [`max_deposit`] for those.
pub fn preview_deposit(ctx: Context<Quote>, assets: u64) -> Result<u64> {
    ctx.accounts.vault.calculate_shares_from_amount(assets)
}

/// ERC-4626 `previewMint`: collateral `mint_shares(shares, ..)` would charge,
/// rounded up. Use it as `max_amount` for no slippage at the current rate.
pub fn preview_mint(ctx: Context<Quote>, shares: u64) -> Result<u64> {
    ctx.accounts.vault.calculate_amount_from_shares(shares)
}

/// ERC-4626 `previewRedeem`: collateral `shares` would pay out if settled at
/// the current rate, rounded down.
///
/// An estimate only. `redeem_shares` queues the request and
/// `process_withdrawal_requests` pays at the rate in force when it settles,
/// less any withdrawal fee, or returns the shares if the request is skipped.
/// Gross of withdrawal fees, which depend on the owner and the settlement
/// time. This is the same figure
/// stored as `estimated_withdraw_amount` on the request.
pub fn preview_redeem(ctx: Context<Quote>, shares: u64) -> Result<u64> {
    ctx.accounts
        .vault
        .calculate_amount_from_shares_floor(shares)
}

/// ERC-4626 `previewWithdraw`: shares that must be redeemed to receive
/// `assets`, rounded **up** so the quote never understates the cost.
///
/// Informational. Redemption is share-denominated on every chain, so there is
/// no instruction that takes an asset amount.
pub fn preview_withdraw(ctx: Context<Quote>, assets: u64) -> Result<u64> {
    ctx.accounts.vault.calculate_shares_from_amount_ceil(assets)
}

/// Whether the owner already holds the most pending withdrawal requests the
/// program allows.
///
/// `redeem_shares` rejects a ninth request with `TooManyPendingRequests`
/// ([`MAX_PENDING_REQUESTS_PER_ACCOUNT`]), so a quote that ignored this would
/// name an amount that cannot be redeemed. The account may not exist yet, in
/// which case the owner has no requests at all.
fn pending_requests_full(owner_account: &UncheckedAccount) -> Result<bool> {
    // Absent until the owner's first deposit or redeem, which means no
    // requests. The owner check matters: anyone can send lamports to this
    // address, and a system-owned account there must not read as live.
    if owner_account.owner != &crate::ID || owner_account.data_is_empty() {
        return Ok(false);
    }
    // Deserialized directly rather than through `Account::try_from`, which
    // would need an `'info`-lived borrow this view does not have.
    // `try_deserialize` still checks the discriminator.
    let data = owner_account.try_borrow_data()?;
    let account = VaultAccount::try_deserialize(&mut &data[..])?;
    Ok(account.pending_withdrawal_requests.len() >= MAX_PENDING_REQUESTS_PER_ACCOUNT)
}

/// ERC-4626 `maxRedeem`: shares the owner could queue for redemption now.
///
/// Zero when the protocol or the vault's withdrawals are paused, the owner is
/// blacklisted or missing from a non-empty withdrawal user list, or the
/// balance is below `min_withdrawal_shares` — below that floor no redemption
/// succeeds at all, so any other answer would be a number that reverts. `EmberVault.maxRedeem` returns the raw balance and ignores
/// both the blacklist and the floor; see the module docs.
///
/// The withdrawal queue itself has no capacity limit, so the vault-wide queue
/// has no bearing here. The PER-OWNER cap does: `redeem_shares` refuses a
/// ninth concurrent request, so this returns 0 once the owner is at
/// [`MAX_PENDING_REQUESTS_PER_ACCOUNT`].
///
/// That cap is Solana-only. Neither Move nor EVM has one, so neither
/// reference's view needed to know about it, and there is nothing here to be
/// faithful to. Quoting an amount that then reverts would be worse than EVM's
/// looser `maxRedeem`, which this port already tightens on pause, blacklist
/// and the minimum-shares floor.
pub fn max_redeem(ctx: Context<QuoteOwner>) -> Result<u64> {
    let owner = ctx.accounts.owner_shares.owner;
    let listed = UserListEntry::exists(&ctx.accounts.owner_withdrawal_user);
    if !can_withdraw(&ctx.accounts.config, &ctx.accounts.vault, &owner, listed) {
        return Ok(0);
    }
    if pending_requests_full(&ctx.accounts.owner_account)? {
        return Ok(0);
    }
    let balance = ctx.accounts.owner_shares.amount;
    if balance < ctx.accounts.vault.min_withdrawal_shares {
        return Ok(0);
    }
    Ok(balance)
}

/// ERC-4626 `maxWithdraw`: collateral the owner would receive for
/// [`max_redeem`] at the current rate, rounded down.
///
/// An estimate, like [`preview_redeem`]: settlement pays at the rate in force
/// when the operator processes the request, less any withdrawal fee.
pub fn max_withdraw(ctx: Context<QuoteOwner>) -> Result<u64> {
    let owner = ctx.accounts.owner_shares.owner;
    let listed = UserListEntry::exists(&ctx.accounts.owner_withdrawal_user);
    if !can_withdraw(&ctx.accounts.config, &ctx.accounts.vault, &owner, listed) {
        return Ok(0);
    }
    if pending_requests_full(&ctx.accounts.owner_account)? {
        return Ok(0);
    }
    let balance = ctx.accounts.owner_shares.amount;
    if balance < ctx.accounts.vault.min_withdrawal_shares {
        return Ok(0);
    }
    ctx.accounts
        .vault
        .calculate_amount_from_shares_floor(balance)
}

/// ERC-4626 `maxDeposit`: the most collateral `owner` can deposit right now.
///
/// Zero when the protocol or vault is paused, `owner` is blacklisted or a
/// sub-account, or `owner` is missing from a non-empty deposit user list.
/// Otherwise the headroom under `max_tvl`. Does not consider
/// `owner`'s token balance.
pub fn max_deposit(ctx: Context<QuoteDepositor>, owner: Pubkey) -> Result<u64> {
    let listed = UserListEntry::exists(&ctx.accounts.owner_deposit_user);
    if !can_deposit(&ctx.accounts.config, &ctx.accounts.vault, &owner, listed) {
        return Ok(0);
    }
    ctx.accounts
        .vault
        .max_deposit_amount(ctx.accounts.share_mint.supply)
}

/// ERC-4626 `maxMint`: the most shares `owner` can mint right now. Zero under
/// the same conditions as [`max_deposit`].
pub fn max_mint(ctx: Context<QuoteDepositor>, owner: Pubkey) -> Result<u64> {
    let listed = UserListEntry::exists(&ctx.accounts.owner_deposit_user);
    if !can_deposit(&ctx.accounts.config, &ctx.accounts.vault, &owner, listed) {
        return Ok(0);
    }
    ctx.accounts
        .vault
        .max_mint_shares(ctx.accounts.share_mint.supply)
}

/// The gates `redeem_shares` checks before pricing, as a bool rather than an
/// error. A sub-account is not excluded: Move's `redeem_shares` has no
/// `verify_not_sub_account`, unlike the deposit paths.
fn can_withdraw(config: &ProtocolConfig, vault: &Vault, owner: &Pubkey, listed: bool) -> bool {
    config.verify_protocol_not_paused().is_ok()
        && vault.verify_withdrawals_not_paused().is_ok()
        && vault.verify_not_blacklisted(owner).is_ok()
        && vault.is_withdrawal_allowed(listed)
}

/// The account-independent gates `deposit_asset` and `mint_shares` check
/// before pricing, as a bool rather than an error.
fn can_deposit(config: &ProtocolConfig, vault: &Vault, owner: &Pubkey, listed: bool) -> bool {
    config.verify_protocol_not_paused().is_ok()
        && vault.verify_deposits_not_paused().is_ok()
        && vault.verify_not_blacklisted(owner).is_ok()
        && vault.verify_not_sub_account(owner).is_ok()
        && vault.verify_deposit_allowed(listed).is_ok()
}

/// Accounts for every quote instruction. All read-only.
#[derive(Accounts)]
pub struct Quote<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, Mint>,
}

/// Accounts for the owner-scoped quotes. The owner is read off the token
/// account rather than passed as an argument, so the balance and the identity
/// cannot disagree.
#[derive(Accounts)]
pub struct QuoteOwner<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, Mint>,

    /// The owner's receipt-token account.
    #[account(constraint = owner_shares.mint == vault.share_mint @ EmberError::InvalidAccount)]
    pub owner_shares: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: the owner's withdrawal-list entry. The address is pinned by
    /// `seeds`; membership is whether an account exists there.
    #[account(seeds = [WITHDRAWAL_USER_SEED, vault.key().as_ref(), owner_shares.owner.as_ref()], bump)]
    pub owner_withdrawal_user: UncheckedAccount<'info>,

    /// CHECK: the owner's vault account, for their pending-request count. The
    /// address is pinned by `seeds`, and it does not exist until their first
    /// deposit or redeem, so it is read only when present.
    #[account(seeds = [ACCOUNT_SEED, vault.key().as_ref(), owner_shares.owner.as_ref()], bump)]
    pub owner_account: UncheckedAccount<'info>,
}

/// Accounts for `max_deposit` / `max_mint`: [`Quote`] plus the owner's
/// deposit-list entry.
#[derive(Accounts)]
#[instruction(owner: Pubkey)]
pub struct QuoteDepositor<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: InterfaceAccount<'info, Mint>,

    /// CHECK: `owner`'s deposit-list entry. The address is pinned by `seeds`;
    /// membership is whether an account exists there.
    #[account(seeds = [DEPOSIT_USER_SEED, vault.key().as_ref(), owner.as_ref()], bump)]
    pub owner_deposit_user: UncheckedAccount<'info>,
}
