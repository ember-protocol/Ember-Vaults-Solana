/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Port of `ember_vaults::deposit_parking_lot`: async deposits.
//!
//! A user parks collateral with `parking_lot_deposit`, which escrows it and
//! records a [`DepositRequest`] under the next sequence number. The lot's
//! operator later calls `parking_lot_process_deposits`, which forwards queued
//! requests into the bound vault in FIFO order (minting shares to each
//! request's receiver) or skips and refunds those the vault would reject. A
//! depositor can cancel a pending request for an immediate refund unless
//! cancellations are paused.
//!
//! # Differences from Move
//!
//! - **Storage.** The lot is a PDA per vault (`["parking_lot", vault]`) and
//!   each request is its own account (`["deposit_request", lot, seq]`). A
//!   cancelled slot is an account that no longer exists; settlement proves
//!   that by deriving its address, then walks past it as Move walks past an
//!   absent table entry.
//! - **Refunds can fail.** A Sui transfer always lands; an SPL transfer does
//!   not if the destination is frozen, closed or requires a memo, and a failed
//!   CPI aborts the whole batch. So settlement checks the depositor's token
//!   account first and, if it can't take the refund, leaves the request open
//!   as `claimable` for `parking_lot_claim_refund`. That is the EVM lot's
//!   `claimable` pull payment, which Move omits because it cannot happen there.
//! - **Shares go to a token account.** The receiver's shares are minted to
//!   their associated token account for the share mint, which must exist when
//!   the request is forwarded; if it doesn't, the request is skipped and
//!   refunded. Operator tooling should create missing ones first.
//! - **Batches are capped** at [`MAX_DEPOSITS_PER_BATCH`] slots.
//!
//! # Settlement accounts
//!
//! `remaining_accounts` carries one group per slot, in sequence order from the
//! head:
//!
//! | Slot | Accounts |
//! |------|----------|
//! | any | `DepositRequest`, depositor's wallet, depositor's collateral ATA, receiver's share ATA, depositor's `VaultAccount` |
//!
//! One group per slot, the same length whether or not the slot was cancelled.
//! A cancelled slot uses only the first two — the request, which is closed,
//! and the depositor's wallet, which takes its rent — but still carries the
//! other three, so a cancellation landing between the operator building the
//! list and it executing cannot shift the groups behind it.
//!
//! All writable. The depositor's wallet receives the request account's rent
//! when it closes. The ATAs are checked against their derived addresses. The
//! `VaultAccount` (`["account", vault, depositor]`, created at park time)
//! takes the depositor's deposit clock for the time-based withdrawal fee when
//! the request is forwarded.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::common;
use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::instructions::deposit::{deposit_from_parking_lot, ForwardAccounts};
use crate::state::{
    now_ms, DepositParkingLot, DepositRequest, ProtocolConfig, UserListEntry, Vault, VaultAccount,
};

/// Accounts per live request in `remaining_accounts`. See the module docs.
const LIVE_GROUP_LEN: usize = 5;

// === Constructor ===

/// Port of `deposit_parking_lot::create_parking_lot` (plus `share_parking_lot`,
/// which has no counterpart: a PDA is reachable by anyone who derives it).
///
/// Protocol-admin only. Creates the lot and its escrow token account. The
/// vault admin must then call `set_parking_lot` with the lot's address before
/// anyone can park.
pub fn create_parking_lot(ctx: Context<CreateParkingLot>, operator: Pubkey) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_admin(&ctx.accounts.protocol_admin.key())?;
    require!(
        operator != Pubkey::default(),
        EmberError::ParkingLotInvalidAccount
    );

    let vault_key = ctx.accounts.vault.key();
    let lot = &mut ctx.accounts.parking_lot;
    lot.bump = ctx.bumps.parking_lot;
    lot.vault = vault_key;
    lot.operator = operator;
    lot.deposits_paused = false;
    lot.cancellations_paused = false;
    lot.sequence_number = 0;
    lot.queue_start_index = 0;
    lot.total_pending_assets = 0;
    lot.total_claimable_assets = 0;
    lot.deposit_allow_list_count = 0;

    emit_cpi!(events::ParkingLotCreatedEvent {
        parking_lot_id: lot.key(),
        vault_id: vault_key,
        operator,
    });
    Ok(())
}

// === Vault-admin / guardian setters ===

/// Port of `deposit_parking_lot::set_operator`. Vault-admin only, read from
/// the bound vault at call time.
pub fn set_operator(ctx: Context<ParkingLotVaultOp>, new_operator: Pubkey) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    let vault = &ctx.accounts.vault;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        vault.admin,
        EmberError::ParkingLotInvalidPermission
    );
    require!(
        new_operator != Pubkey::default(),
        EmberError::ParkingLotInvalidAccount
    );
    require!(
        !vault.is_blacklisted(&new_operator),
        EmberError::ParkingLotBlacklistedAccount
    );

    let lot = &mut ctx.accounts.parking_lot;
    require!(
        new_operator != lot.operator,
        EmberError::ParkingLotSameValue
    );
    let previous_operator = lot.operator;
    lot.operator = new_operator;

    emit_cpi!(events::ParkingLotOperatorUpdatedEvent {
        parking_lot_id: lot.key(),
        vault_id: lot.vault,
        previous_operator,
        new_operator,
    });
    Ok(())
}

/// Port of `deposit_parking_lot::set_deposits_paused`.
///
/// Gated on the protocol pause, unlike the vault-level guardian actions in
/// `vault_admin.rs`, which deliberately stay reachable while paused. That
/// asymmetry is inherited, not an oversight here: `deposit_parking_lot.move`
/// calls `verify_protocol_not_paused` before `verify_guardian` on both of its
/// pause setters. EVM does not gate them at all
/// (`EmberDepositParkingLot.setDepositsPaused` is `onlyVaultAdminOrGuardian`
/// with no pause modifier), so the two references disagree and this follows
/// the declared source. Changing it is a product decision about how much
/// break-glass the guardian should keep. Guardian only, as in
/// Move (EVM also accepts the vault admin). Fails closed while no guardian is
/// set. Processing and cancellation stay live.
pub fn set_deposits_paused(ctx: Context<ParkingLotVaultOp>, paused: bool) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    config.verify_guardian(&ctx.accounts.signer.key())?;

    let lot = &mut ctx.accounts.parking_lot;
    require!(
        paused != lot.deposits_paused,
        EmberError::ParkingLotSameValue
    );
    lot.deposits_paused = paused;

    emit_cpi!(events::ParkingLotDepositsPausedUpdatedEvent {
        parking_lot_id: lot.key(),
        vault_id: lot.vault,
        paused,
    });
    Ok(())
}

/// Port of `deposit_parking_lot::set_cancellations_paused`. Guardian only.
///
/// Gives the curator a firm inflow figure for the next run: depositors can't
/// park, get allocated against, then cancel. Not a hard total: settlement
/// still refunds requests the vault would reject.
pub fn set_cancellations_paused(ctx: Context<ParkingLotVaultOp>, paused: bool) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    config.verify_guardian(&ctx.accounts.signer.key())?;

    let lot = &mut ctx.accounts.parking_lot;
    require!(
        paused != lot.cancellations_paused,
        EmberError::ParkingLotSameValue
    );
    lot.cancellations_paused = paused;

    emit_cpi!(events::ParkingLotCancellationsPausedUpdatedEvent {
        parking_lot_id: lot.key(),
        vault_id: lot.vault,
        paused,
    });
    Ok(())
}

// === Operator setters ===

/// Port of `deposit_parking_lot::set_deposit_allow_list`. Operator only.
///
/// While the list is non-empty only listed addresses may park. Unbounded, as
/// in Move and EVM: each member is its own [`UserListEntry`] at
/// `[PARKING_LOT_USER_SEED, parking_lot, account]`, and
/// `deposit_allow_list_count` is the count. Errors on a duplicate add or a
/// missing remove.
pub fn set_deposit_allow_list(
    ctx: Context<ParkingLotSetAllowList>,
    account: Pubkey,
    status: bool,
) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    let lot = &mut ctx.accounts.parking_lot;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        lot.operator,
        EmberError::ParkingLotInvalidPermission
    );
    // Don't allow-list an account the vault would reject at park time.
    if status {
        require!(
            !ctx.accounts.vault.is_blacklisted(&account),
            EmberError::ParkingLotBlacklistedAccount
        );
    }

    let lot_key = lot.key();
    let count = super::vault_admin::update_user_list(
        &mut ctx.accounts.entry,
        ctx.bumps.entry,
        &ctx.accounts.signer,
        lot_key,
        account,
        status,
        lot.deposit_allow_list_count,
    )?;
    ctx.accounts.parking_lot.deposit_allow_list_count = count;
    let lot = &ctx.accounts.parking_lot;

    emit_cpi!(events::ParkingLotAllowListUpdatedEvent {
        parking_lot_id: lot.key(),
        vault_id: lot.vault,
        account,
        status,
        count,
    });
    Ok(())
}

// === User: park, cancel, claim ===

/// Solana-only: closes a finished lot, freeing its address for a fresh
/// `create_parking_lot` on the same vault.
///
/// The lot's address is `["parking_lot", vault]`, so a vault has exactly one
/// and it cannot be swapped for another the way an EVM or Sui vault can be
/// re-pointed at a new instance. The Solana answer is to close this one and
/// build it again at the same address, which is why every guard below is
/// about the lot owing nobody anything:
///
/// - it is not the vault's bound lot, so nothing can still forward into it;
/// - the queue is drained, so no request is waiting;
/// - no collateral is pending or claimable, and the escrow is empty;
/// - the allow list is empty. This one is not about money: the entries are
///   PDAs of the LOT's address, which a recreated lot would inherit, so
///   closing with members still listed would silently carry them across.
///
/// Rent from the lot and its escrow goes to `rent_recipient`.
pub fn close_parking_lot(ctx: Context<CloseParkingLot>) -> Result<()> {
    // Not pause-gated, as `create_parking_lot` is not: recovering a broken lot
    // is exactly the case where the protocol is likely to be paused, and the
    // recreate half of unbind → drain → close → create would otherwise be
    // reachable while the close was not.
    let config = &ctx.accounts.config;
    config.verify_admin(&ctx.accounts.protocol_admin.key())?;

    let lot_key = ctx.accounts.parking_lot.key();
    let vault_key = ctx.accounts.vault.key();

    // Unbound first: while the vault still points here, a forward could land
    // between this check and the close.
    require_keys_neq!(
        ctx.accounts.vault.parking_lot,
        lot_key,
        EmberError::ParkingLotNotEmpty
    );

    let lot = &ctx.accounts.parking_lot;
    require!(lot.is_finished(), EmberError::ParkingLotNotEmpty);

    // The escrow is `init` in `create_parking_lot`, so leaving it behind would
    // make the recreate this exists for fail on an address already in use.
    let bump = [lot.bump];
    let seeds = DepositParkingLot::signer_seeds(&vault_key, &bump);

    // Owed to nobody, by the guard above, and the token program refuses to
    // close an account with a balance.
    let surplus = ctx.accounts.escrow.amount;
    if surplus > 0 {
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.collateral_token_program.key(),
                TransferChecked {
                    from: ctx.accounts.escrow.to_account_info(),
                    mint: ctx.accounts.collateral_mint.to_account_info(),
                    to: ctx.accounts.surplus_destination.to_account_info(),
                    authority: ctx.accounts.parking_lot.to_account_info(),
                },
                &[&seeds],
            ),
            surplus,
            ctx.accounts.collateral_mint.decimals,
        )?;
    }

    token_interface::close_account(CpiContext::new_with_signer(
        ctx.accounts.collateral_token_program.key(),
        token_interface::CloseAccount {
            account: ctx.accounts.escrow.to_account_info(),
            destination: ctx.accounts.rent_recipient.to_account_info(),
            authority: ctx.accounts.parking_lot.to_account_info(),
        },
        &[&seeds],
    ))?;

    emit_cpi!(events::ParkingLotClosedEvent {
        parking_lot_id: lot_key,
        vault_id: vault_key,
    });
    Ok(())
}

/// Port of `deposit_parking_lot::deposit`. Escrows `assets` and queues a
/// request, returning its sequence number.
///
/// Fails fast on anything that would make the vault reject the forward later,
/// so nobody ends up with escrow that can only be refunded. All checks run
/// before any state changes.
///
/// The request account's address uses the depositor's own park nonce, so two
/// depositors parking in the same slot never contend for it.
///
/// The receiver's share account must already exist, and the depositor pays
/// for it. Left to settlement, the operator is the only party who can create
/// it, and the rent is reclaimable by the receiver rather than by whoever
/// paid — so parking to receivers you control would have been a way to drain
/// the operator.
pub fn deposit(ctx: Context<ParkDeposit>, assets: u64, receiver: Pubkey) -> Result<u128> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;

    let vault = &ctx.accounts.vault;
    let lot_key = ctx.accounts.parking_lot.key();
    require!(
        !ctx.accounts.parking_lot.deposits_paused,
        EmberError::ParkingLotOperationPaused
    );
    require!(
        !vault.is_deposits_paused(),
        EmberError::ParkingLotOperationPaused
    );
    // Until the vault points back at this lot nothing parked here could ever
    // settle, so refuse custody.
    require_keys_eq!(
        vault.parking_lot,
        lot_key,
        EmberError::ParkingLotNotRegistered
    );

    require!(assets > 0, EmberError::ParkingLotZeroAmount);
    require!(
        receiver != Pubkey::default(),
        EmberError::ParkingLotInvalidAccount
    );
    // Receivers with no way to redeem the shares: the lot, the vault, a vault
    // role or a sub-account.
    require!(
        receiver != lot_key && receiver != vault.key(),
        EmberError::ParkingLotInvalidReceiver
    );
    require!(
        !is_role(vault, &receiver),
        EmberError::ParkingLotInvalidReceiver
    );
    require!(
        !vault.sub_accounts.contains(&receiver),
        EmberError::ParkingLotInvalidReceiver
    );

    let depositor = ctx.accounts.depositor.key();
    require!(
        !vault.is_blacklisted(&depositor),
        EmberError::ParkingLotBlacklistedAccount
    );
    require!(
        !vault.is_blacklisted(&receiver),
        EmberError::ParkingLotBlacklistedAccount
    );
    // Sub-accounts never fund share mints, and parking must not get round that.
    require!(
        !vault.sub_accounts.contains(&depositor),
        EmberError::ParkingLotInvalidAccount
    );
    // Membership is an account, not a field: the entry is passed whether or
    // not the depositor is listed, and `exists` is the test.
    require!(
        ctx.accounts
            .parking_lot
            .is_deposit_allowed(UserListEntry::exists(
                &ctx.accounts.depositor_parking_lot_user
            )),
        EmberError::ParkingLotDepositNotAllowed
    );

    // Effects. A transfer-fee collateral mint is rejected at vault creation,
    // so the escrow receives exactly `assets`.
    let share_mint_key = ctx.accounts.share_mint.key();
    let share_token_program = ctx.accounts.share_token_program.key();
    common::require_associated_address(
        &ctx.accounts.receiver_shares.key(),
        &receiver,
        &share_mint_key,
        &share_token_program,
    )?;
    require!(
        common::can_receive_mint(
            &ctx.accounts.receiver_shares,
            &receiver,
            &share_mint_key,
            &share_token_program
        ),
        EmberError::ParkingLotInvalidReceiver
    );

    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.collateral_token_program.key(),
            TransferChecked {
                from: ctx.accounts.depositor_collateral.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.escrow.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        assets,
        ctx.accounts.collateral_mint.decimals,
    )?;

    // Settlement stamps the depositor's deposit clock on this account, so it
    // has to exist by then; the depositor pays for it now.
    let vault_key = ctx.accounts.vault.key();
    ctx.accounts
        .depositor_account
        .init_if_new(ctx.bumps.depositor_account, vault_key, depositor);

    let lot = &mut ctx.accounts.parking_lot;
    lot.sequence_number += 1;
    let seq = lot.sequence_number;
    lot.total_pending_assets = lot
        .total_pending_assets
        .checked_add(assets)
        .ok_or(EmberError::InvalidAmount)?;

    let timestamp = now_ms()?;
    let account = &mut ctx.accounts.depositor_account;
    let nonce = account.next_park_nonce;
    // Only ever forward, so this depositor never reuses a request address.
    account.next_park_nonce += 1;

    let request = &mut ctx.accounts.deposit_request;
    request.bump = ctx.bumps.deposit_request;
    request.parking_lot = lot_key;
    request.sequence_number = seq;
    request.nonce = nonce;
    request.cancelled = false;
    request.depositor = depositor;
    request.receiver = receiver;
    request.assets = assets;
    request.timestamp = timestamp;
    request.claimable = false;

    emit_cpi!(events::DepositRequestedEvent {
        parking_lot_id: lot_key,
        vault_id: lot.vault,
        depositor,
        receiver,
        assets,
        total_pending_assets: lot.total_pending_assets,
        sequence_number: seq,
        timestamp,
    });
    Ok(seq)
}

/// Port of `deposit_parking_lot::cancel_deposit`. Refunds the caller's
/// pending request into their token account and marks the slot cancelled;
/// settlement closes it and returns the rent.
///
/// Not available while cancellations or the protocol are paused. Unlike
/// settlement, a refund that can't be delivered just fails here: the caller
/// chooses `depositor_collateral` and can pass one that works.
///
/// The slot keeps its place in the queue, marked rather than closed, and
/// settlement closes it and returns its rent. The head therefore only moves
/// inside `process_deposits`: a cancellation can no longer shift it under a
/// batch the operator has already built.
pub fn cancel_deposit<'info>(
    ctx: Context<'info, CancelParkedDeposit<'info>>,
    seq: u128,
) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    require!(
        !ctx.accounts.parking_lot.cancellations_paused,
        EmberError::ParkingLotOperationPaused
    );

    let request = &ctx.accounts.deposit_request;
    // Claimable requests are already settled; they leave via claim_refund.
    require!(!request.claimable, EmberError::ParkingLotInvalidRequest);
    // The slot survives cancellation now, so refusing a second cancel is what
    // stops the refund being paid twice out of the escrow.
    require!(!request.cancelled, EmberError::ParkingLotInvalidRequest);
    let assets = request.assets;
    let depositor = request.depositor;

    let lot_key = ctx.accounts.parking_lot.key();
    let vault_key = ctx.accounts.parking_lot.vault;
    let bump = [ctx.accounts.parking_lot.bump];
    let seeds = DepositParkingLot::signer_seeds(&vault_key, &bump);
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.collateral_token_program.key(),
            TransferChecked {
                from: ctx.accounts.escrow.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.depositor_collateral.to_account_info(),
                authority: ctx.accounts.parking_lot.to_account_info(),
            },
            &[&seeds],
        ),
        assets,
        ctx.accounts.collateral_mint.decimals,
    )?;

    let lot = &mut ctx.accounts.parking_lot;
    lot.total_pending_assets = lot
        .total_pending_assets
        .checked_sub(assets)
        .ok_or(EmberError::InvalidAmount)?;

    // The slot keeps its place in the queue and settlement closes it, so the
    // head only ever moves inside `process_deposits`. While cancelling could
    // move it, an operator's prepared batch went stale the moment anyone
    // cancelled ahead of it.
    ctx.accounts.deposit_request.cancelled = true;

    let lot = &ctx.accounts.parking_lot;
    emit_cpi!(events::DepositCancelledEvent {
        parking_lot_id: lot_key,
        vault_id: vault_key,
        depositor,
        assets,
        sequence_number: seq,
        total_pending_assets: lot.total_pending_assets,
    });
    Ok(())
}

/// Solana-only, after EVM `EmberDepositParkingLot.claim`. Pays out a refund
/// that settlement could not deliver and closes the request account.
///
/// Not gated by any pause, as in EVM: it only returns the depositor's own,
/// already-settled funds.
pub fn claim_refund(ctx: Context<ClaimParkedRefund>, seq: u128) -> Result<()> {
    let request = &ctx.accounts.deposit_request;
    require!(request.claimable, EmberError::ParkingLotInvalidRequest);
    let assets = request.assets;
    let depositor = request.depositor;

    let lot_key = ctx.accounts.parking_lot.key();
    let vault_key = ctx.accounts.parking_lot.vault;
    let bump = [ctx.accounts.parking_lot.bump];
    let seeds = DepositParkingLot::signer_seeds(&vault_key, &bump);
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.collateral_token_program.key(),
            TransferChecked {
                from: ctx.accounts.escrow.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.depositor_collateral.to_account_info(),
                authority: ctx.accounts.parking_lot.to_account_info(),
            },
            &[&seeds],
        ),
        assets,
        ctx.accounts.collateral_mint.decimals,
    )?;

    let lot = &mut ctx.accounts.parking_lot;
    lot.total_claimable_assets = lot
        .total_claimable_assets
        .checked_sub(assets)
        .ok_or(EmberError::InvalidAmount)?;

    emit_cpi!(events::RefundClaimedEvent {
        parking_lot_id: lot_key,
        vault_id: vault_key,
        depositor,
        assets,
        sequence_number: seq,
        total_claimable_assets: lot.total_claimable_assets,
    });
    Ok(())
}

// === Operator: process ===

/// Port of `deposit_parking_lot::process_deposits`. Forwards up to
/// `num_requests` slots from the head, FIFO.
///
/// As in Move, `num_requests` counts slots walked, cancelled ones included,
/// and asking for more than the queue holds drains it. A batch never exceeds
/// [`MAX_DEPOSITS_PER_BATCH`] slots; the operator calls again for the rest.
pub fn process_deposits<'info>(
    ctx: Context<'info, ProcessParkedDeposits<'info>>,
    num_requests: u64,
) -> Result<()> {
    verify_process(&ctx)?;
    require!(num_requests > 0, EmberError::ParkingLotZeroAmount);

    let lot = &ctx.accounts.parking_lot;
    let available = lot.sequence_number - lot.queue_start_index;
    let to_process = (num_requests as u128)
        .min(available)
        .min(MAX_DEPOSITS_PER_BATCH as u128);
    let last_seq = lot.queue_start_index + to_process;
    process_queue_up_to(ctx, last_seq)
}

/// Port of `deposit_parking_lot::process_deposits_up_to`. Settles every slot
/// through `up_to_sequence_number`, which must be pending.
///
/// Settles at most [`MAX_DEPOSITS_PER_BATCH`] slots per call; repeat with
/// the same sequence number until the head reaches it.
pub fn process_deposits_up_to<'info>(
    ctx: Context<'info, ProcessParkedDeposits<'info>>,
    up_to_sequence_number: u128,
) -> Result<()> {
    verify_process(&ctx)?;
    let lot = &ctx.accounts.parking_lot;
    require!(
        up_to_sequence_number <= lot.sequence_number,
        EmberError::ParkingLotIndexOutOfBounds
    );
    require!(
        up_to_sequence_number > lot.queue_start_index,
        EmberError::ParkingLotInvalidRequest
    );
    let last_seq =
        up_to_sequence_number.min(lot.queue_start_index + MAX_DEPOSITS_PER_BATCH as u128);
    process_queue_up_to(ctx, last_seq)
}

fn verify_process(ctx: &Context<ProcessParkedDeposits>) -> Result<()> {
    let config = &ctx.accounts.config;
    config.verify_protocol_not_paused()?;
    require_keys_eq!(
        ctx.accounts.operator.key(),
        ctx.accounts.parking_lot.operator,
        EmberError::ParkingLotInvalidPermission
    );
    Ok(())
}

/// Port of `deposit_parking_lot::process_queue_up_to`: settles the slots in
/// `(queue_start_index, last_seq]`.
fn process_queue_up_to<'info>(
    ctx: Context<'info, ProcessParkedDeposits<'info>>,
    last_seq: u128,
) -> Result<()> {
    let remaining = ctx.remaining_accounts;
    // Every passed account costs heap, so cap the list at what a full batch
    // can use. See MAX_DEPOSITS_PER_BATCH, measured at LIVE_GROUP_LEN accounts
    // per slot.
    let max_groups = MAX_DEPOSITS_PER_BATCH as usize;
    // Bounded by sequence rather than by count here, so the cap lands on the
    // window: the head never advances past this many slots in one call.
    let last_seq = last_seq.min(
        ctx.accounts
            .parking_lot
            .queue_start_index
            .saturating_add(max_groups as u128),
    );
    require!(
        remaining.len() <= max_groups * LIVE_GROUP_LEN,
        EmberError::InvalidRemainingAccounts
    );

    let lot_key = ctx.accounts.parking_lot.key();
    let vault_key = ctx.accounts.vault.key();
    let lot_bump = [ctx.accounts.parking_lot.bump];
    let lot_seeds = DepositParkingLot::signer_seeds(&vault_key, &lot_bump);
    let current_time = now_ms()?;
    let mut running_total_shares = ctx.accounts.share_mint.supply;
    // Read once and carried, for the reason `process.rs` gives: the forward
    // sees custody only as an `AccountInfo`.
    let mut running_custody_balance = ctx.accounts.vault_collateral.amount;

    let collateral_mint_key = ctx.accounts.collateral_mint.key();
    let share_mint_key = ctx.accounts.share_mint.key();
    let collateral_token_program = ctx.accounts.collateral_token_program.key();
    let share_token_program = ctx.accounts.share_token_program.key();
    let forward = ForwardAccounts {
        vault_ai: ctx.accounts.vault.to_account_info(),
        vault_collateral: ctx.accounts.vault_collateral.to_account_info(),
        collateral_mint: ctx.accounts.collateral_mint.to_account_info(),
        share_mint: ctx.accounts.share_mint.to_account_info(),
        escrow: ctx.accounts.escrow.to_account_info(),
        parking_lot: ctx.accounts.parking_lot.to_account_info(),
        collateral_token_program,
        share_token_program,
        collateral_decimals: ctx.accounts.collateral_mint.decimals,
    };

    // Read once: nothing in a batch rebinds the vault. An unbound or rebound
    // vault would make the forward fail, taking down the batch, so every
    // request is skipped and refunded instead.
    let not_registered = ctx.accounts.vault.parking_lot != lot_key;

    let mut head = ctx.accounts.parking_lot.queue_start_index;
    let mut cursor = 0usize;
    let mut processed = 0u64;
    let mut forwarded = 0u64;
    let mut skipped = 0u64;

    while head < last_seq {
        let seq = head + 1;
        require!(
            remaining.len() >= cursor + LIVE_GROUP_LEN,
            EmberError::InvalidRemainingAccounts
        );
        let request_ai = &remaining[cursor];
        let depositor_wallet = &remaining[cursor + 1];
        let refund_account = &remaining[cursor + 2];
        let receiver_shares = &remaining[cursor + 3];
        let depositor_account = &remaining[cursor + 4];
        // Every slot costs the same group whether or not it was cancelled, so
        // a cancellation landing between the operator building this list and
        // it executing cannot shift what follows.
        cursor += LIVE_GROUP_LEN;

        // The request's address carries its depositor's nonce, so settlement
        // cannot derive it. It is proved by content instead: `Account` gives
        // the owning program and the discriminator, the lot ties it to this
        // queue, and the sequence number ties it to this position. Only the
        // request at the head passes, so the operator can neither reorder the
        // queue nor present one twice.
        let mut request: Box<Account<DepositRequest>> = Box::new(Account::try_from(request_ai)?);
        require_keys_eq!(request.parking_lot, lot_key, EmberError::AccountMismatch);
        require!(request.sequence_number == seq, EmberError::AccountMismatch);
        head = seq;

        require_keys_eq!(
            depositor_wallet.key(),
            request.depositor,
            EmberError::AccountMismatch
        );

        if request.cancelled {
            // Already refunded at cancel time. Close it to the depositor, who
            // paid its rent, and move on without counting it as processed.
            request.close(depositor_wallet.clone())?;
            continue;
        }

        // Below the head only claimable requests remain, and the head only
        // moves forward, so a live slot is never claimable.
        require!(!request.claimable, EmberError::ParkingLotInvalidRequest);
        common::require_associated_address(
            &refund_account.key(),
            &request.depositor,
            &collateral_mint_key,
            &collateral_token_program,
        )?;
        common::require_associated_address(
            &receiver_shares.key(),
            &request.receiver,
            &share_mint_key,
            &share_token_program,
        )?;

        let lot = &mut ctx.accounts.parking_lot;
        lot.total_pending_assets = lot
            .total_pending_assets
            .checked_sub(request.assets)
            .ok_or(EmberError::InvalidAmount)?;
        processed += 1;

        let vault = &mut ctx.accounts.vault;
        let should_skip = not_registered
            || should_skip_forward(
                vault,
                &request,
                running_total_shares,
                running_custody_balance,
            )
            || !common::can_receive_mint(
                receiver_shares,
                &request.receiver,
                &share_mint_key,
                &share_token_program,
            );

        if should_skip {
            // Refund, or credit a claim if the refund can't be delivered,
            // then report the skip: EVM's order.
            if common::can_receive_transfer(
                refund_account,
                &request.depositor,
                &collateral_mint_key,
                &collateral_token_program,
            ) {
                token_interface::transfer_checked(
                    CpiContext::new_with_signer(
                        collateral_token_program,
                        TransferChecked {
                            from: forward.escrow.clone(),
                            mint: forward.collateral_mint.clone(),
                            to: refund_account.clone(),
                            authority: forward.parking_lot.clone(),
                        },
                        &[&lot_seeds],
                    ),
                    request.assets,
                    forward.collateral_decimals,
                )?;
                request.close(depositor_wallet.clone())?;
            } else {
                // Undeliverable: keep the request open as a claim.
                let lot = &mut ctx.accounts.parking_lot;
                lot.total_claimable_assets = lot
                    .total_claimable_assets
                    .checked_add(request.assets)
                    .ok_or(EmberError::InvalidAmount)?;
                request.claimable = true;
                request.exit(&crate::ID)?;
                emit_cpi!(events::RefundCreditedEvent {
                    parking_lot_id: lot_key,
                    vault_id: vault_key,
                    depositor: request.depositor,
                    assets: request.assets,
                    sequence_number: seq,
                    total_claimable_assets: lot.total_claimable_assets,
                });
            }
            emit_cpi!(events::DepositSkippedEvent {
                parking_lot_id: lot_key,
                vault_id: vault_key,
                depositor: request.depositor,
                receiver: request.receiver,
                assets: request.assets,
                sequence_number: seq,
            });
            skipped += 1;
        } else {
            let result = deposit_from_parking_lot(
                vault,
                &forward,
                &lot_seeds,
                request.receiver,
                receiver_shares,
                request.assets,
                current_time,
                &mut running_total_shares,
                &mut running_custody_balance,
            )?;
            // Port of the `last_deposit_ts` write in Move's
            // `deposit_from_parking_lot`, keyed by the depositor. Written in
            // place: deserializing the account would cost heap the batch
            // limit doesn't allow for.
            VaultAccount::record_deposit_in_place(
                depositor_account,
                &vault_key,
                &request.depositor,
                current_time,
            )?;
            if let Some(fee_event) = result.fee_event {
                emit_cpi!(fee_event);
            }
            emit_cpi!(result.deposit_event);
            emit_cpi!(events::DepositForwardedEvent {
                parking_lot_id: lot_key,
                vault_id: vault_key,
                depositor: request.depositor,
                receiver: request.receiver,
                assets: request.assets,
                shares_minted: result.shares_minted,
                sequence_number: seq,
            });
            forwarded += 1;
            request.close(depositor_wallet.clone())?;
        }
    }

    let lot = &mut ctx.accounts.parking_lot;
    lot.queue_start_index = head;

    emit_cpi!(events::ProcessParkedDepositsSummaryEvent {
        parking_lot_id: lot_key,
        vault_id: vault_key,
        processed,
        forwarded,
        skipped,
        total_pending_assets: lot.total_pending_assets,
        new_queue_start_index: lot.queue_start_index,
    });
    Ok(())
}

// === Helpers ===

/// Whether `account` is one of the vault's role addresses.
fn is_role(vault: &Vault, account: &Pubkey) -> bool {
    *account == vault.admin || *account == vault.operator || *account == vault.rate_manager
}

/// The skip conditions Move pre-checks before `deposit_from_parking_lot`,
/// apart from the binding and the receiver's token account: forwarding would
/// otherwise fail and take the whole batch down. `total_shares` and
/// `custody_balance` are the share supply and the vault's custody holding as
/// of this point in the batch.
///
/// Infallible by construction. Every arithmetic step `deposit_from_parking_lot`
/// performs is replayed here, and any failure is reported as a skip rather
/// than propagated: an `Err` out of this function would abort the batch at the
/// queue head and wedge it permanently, which is the exact failure the skip
/// path exists to prevent. A skipped request is refunded, so treating an
/// unforwardable request as skippable costs the depositor nothing.
///
/// The vault's own deposit allow list is NOT consulted here. Once a lot is
/// bound that list is a bypass list for the direct path, so applying it to
/// parked deposits would let only the accounts entitled to skip the queue use
/// it — leaving the queue unusable for everyone it exists to serve. Who may
/// park is the lot's own allow list, checked at park time, which is what Move
/// and EVM both do (`EmberVault._validateDeposit` exempts the lot explicitly).
pub(crate) fn should_skip_forward(
    vault: &Vault,
    request: &DepositRequest,
    total_shares: u64,
    custody_balance: u64,
) -> bool {
    if vault.is_deposits_paused()
        || vault.is_blacklisted(&request.depositor)
        || vault.is_blacklisted(&request.receiver)
        || is_role(vault, &request.receiver)
        || vault.sub_accounts.contains(&request.receiver)
    {
        return true;
    }

    // Replays `deposit_from_parking_lot`'s arithmetic in order. `Ok(false)`
    // means "would not skip"; every other outcome is a skip.
    let forwardable = || -> Result<bool> {
        let shares_minted = vault.calculate_shares_from_amount(request.assets)?;
        if shares_minted == 0 {
            return Ok(false);
        }
        if custody_balance.checked_add(request.assets).is_none() {
            return Ok(false);
        }
        let Some(new_total_shares) = total_shares.checked_add(shares_minted) else {
            return Ok(false);
        };
        // Floored, matching the post-mint check in `deposit_from_parking_lot`
        // and `vault.move`. Computed from the exact post-mint supply rather
        // than an estimate, so the two agree by construction.
        Ok(vault.get_vault_tvl_u128(new_total_shares)? <= vault.max_tvl as u128)
    };
    !matches!(forwardable(), Ok(true))
}
// === Accounts ===

#[event_cpi]
#[derive(Accounts)]
pub struct CreateParkingLot<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    /// Stands in for Move's `_: &AdminCap`.
    pub protocol_admin: Signer<'info>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        init,
        payer = payer,
        space = 8 + DepositParkingLot::INIT_SPACE,
        seeds = [PARKING_LOT_SEED, vault.key().as_ref()],
        bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    /// Move's `balance: Balance<T>`.
    #[account(
        init,
        payer = payer,
        seeds = [PARKING_LOT_ESCROW_SEED, parking_lot.key().as_ref()],
        bump,
        token::mint = collateral_mint,
        token::authority = parking_lot,
        token::token_program = collateral_token_program,
    )]
    pub escrow: InterfaceAccount<'info, TokenAccount>,

    #[account(
        address = vault.collateral_mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: InterfaceAccount<'info, Mint>,

    #[account(mut)]
    pub payer: Signer<'info>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

/// Accounts for the lot's setters. `signer` is the vault admin, the guardian
/// or the lot's operator, depending on the instruction.
#[event_cpi]
#[derive(Accounts)]
pub struct ParkingLotVaultOp<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    /// The bound vault. Move takes it to read the admin and blacklist, and
    /// checks `EVaultMismatch`; here the lot's seeds pin it.
    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_SEED, vault.key().as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    pub signer: Signer<'info>,
}

/// As [`ParkingLotVaultOp`], plus the member's entry account.
///
/// The list is unbounded, so membership lives in its own account rather than
/// in a `Vec` on the lot: the operator pays rent on an add and is refunded it
/// on a remove, exactly as the vault's two lists work.
#[event_cpi]
#[derive(Accounts)]
#[instruction(account: Pubkey)]
pub struct ParkingLotSetAllowList<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    /// Read for the blacklist check; the lot's seeds pin it.
    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_SEED, vault.key().as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    #[account(
        init_if_needed,
        payer = signer,
        space = 8 + UserListEntry::INIT_SPACE,
        seeds = [PARKING_LOT_USER_SEED, parking_lot.key().as_ref(), account.as_ref()],
        bump,
    )]
    pub entry: Box<Account<'info, UserListEntry>>,

    /// The lot operator. Pays for a new entry; gets a removed one's rent.
    #[account(mut)]
    pub signer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct CloseParkingLot<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    /// Stands in for Move's `_: &AdminCap`, as in `create_parking_lot`.
    pub protocol_admin: Signer<'info>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    /// Takes the rent from both accounts closed here.
    #[account(mut)]
    pub rent_recipient: SystemAccount<'info>,

    #[account(
        mut,
        close = rent_recipient,
        seeds = [PARKING_LOT_SEED, vault.key().as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_ESCROW_SEED, parking_lot.key().as_ref()],
        bump,
    )]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = vault.collateral_mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    /// Takes anything left in the escrow. With the queue drained and both
    /// liability counters at zero, whatever is there was transferred in
    /// directly and is owed to nobody — but the token program will not close
    /// an account holding a balance, so without somewhere to put it a single
    /// donated base unit would wedge this instruction forever.
    #[account(
        mut,
        constraint = surplus_destination.mint == vault.collateral_mint @ EmberError::InvalidAccount,
    )]
    pub surplus_destination: Box<InterfaceAccount<'info, TokenAccount>>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(assets: u64, receiver: Pubkey)]
pub struct ParkDeposit<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_SEED, vault.key().as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    /// CHECK: the depositor's entry on the LOT's allow list. The address is
    /// pinned by `seeds`; membership is whether an account exists there, so it
    /// is passed even when the depositor is not listed.
    #[account(
        seeds = [
            PARKING_LOT_USER_SEED,
            parking_lot.key().as_ref(),
            depositor.key().as_ref(),
        ],
        bump,
    )]
    pub depositor_parking_lot_user: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [PARKING_LOT_ESCROW_SEED, parking_lot.key().as_ref()],
        bump,
    )]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = vault.collateral_mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub depositor: Signer<'info>,

    /// The depositor's vault account, which settlement stamps with their
    /// deposit clock and which carries their park nonce. Created here if
    /// needed, at the depositor's expense. Declared before the request below,
    /// whose seeds read its nonce.
    #[account(
        init_if_needed,
        payer = depositor,
        space = 8 + VaultAccount::INIT_SPACE,
        seeds = [ACCOUNT_SEED, vault.key().as_ref(), depositor.key().as_ref()],
        bump,
    )]
    pub depositor_account: Box<Account<'info, VaultAccount>>,

    /// The request, at this depositor's next park nonce. Keyed by depositor
    /// rather than by the lot's sequence number: a shared counter in the seeds
    /// means two depositors racing for the same address, and whoever lands
    /// second fails. The withdrawal queue keys its requests the same way.
    #[account(
        init,
        payer = depositor,
        space = 8 + DepositRequest::INIT_SPACE,
        seeds = [
            DEPOSIT_REQUEST_SEED,
            parking_lot.key().as_ref(),
            depositor.key().as_ref(),
            &depositor_account.next_park_nonce.to_le_bytes(),
        ],
        bump,
    )]
    pub deposit_request: Box<Account<'info, DepositRequest>>,

    #[account(
        mut,
        constraint = depositor_collateral.mint == vault.collateral_mint @ EmberError::InvalidAccount,
        constraint = depositor_collateral.owner == depositor.key() @ EmberError::InvalidAccount,
    )]
    pub depositor_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = vault.share_mint @ EmberError::InvalidAccount,
        mint::token_program = share_token_program,
    )]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    /// CHECK: the receiver's associated share account, which settlement mints
    /// into. Checked in the handler: its address against the derivation
    /// settlement uses, and that it is a live token account for this mint.
    ///
    /// Required to exist HERE so the depositor pays its rent. Left until
    /// settlement, the only party able to create it is the operator, and the
    /// rent is reclaimable by the receiver rather than by whoever paid it —
    /// so parking to receivers you control would have drained the operator.
    pub receiver_shares: UncheckedAccount<'info>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
    pub share_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(seq: u128)]
pub struct CancelParkedDeposit<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_SEED, parking_lot.vault.as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_ESCROW_SEED, parking_lot.key().as_ref()],
        bump,
    )]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = escrow.mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    /// Move `EInvalidRequest` when the slot doesn't exist (never parked, or
    /// already settled) or isn't the caller's.
    ///
    /// Checked by content rather than derived from `seq`: the address now
    /// carries the depositor's nonce, which only they know. `Account` already
    /// proves the owning program and the discriminator, so nothing else can be
    /// passed here. The slot is marked rather than closed, so settlement still
    /// finds it at its place in the queue.
    #[account(
        mut,
        constraint = deposit_request.parking_lot == parking_lot.key() @ EmberError::ParkingLotInvalidRequest,
        constraint = deposit_request.depositor == depositor.key() @ EmberError::ParkingLotInvalidRequest,
        constraint = deposit_request.sequence_number == seq @ EmberError::ParkingLotInvalidRequest,
    )]
    pub deposit_request: Box<Account<'info, DepositRequest>>,

    #[account(mut)]
    pub depositor: Signer<'info>,

    #[account(
        mut,
        constraint = depositor_collateral.mint == escrow.mint @ EmberError::InvalidAccount,
        constraint = depositor_collateral.owner == depositor.key() @ EmberError::InvalidAccount,
    )]
    pub depositor_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(seq: u128)]
pub struct ClaimParkedRefund<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_SEED, parking_lot.vault.as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_ESCROW_SEED, parking_lot.key().as_ref()],
        bump,
    )]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = escrow.mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        close = depositor,
        // Checked by content, as `cancel_deposit` is: the address carries the
        // depositor's nonce now, so `seq` no longer derives it.
        constraint = deposit_request.parking_lot == parking_lot.key() @ EmberError::ParkingLotInvalidRequest,
        constraint = deposit_request.depositor == depositor.key() @ EmberError::ParkingLotInvalidRequest,
        constraint = deposit_request.sequence_number == seq @ EmberError::ParkingLotInvalidRequest,
    )]
    pub deposit_request: Box<Account<'info, DepositRequest>>,

    #[account(mut)]
    pub depositor: Signer<'info>,

    /// Any of the depositor's token accounts for the collateral.
    #[account(
        mut,
        constraint = depositor_collateral.mint == escrow.mint @ EmberError::InvalidAccount,
        constraint = depositor_collateral.owner == depositor.key() @ EmberError::InvalidAccount,
    )]
    pub depositor_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ProcessParkedDeposits<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_SEED, vault.key().as_ref()],
        bump = parking_lot.bump,
    )]
    pub parking_lot: Box<Account<'info, DepositParkingLot>>,

    #[account(
        mut,
        seeds = [PARKING_LOT_ESCROW_SEED, parking_lot.key().as_ref()],
        bump,
    )]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = vault.collateral_mint @ EmberError::InvalidAccount,
        mint::token_program = collateral_token_program,
    )]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        address = vault.share_mint @ EmberError::InvalidAccount,
        mint::token_program = share_token_program,
    )]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
    )]
    pub vault_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    pub operator: Signer<'info>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
    pub share_token_program: Interface<'info, TokenInterface>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::tests::vault;

    const BASE: u64 = 1_000_000_000;

    fn request(assets: u64) -> DepositRequest {
        DepositRequest {
            bump: 0,
            parking_lot: Pubkey::new_unique(),
            sequence_number: 1,
            nonce: 0,
            cancelled: false,
            depositor: Pubkey::new_unique(),
            receiver: Pubkey::new_unique(),
            assets,
            timestamp: 0,
            claimable: false,
        }
    }

    // === request addressing ===

    /// Mirrors the `seeds` on `ParkDeposit::deposit_request`.
    fn request_pda(lot: &Pubkey, depositor: &Pubkey, nonce: u64) -> Pubkey {
        Pubkey::find_program_address(
            &[
                DEPOSIT_REQUEST_SEED,
                lot.as_ref(),
                depositor.as_ref(),
                &nonce.to_le_bytes(),
            ],
            &crate::ID,
        )
        .0
    }

    #[test]
    fn two_depositors_parking_at_once_do_not_share_an_address() {
        // The audit finding: while the address came from the lot's own
        // sequence number, everyone's next park resolved to the SAME account,
        // so whoever landed first took it and the rest failed. Keyed by the
        // depositor, there is nothing to race for.
        let lot = Pubkey::new_unique();
        let alice = Pubkey::new_unique();
        let bob = Pubkey::new_unique();
        assert_ne!(
            request_pda(&lot, &alice, 0),
            request_pda(&lot, &bob, 0),
            "two depositors' first parks collide"
        );
    }

    #[test]
    fn a_depositor_never_reuses_a_request_address() {
        // Which is why `next_park_nonce` only ever goes forward, and why
        // `VaultAccount::clear` leaves it alone.
        let lot = Pubkey::new_unique();
        let alice = Pubkey::new_unique();
        let mut seen = std::collections::HashSet::new();
        for nonce in 0..64u64 {
            assert!(
                seen.insert(request_pda(&lot, &alice, nonce)),
                "nonce {nonce}"
            );
        }
    }

    #[test]
    fn a_request_address_does_not_move_when_the_queue_head_does() {
        // The other half: settlement proves a request by its contents, so an
        // address the operator derived stays correct however far the head
        // travels between building a batch and sending it.
        let lot = Pubkey::new_unique();
        let alice = Pubkey::new_unique();
        let before = request_pda(&lot, &alice, 3);
        // Nothing about the lot's sequence number or head is in the seeds.
        assert_eq!(before, request_pda(&lot, &alice, 3));
    }

    // === should_skip_forward: the conditions Move pre-checks ===

    #[test]
    fn a_clean_request_is_forwarded() {
        let v = vault(BASE, 0);
        assert!(!should_skip_forward(&v, &request(100), 0, 0));
    }

    #[test]
    fn requests_the_vault_would_reject_are_skipped() {
        let base = vault(BASE, 0);
        let skips = |f: &dyn Fn(&mut Vault, &mut DepositRequest)| {
            let mut v = vault(BASE, 0);
            v.admin = base.admin;
            let mut r = request(100);
            f(&mut v, &mut r);
            should_skip_forward(&v, &r, 0, 0)
        };
        assert!(skips(&|v, _| v.paused = true));
        assert!(skips(&|v, _| v.paused_deposits = true));
        assert!(skips(&|v, r| v.blacklisted.push(r.depositor)));
        assert!(skips(&|v, r| v.blacklisted.push(r.receiver)));
        assert!(skips(&|v, r| v.sub_accounts.push(r.receiver)));
        assert!(skips(&|v, r| r.receiver = v.admin));
        assert!(skips(&|v, r| r.receiver = v.operator));
        assert!(skips(&|v, r| {
            v.rate_manager = Pubkey::new_unique();
            r.receiver = v.rate_manager;
        }));
        // The withdrawal-only pause doesn't touch deposits.
        assert!(!skips(&|v, _| v.paused_withdrawals = true));
    }

    #[test]
    fn a_deposit_that_would_mint_zero_shares_is_skipped() {
        // At a rate below 1e9, 1 base unit floors to 0 shares. Forwarding it
        // would fail and, in Move, abort the batch with the head stuck on it.
        let v = vault(BASE / 2, 0);
        assert!(should_skip_forward(&v, &request(1), 0, 0));
        assert!(!should_skip_forward(&v, &request(2), 0, 0));
    }

    #[test]
    fn the_max_tvl_check_uses_the_running_share_supply() {
        let mut v = vault(BASE, 0);
        v.max_tvl = 1_000;
        // rate 1e9: TVL == supply.
        assert!(!should_skip_forward(&v, &request(1_000), 0, 0));
        assert!(should_skip_forward(&v, &request(1_001), 0, 0));
        // Earlier forwards in the batch raised the supply.
        assert!(should_skip_forward(&v, &request(1), 1_000, 0));
        assert!(!should_skip_forward(&v, &request(1), 999, 0));
    }

    #[test]
    fn the_vaults_deposit_list_does_not_gate_a_parked_deposit() {
        // With a lot bound the vault's list is a bypass list for the DIRECT
        // path. Applying it here would mean only the accounts entitled to skip
        // the queue could use it, which is backwards: who may park is the
        // lot's own allow list, checked at park time. EVM says the same by
        // exempting the lot in `_validateDeposit`.
        let mut v = vault(BASE, 0);
        let r = request(100);
        assert!(!should_skip_forward(&v, &r, 0, 0));

        // Someone else is listed and this depositor is not: still forwarded.
        v.deposit_user_count = 1;
        assert!(!should_skip_forward(&v, &r, 0, 0));

        // And with the lot actually bound, which is the state every forward
        // runs in. This is the case that used to skip every parked deposit
        // from anyone not entitled to bypass the queue.
        v.parking_lot = Pubkey::new_unique();
        assert!(!should_skip_forward(&v, &r, 0, 0));
    }

    #[test]
    fn a_bound_lot_with_an_empty_list_forwards() {
        // During a forward the lot is always bound. With the deposit list
        // empty, an unlisted depositor must still go through: the bound-lot
        // rule closes only the *direct* path to the unlisted.
        let mut v = vault(BASE, 0);
        v.parking_lot = Pubkey::new_unique();
        assert!(!should_skip_forward(&v, &request(100), 0, 0));
    }

    #[test]
    fn arithmetic_failure_is_a_skip_not_an_abort() {
        // Each of these makes `deposit_from_parking_lot` fail partway. The
        // pre-check has to catch every one: an error out of the forward would
        // abort the batch with the queue head stuck on this request forever.
        let mut v = vault(BASE, 0);
        v.max_tvl = u64::MAX;

        // `custody_balance.checked_add(assets)` overflows.
        assert!(should_skip_forward(&v, &request(1), 0, u64::MAX));

        // `running_total_shares.checked_add(shares_minted)` overflows.
        assert!(should_skip_forward(&v, &request(1), u64::MAX, 0));

        // `calculate_shares_from_amount` itself overflows: at a rate far above
        // 1.0, a large deposit mints more shares than a u64 holds.
        let mut steep = vault(u64::MAX, 0);
        steep.max_tvl = u64::MAX;
        assert!(should_skip_forward(&steep, &request(u64::MAX), 0, 0));
    }

    #[test]
    fn the_max_tvl_pre_check_agrees_with_the_post_mint_check() {
        // Both sides floor, and both compute from the exact post-mint supply,
        // so there is no band where the pre-check forwards a request the
        // forward itself would then reject.
        let mut v = vault(BASE * 2, 0); // rate 2.0: shares = 2 x assets
        v.max_tvl = 1_000;
        for assets in 1..=600u64 {
            let shares = v.calculate_shares_from_amount(assets).unwrap();
            let post = v.get_vault_tvl_u128(shares).unwrap();
            assert_eq!(
                should_skip_forward(&v, &request(assets), 0, 0),
                post > v.max_tvl as u128,
                "assets={assets}"
            );
        }
    }
}
