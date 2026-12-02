/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Withdrawal request lifecycle from `ember_vaults::vault`: enqueueing a
//! redemption, cancelling one, and the operator's un-shared withdrawal path.
//!
//! Settlement itself lives in [`super::process`].

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::common;
use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{
    now_ms, ProtocolConfig, UserListEntry, Vault, VaultAccount, WithdrawalQueue, WithdrawalRequest,
    WithdrawalRequestAccount,
};

/// Port of `vault::redeem_shares`.
///
/// Locks the caller's shares in the vault's escrow and enqueues a request. The
/// shares are burnt, and the underlying paid out, only when the operator
/// settles the request — at the rate in force then, not now.
///
/// The request gets its own [`WithdrawalRequestAccount`], with the owner
/// paying its rent; settlement closes it and returns the rent. Its address
/// uses the owner's [`VaultAccount::next_request_nonce`], so clients derive it
/// from the owner's `VaultAccount` (nonce 0 if that does not exist yet).
///
/// `receiver` is rejected when unset. Move's note applies verbatim: Sui's
/// `public_transfer` to `@0x0` does not abort, it silently orphans the payout,
/// and Solana is no kinder — an unset receiver would fail at settlement with
/// the queue head already consumed. Catching it at enqueue time surfaces the
/// mistake where it is made.
///
/// The receiver's collateral account must already exist, so the requester pays
/// its rent rather than the operator — who cannot reclaim it, since the rent
/// returns to the account's owner.
///
/// It is NOT a guarantee that the payout lands: the receiver can close the
/// account between here and settlement, which skips the request and returns
/// the shares. Requiring it here removes the free and accidental cases and
/// puts a price on the deliberate one.
///
/// Errors:
/// - [`EmberError::InvalidAccount`] — `receiver` is the default pubkey, or
///   its collateral account does not exist or cannot take a transfer
/// - [`EmberError::AccountMismatch`] — `receiver_collateral` is not the
///   receiver's associated account for the vault's collateral
/// - [`EmberError::InsufficientShares`] — below `min_withdrawal_shares`
/// - [`EmberError::BlacklistedAccount`] — owner or receiver is blacklisted
/// - [`EmberError::WithdrawalNotAllowed`] — the withdrawal user list is
///   non-empty and the owner or receiver is not on it
/// - [`EmberError::TooManyPendingRequests`] — Solana-only per-owner limit,
///   see [`crate::constants`]
pub fn redeem_shares(ctx: Context<RedeemShares>, shares: u64, receiver: Pubkey) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let vault_key = ctx.accounts.vault.key();
    let owner = ctx.accounts.owner.key();

    {
        let vault = &ctx.accounts.vault;
        vault.verify_withdrawals_not_paused()?;
        require!(receiver != Pubkey::default(), EmberError::InvalidAccount);
        // The vault itself is not a valid receiver. Its collateral account is
        // the payout *source*, so settling such a request would transfer from
        // the account to itself — a no-op the token program accepts — burning
        // the owner's shares while paying the receiver nothing. Rejected here
        // so the request is never queued; `process_request` skips it as well,
        // for requests queued before this check existed.
        require_keys_neq!(receiver, vault_key, EmberError::InvalidAccount);

        // The payout account has to exist before the request is queued. See
        // the field's own note: settlement aborts on a missing one, so a
        // request to a receiver without it wedges the queue at its head.
        let collateral_mint = ctx.accounts.collateral_mint.key();
        let collateral_token_program = ctx.accounts.collateral_token_program.key();
        common::require_associated_address(
            &ctx.accounts.receiver_collateral.key(),
            &receiver,
            &collateral_mint,
            &collateral_token_program,
        )?;
        require!(
            common::can_receive_transfer(
                &ctx.accounts.receiver_collateral,
                &receiver,
                &collateral_mint,
                &collateral_token_program
            ),
            EmberError::InvalidAccount
        );

        vault.verify_not_blacklisted(&owner)?;
        vault.verify_not_blacklisted(&receiver)?;
        // Both ends, like the blacklist: shares moved to an unlisted address
        // cannot be queued, and a listed holder cannot pay out to an unlisted
        // one. `process_request` re-reads the list at settlement.
        vault.verify_withdrawal_allowed(UserListEntry::exists(
            &ctx.accounts.owner_withdrawal_user,
        ))?;
        vault.verify_withdrawal_allowed(UserListEntry::exists(
            &ctx.accounts.receiver_withdrawal_user,
        ))?;
    }

    let shares_to_redeem = shares;
    require!(
        shares_to_redeem >= ctx.accounts.vault.min_withdrawal_shares,
        EmberError::InsufficientShares
    );

    // Move joins the shares into `pending_shares_to_burn`; here they move into
    // the vault's escrow token account and the field tracks the same figure.
    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.share_token_program.key(),
            TransferChecked {
                from: ctx.accounts.owner_shares.to_account_info(),
                mint: ctx.accounts.share_mint.to_account_info(),
                to: ctx.accounts.vault_pending_shares.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        shares_to_redeem,
        ctx.accounts.share_mint.decimals,
    )?;

    let timestamp = now_ms()?;
    let total_shares = ctx.accounts.share_mint.supply;

    let vault = &mut ctx.accounts.vault;
    vault.pending_shares_to_burn = vault
        .pending_shares_to_burn
        .checked_add(shares_to_redeem)
        .ok_or(EmberError::InvalidAmount)?;

    // The estimate uses floor rounding so it matches what `process_request`
    // will actually pay. The ceil variant would preview one unit more than the
    // user receives.
    let estimated_withdraw_amount = vault.calculate_amount_from_shares_floor(shares_to_redeem)?;

    vault.sequence_number += 1;

    let request = WithdrawalRequest {
        owner,
        receiver,
        shares: shares_to_redeem,
        estimated_withdraw_amount,
        timestamp,
        sequence_number: vault.sequence_number,
    };

    let queue_index = ctx.accounts.withdrawal_queue.enqueue();

    // Port of `vault::update_account_state(.., add = true, index = none)`.
    let account = &mut ctx.accounts.account;
    account.init_if_new(ctx.bumps.account, vault_key, owner);
    require!(
        account.pending_withdrawal_requests.len() < MAX_PENDING_REQUESTS_PER_ACCOUNT,
        EmberError::TooManyPendingRequests
    );
    account.total_pending_withdrawal_shares = account
        .total_pending_withdrawal_shares
        .checked_add(shares_to_redeem)
        .ok_or(EmberError::InvalidAmount)?;
    account.pending_withdrawal_requests.push(request);

    let nonce = account.next_request_nonce;
    account.next_request_nonce = nonce.checked_add(1).ok_or(EmberError::InvalidAmount)?;

    let request_account = &mut ctx.accounts.withdrawal_request;
    request_account.bump = ctx.bumps.withdrawal_request;
    request_account.vault = vault_key;
    request_account.nonce = nonce;
    request_account.queue_index = queue_index;
    request_account.request = request;

    emit_cpi!(events::RequestRedeemedEvent {
        vault_id: vault_key,
        owner,
        receiver,
        shares: shares_to_redeem,
        timestamp,
        total_shares,
        total_shares_pending_to_burn: vault.pending_shares_to_burn,
        sequence_number: vault.sequence_number,
    });

    Ok(())
}

/// Port of `vault::cancel_pending_withdrawal_request`.
///
/// Flags a pending request for cancellation rather than removing it from the
/// queue: the operator still walks it in FIFO order, sees the flag, and
/// returns the shares instead of burning them. The vault sequence number is
/// deliberately not bumped — Move does not bump here either, and the emitted
/// `sequence_number` is the *request's*, not the vault's.
pub fn cancel_pending_withdrawal_request(
    ctx: Context<CancelWithdrawalRequest>,
    sequence_number: u128,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    ctx.accounts.vault.verify_withdrawals_not_paused()?;

    let vault_key = ctx.accounts.vault.key();
    let account = &mut ctx.accounts.account;

    // Stands in for Move's `table::contains(&vault.accounts, sender)`.
    require!(!account.is_empty(), EmberError::UserDoesNotHaveAccount);

    require!(
        !account.cancel_withdraw_request.contains(&sequence_number),
        EmberError::InvalidRequest
    );

    let index = account
        .pending_withdrawal_requests
        .iter()
        .position(|r| r.sequence_number == sequence_number);
    require!(index.is_some(), EmberError::InvalidRequest);
    let owner = account.pending_withdrawal_requests[index.unwrap()].owner;

    require!(
        account.cancel_withdraw_request.len() < MAX_CANCELLED_REQUESTS_PER_ACCOUNT,
        EmberError::CapacityExceeded
    );
    account.cancel_withdraw_request.push(sequence_number);

    emit_cpi!(events::RequestCancelledEvent {
        vault_id: vault_key,
        owner,
        sequence_number,
        cancel_withdraw_request: account.cancel_withdraw_request.clone(),
    });

    Ok(())
}

/// Port of `vault::withdraw_from_vault_without_redeeming_shares`.
///
/// Moves vault funds out to an allow-listed sub-account, for the operator to
/// deploy. Unlike the deposit counterpart, the destination is authenticated:
/// `destination` must be a token account actually owned by `sub_account`.
pub fn withdraw_from_vault_without_redeeming_shares(
    ctx: Context<WithdrawWithoutRedeemingShares>,
    sub_account: Pubkey,
    amount: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;

    let vault_key = ctx.accounts.vault.key();
    {
        let vault = &ctx.accounts.vault;
        vault.verify_privileged_operations_not_paused()?;
        require_keys_eq!(
            ctx.accounts.operator.key(),
            vault.operator,
            EmberError::InvalidPermission
        );
        require!(
            vault.sub_accounts.contains(&sub_account),
            EmberError::InvalidAccount
        );
        require!(
            amount > 0 && amount <= ctx.accounts.vault_collateral.amount,
            EmberError::InsufficientBalance
        );
    }
    require_keys_eq!(
        ctx.accounts.destination.owner,
        sub_account,
        EmberError::InvalidAccount
    );
    // Destination and source must be distinct accounts. An admin can make the
    // vault PDA a sub-account, which would let `destination` be the custody
    // account itself: the transfer moves nothing, so the event would report a
    // move that never happened.
    require_keys_neq!(
        ctx.accounts.destination.key(),
        ctx.accounts.vault_collateral.key(),
        EmberError::InvalidAccount
    );

    let previous_balance = ctx.accounts.vault_collateral.amount;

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
                to: ctx.accounts.destination.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
        ctx.accounts.collateral_mint.decimals,
    )?;

    ctx.accounts.vault_collateral.reload()?;
    let new_balance = ctx.accounts.vault_collateral.amount;

    let vault = &mut ctx.accounts.vault;
    vault.sequence_number += 1;

    emit_cpi!(events::VaultWithdrawalWithoutRedeemingSharesEvent {
        vault_id: vault_key,
        sub_account,
        previous_balance,
        new_balance,
        amount,
        sequence_number: vault.sequence_number,
    });

    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(shares: u64, receiver: Pubkey)]
pub struct RedeemShares<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.share_mint @ EmberError::InvalidAccount)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_PENDING_SHARES_SEED, vault.key().as_ref()],
        bump,
    )]
    pub vault_pending_shares: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        seeds = [WITHDRAWAL_QUEUE_SEED, vault.key().as_ref()],
        bump = withdrawal_queue.bump,
    )]
    pub withdrawal_queue: Box<Account<'info, WithdrawalQueue>>,

    /// One entry of Move's `Vault.accounts` table, created on first request.
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + VaultAccount::INIT_SPACE,
        seeds = [ACCOUNT_SEED, vault.key().as_ref(), owner.key().as_ref()],
        bump,
    )]
    pub account: Box<Account<'info, VaultAccount>>,

    #[account(mut)]
    pub owner: Signer<'info>,

    /// This request's own account, paid for by the owner and closed at
    /// settlement. Keyed by the owner's current nonce, read from `account`
    /// above (0 when `account` is being created by this call).
    #[account(
        init,
        payer = owner,
        space = 8 + WithdrawalRequestAccount::INIT_SPACE,
        seeds = [
            WITHDRAWAL_REQUEST_SEED,
            vault.key().as_ref(),
            owner.key().as_ref(),
            &account.next_request_nonce.to_le_bytes(),
        ],
        bump,
    )]
    pub withdrawal_request: Box<Account<'info, WithdrawalRequestAccount>>,

    #[account(
        mut,
        constraint = owner_shares.mint == vault.share_mint @ EmberError::InvalidAccount,
        constraint = owner_shares.owner == owner.key() @ EmberError::InvalidAccount,
    )]
    pub owner_shares: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: the owner's withdrawal-list entry. The address is pinned by
    /// `seeds`; membership is whether an account exists there, so it is
    /// passed even when the owner is not listed.
    #[account(seeds = [WITHDRAWAL_USER_SEED, vault.key().as_ref(), owner.key().as_ref()], bump)]
    pub owner_withdrawal_user: UncheckedAccount<'info>,

    /// CHECK: as `owner_withdrawal_user`, for `receiver`. The same account
    /// when the owner redeems to themselves.
    #[account(seeds = [WITHDRAWAL_USER_SEED, vault.key().as_ref(), receiver.as_ref()], bump)]
    pub receiver_withdrawal_user: UncheckedAccount<'info>,

    #[account(
        address = vault.collateral_mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    /// CHECK: the receiver's associated collateral account, which settlement
    /// pays into. Checked in the handler: its address against the derivation
    /// the operator uses, and that it is a live token account for this mint.
    ///
    /// Required to exist HERE because settlement ABORTS on a missing payout
    /// account rather than skipping it — see `process_request`, where only an
    /// account's state is a skip. A request queued to a receiver with no
    /// collateral account would therefore stop at the head of a FIFO queue and
    /// hold every request behind it until somebody created that account.
    pub receiver_collateral: UncheckedAccount<'info>,

    pub share_token_program: Interface<'info, TokenInterface>,
    pub collateral_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct CancelWithdrawalRequest<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [ACCOUNT_SEED, vault.key().as_ref(), owner.key().as_ref()],
        bump = account.bump,
    )]
    pub account: Box<Account<'info, VaultAccount>>,

    pub owner: Signer<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct WithdrawWithoutRedeemingShares<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(address = vault.collateral_mint @ EmberError::InvalidAccount)]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
    )]
    pub vault_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    pub operator: Signer<'info>,

    /// Must be owned by the `sub_account` named in the instruction data.
    #[account(
        mut,
        constraint = destination.mint == vault.collateral_mint @ EmberError::InvalidAccount,
    )]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
}
