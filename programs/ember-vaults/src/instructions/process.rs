/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Withdrawal settlement: ports `vault::process_withdrawal_requests`,
//! `vault::process_withdrawal_requests_up_to_timestamp` and the shared
//! `vault::process_request` / `update_account_state` internals.
//!
//! # Passing the per-request accounts
//!
//! Move reaches every account it needs through the vault object: the request
//! sits in the queue's `Table`, the owner's `Account` is a `Table` lookup and
//! payouts are `public_transfer`s to a bare address. Solana requires each
//! touched account to be declared up front, so the batch's variable-length
//! tail arrives in `remaining_accounts` as one group of **five** per request
//! (**seven** while the withdrawal allow list is non-empty), in FIFO order:
//!
//! | # | Account | Used when |
//! |---|---------|-----------|
//! | 0 | the request's [`WithdrawalRequestAccount`] | always; closed here |
//! | 1 | [`VaultAccount`] PDA for `request.owner` | always |
//! | 2 | `request.owner`'s receipt-token account | the request is skipped |
//! | 3 | `request.receiver`'s collateral account | the request is paid out |
//! | 4 | `request.owner`'s wallet | always; receives the request account's rent |
//! | 5 | `request.owner`'s withdrawal-list entry | only while the list is non-empty |
//! | 6 | `request.receiver`'s withdrawal-list entry | only while the list is non-empty |
//!
//! The list entries (`["withdrawal_user", vault, account]`) are passed by
//! address whether or not the account is listed; membership is whether the
//! entry exists. They let settlement re-check the list, as Move does, without
//! the list living in the vault. While the list is empty everyone passes, so
//! the group stays at five and vaults without a list pay nothing for it.
//!
//! All five are required for every request even though each call uses only
//! one of 2 and 3: which branch a request takes depends on blacklist,
//! allow-list and cancellation state *at settlement time*, which the caller cannot know when
//! it builds the transaction. All five must be writable, since each is written
//! on some path.
//!
//! Request accounts are found off-chain, not derived: their addresses are
//! keyed by owner, so list the vault's `WithdrawalRequestAccount`s (for
//! example `getProgramAccounts` filtered on the discriminator and `vault`) and
//! sort by `queue_index`. Each one is checked against the queue head, so a
//! request cannot be settled out of turn. Accounts that repeat across groups
//! (the same owner's `VaultAccount`, token accounts and wallet) may simply be
//! passed again.
//!
//! A batch never exceeds [`MAX_REQUESTS_PER_BATCH`], which the program's heap
//! sets, not account space: see that constant. Pass at most that many groups;
//! more are rejected with `InvalidRemainingAccounts`, because every passed
//! account costs heap. A legacy transaction fits 4 requests from different
//! owners; a full batch needs an address lookup table. Call repeatedly for a
//! longer queue — it is FIFO and resumes where it left off.
//!
//! # Events
//!
//! Every event in this module goes out through `emit_cpi!`, as everywhere in
//! the program, so a long batch cannot lose events to log truncation. The
//! per-request event is built inside `settle` but emitted by the caller,
//! since `emit_cpi!` needs `ctx`.
//!
//! # Share supply accounting
//!
//! Move reads `coin::total_supply` fresh after each burn. Reloading the mint
//! account per request would cost a syscall each time, so the supply is read
//! once and decremented locally as shares burn. The figure reported in each
//! `RequestProcessedEvent` is identical either way, because the vault PDA is
//! the mint's only authority and nothing else can move the supply mid-batch.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Burn, Mint, MintTo, TokenAccount, TokenInterface, TransferChecked,
};

use crate::common;
use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{
    now_ms, ProtocolConfig, UserListEntry, Vault, VaultAccount, WithdrawalQueue, WithdrawalRequest,
    WithdrawalRequestAccount,
};

/// Accounts per request in `remaining_accounts`. See the module docs.
const GROUP_LEN: usize = 5;

/// Extra accounts per request while the withdrawal allow list is non-empty:
/// the owner's and the receiver's list entries. See the module docs.
const LIST_ENTRIES_LEN: usize = 2;

/// Accounts every request in the batch shares, captured once so the per-request
/// loop does not re-borrow `ctx`.
struct SharedAccounts<'info> {
    vault_ai: AccountInfo<'info>,
    vault_collateral: AccountInfo<'info>,
    vault_pending_shares: AccountInfo<'info>,
    share_mint: AccountInfo<'info>,
    collateral_mint: AccountInfo<'info>,
    collateral_token_program: Pubkey,
    share_token_program: Pubkey,
    collateral_decimals: u8,
    share_decimals: u8,
}

/// What one settled request contributed to the batch summary. Mirrors the
/// 4-tuple `vault::process_request` returns.
struct Settled {
    skipped: bool,
    cancelled: bool,
    withdraw_amount: u64,
    shares_burnt: u64,
    /// Returned rather than emitted, because `emit_cpi!` needs `ctx`. The
    /// caller emits it straight away, so events keep Move's order.
    event: events::RequestProcessedEvent,
    /// Emitted right after [`Self::event`] when a fee was charged, as in Move.
    fee_event: Option<events::WithdrawalFeeChargedEvent>,
}

/// Port of `vault::process_withdrawal_requests`.
///
/// Forwards up to `num_requests` queued redemptions, FIFO. Over-asking settles
/// the whole queue rather than failing, and a batch never exceeds
/// [`MAX_REQUESTS_PER_BATCH`]: asking for more settles that many, and the
/// operator calls again for the rest.
pub fn process_withdrawal_requests<'info>(
    ctx: Context<'info, ProcessWithdrawalRequests<'info>>,
    num_requests: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    ctx.accounts.vault.verify_withdrawals_not_paused()?;
    require_keys_eq!(
        ctx.accounts.operator.key(),
        ctx.accounts.vault.operator,
        EmberError::InvalidPermission
    );
    require!(num_requests > 0, EmberError::ZeroAmount);

    let queue_len = ctx.accounts.withdrawal_queue.len();
    let to_process = num_requests.min(queue_len).min(MAX_REQUESTS_PER_BATCH);

    run_batch(ctx, to_process, None)
}

/// Port of `vault::process_withdrawal_requests_up_to_timestamp`.
///
/// Settles from the head until the next request is newer than `timestamp`.
/// Unlike its count-bounded sibling this takes no `num_requests`: it settles
/// as many of the supplied account groups as qualify and stops when the
/// groups run out, the queue empties, or the next request is too new. It is
/// capped at [`MAX_REQUESTS_PER_BATCH`] like its sibling, and both reject more
/// than that many account groups.
pub fn process_withdrawal_requests_up_to_timestamp<'info>(
    ctx: Context<'info, ProcessWithdrawalRequests<'info>>,
    timestamp: u64,
) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    ctx.accounts.vault.verify_withdrawals_not_paused()?;
    require_keys_eq!(
        ctx.accounts.operator.key(),
        ctx.accounts.vault.operator,
        EmberError::InvalidPermission
    );

    let queue_len = ctx.accounts.withdrawal_queue.len();
    run_batch(ctx, queue_len.min(MAX_REQUESTS_PER_BATCH), Some(timestamp))
}

/// Shared drain for both entry points.
///
/// `up_to_timestamp` of `None` is the count-bounded variant; `Some(ts)` stops
/// as soon as the head request is newer than `ts`.
fn run_batch<'info>(
    ctx: Context<'info, ProcessWithdrawalRequests<'info>>,
    max_requests: u64,
    up_to_timestamp: Option<u64>,
) -> Result<()> {
    let vault_key = ctx.accounts.vault.key();
    let current_time = now_ms()?;
    let mut running_total_shares = ctx.accounts.share_mint.supply;
    // Read ONCE. `shared.vault_collateral` is a bare `AccountInfo`, so every
    // re-read would unpack a token account inside the tightest compute path
    // in the program; the payouts are the only thing in the batch that moves
    // it, so carrying the figure is exact.
    let mut running_custody_balance = ctx.accounts.vault_collateral.amount;

    let shared = SharedAccounts {
        vault_ai: ctx.accounts.vault.to_account_info(),
        vault_collateral: ctx.accounts.vault_collateral.to_account_info(),
        vault_pending_shares: ctx.accounts.vault_pending_shares.to_account_info(),
        share_mint: ctx.accounts.share_mint.to_account_info(),
        collateral_mint: ctx.accounts.collateral_mint.to_account_info(),
        collateral_token_program: ctx.accounts.collateral_token_program.key(),
        share_token_program: ctx.accounts.share_token_program.key(),
        collateral_decimals: ctx.accounts.collateral_mint.decimals,
        share_decimals: ctx.accounts.share_mint.decimals,
    };

    let remaining = ctx.remaining_accounts;
    // Nothing in a batch changes the list, so its size, and with it the group
    // length, is fixed for the whole call.
    let list_active = ctx.accounts.vault.withdrawal_user_count > 0;
    let group_len = if list_active {
        GROUP_LEN + LIST_ENTRIES_LEN
    } else {
        GROUP_LEN
    };
    // Each passed account costs heap whether or not it is used, so more groups
    // than a batch can settle would only risk running out of memory.
    //
    // MAX_REQUESTS_PER_BATCH was measured at GROUP_LEN accounts per request.
    // With the list active a request brings LIST_ENTRIES_LEN more, so the same
    // heap holds fewer of them: the budget is capped in ACCOUNTS, not in
    // requests, which keeps the measured worst case intact instead of raising
    // it from 40 AccountInfos to 56 on a measurement that was never redone.
    // Re-measure at the larger group and this falls away.
    let max_groups = ((MAX_REQUESTS_PER_BATCH as usize) * GROUP_LEN) / group_len;
    let max_requests = max_requests.min(max_groups as u64);
    require!(
        remaining.len() <= max_groups * group_len,
        EmberError::InvalidRemainingAccounts
    );
    let vault = &mut ctx.accounts.vault;
    let queue = &mut ctx.accounts.withdrawal_queue;

    if let Some(event) =
        vault.charge_accrued_platform_fees(vault_key, running_total_shares, current_time)?
    {
        emit_cpi!(event);
    }

    // Bump ONCE before the loop: every per-request RequestProcessed event AND
    // the ProcessRequestsSummary share this sequence number, matching Move and
    // EVM `AtomicLiquidity.processWithdrawalRequests`.
    vault.sequence_number += 1;

    let mut total_shares_burnt = 0u64;
    let mut total_request_processed = 0u64;
    let mut total_amount_withdrawn = 0u64;
    let mut requests_skipped = 0u64;
    let mut requests_cancelled = 0u64;

    let mut i = 0u64;
    while i < max_requests {
        if queue.is_empty() {
            break;
        }

        let group = (i as usize) * group_len;
        if remaining.len() < group + group_len {
            // The timestamp variant settles as far as its groups reach; the
            // count variant was asked for this many, so a short list is an
            // error.
            if up_to_timestamp.is_some() {
                break;
            }
            return err!(EmberError::InvalidRemainingAccounts);
        }

        // The request account must be this vault's, and the one at the head:
        // its address is keyed by owner, so the caller chooses which account
        // to pass and the queue index is what pins it to its turn.
        let request_account: Box<Account<WithdrawalRequestAccount>> =
            Box::new(Account::try_from(&remaining[group])?);
        require_keys_eq!(
            request_account.vault,
            vault_key,
            EmberError::AccountMismatch
        );
        require!(
            request_account.queue_index == queue.head(),
            EmberError::AccountMismatch
        );
        let request = request_account.request;

        if let Some(ts) = up_to_timestamp {
            // Checked before dequeuing so a too-new request stays at the head.
            if request.timestamp > ts {
                break;
            }
        }

        queue.dequeue()?;

        // With the list empty everyone passes, so there is nothing to read.
        let (owner_listed, receiver_listed) = if list_active {
            (
                UserListEntry::is_listed(
                    &remaining[group + GROUP_LEN],
                    WITHDRAWAL_USER_SEED,
                    &vault_key,
                    &request.owner,
                )?,
                UserListEntry::is_listed(
                    &remaining[group + GROUP_LEN + 1],
                    WITHDRAWAL_USER_SEED,
                    &vault_key,
                    &request.receiver,
                )?,
            )
        } else {
            (false, false)
        };

        let settled = settle(
            vault,
            &shared,
            vault_key,
            &request,
            &remaining[group + 1],
            &remaining[group + 2],
            &remaining[group + 3],
            owner_listed,
            receiver_listed,
            current_time,
            &mut running_total_shares,
            &mut running_custody_balance,
        )?;

        // The request has left the queue: close its account and return the
        // rent to the owner, who paid it in `redeem_shares`.
        let owner_wallet = &remaining[group + 4];
        require_keys_eq!(
            owner_wallet.key(),
            request.owner,
            EmberError::InvalidAccount
        );
        request_account.close(owner_wallet.clone())?;

        emit_cpi!(settled.event);
        if let Some(fee_event) = settled.fee_event {
            emit_cpi!(fee_event);
        }

        total_request_processed += 1;
        total_shares_burnt += settled.shares_burnt;
        total_amount_withdrawn += settled.withdraw_amount;
        if settled.skipped {
            requests_skipped += 1;
        }
        if settled.cancelled {
            requests_cancelled += 1;
        }

        i += 1;
    }

    emit_cpi!(events::ProcessRequestsSummaryEvent {
        vault_id: vault_key,
        total_request_processed,
        requests_skipped,
        requests_cancelled,
        total_shares_burnt,
        total_amount_withdrawn,
        total_shares: running_total_shares,
        total_shares_pending_to_burn: vault.pending_shares_to_burn,
        rate: vault.rate.value,
        sequence_number: vault.sequence_number,
    });

    Ok(())
}

/// Port of `vault::process_request`.
///
/// A request is skipped — shares returned to the owner, nothing paid out —
/// when any of: the owner or receiver is blacklisted; either is missing from a
/// non-empty withdrawal user list; the owner cancelled it; the receiver is the
/// vault itself; the payout floors to zero or exceeds `u64::MAX`; or the
/// receiver's collateral account cannot take the transfer in its current state
/// — closed, frozen, memo-required, or barring non-confidential credits. Keep
/// this list in step with the `skip` expression below.
///
/// Otherwise the shares burn and the collateral, less any withdrawal fee, moves
/// to the receiver.
///
/// Every skip is deliberate rather than an abort: the queue is FIFO, so a
/// revert at the head wedges every request behind it. A payout account at the
/// wrong *address* is the opposite — caller error, and it aborts. The address
/// is derived here rather than read off whatever was passed, so "nothing at
/// the right address" is the receiver's own doing and skips, while a mistyped
/// account still fails the call.
#[allow(clippy::too_many_arguments)]
fn settle<'info>(
    vault: &mut Account<'info, Vault>,
    shared: &SharedAccounts<'info>,
    vault_key: Pubkey,
    request: &WithdrawalRequest,
    account_ai: &'info AccountInfo<'info>,
    owner_shares_ai: &'info AccountInfo<'info>,
    receiver_collateral_ai: &'info AccountInfo<'info>,
    owner_listed: bool,
    receiver_listed: bool,
    current_time: u64,
    running_total_shares: &mut u64,
    running_custody_balance: &mut u64,
) -> Result<Settled> {
    // --- validate the caller-supplied group against the request ---

    let (expected_account, _) = Pubkey::find_program_address(
        &[ACCOUNT_SEED, vault_key.as_ref(), request.owner.as_ref()],
        &crate::ID,
    );
    require_keys_eq!(
        account_ai.key(),
        expected_account,
        EmberError::AccountMismatch
    );

    let mut account: Box<Account<VaultAccount>> = Box::new(Account::try_from(account_ai)?);

    // Deliverability splits in two, and the halves are NOT the same kind of
    // thing.
    //
    // The ADDRESS is CALLER CORRECTNESS: a wrong one means the operator built
    // the transaction wrong, and the parking lot says why that must not be a
    // skip - "a wrong entry address is a caller error, not a skip: it fails
    // the call rather than refunding a depositor who may well be listed".
    // Skipping on it would turn one mistyped account, or the two adjacent
    // token-program slots being swapped, into a silent mass cancellation:
    // every request skipped, every share returned, every request account
    // closed, and the transaction still succeeding.
    //
    // Derived rather than inferred from whatever was passed. Reading the
    // owner and mint OFF the account conflated two different failures,
    // because an account that does not exist is owned by the system program
    // and so tripped a guard meant for a mistyped one. The canonical
    // associated address can hold no other mint or owner, so deriving it
    // keeps the operator-error case an abort and leaves what lives there -
    // including nothing - to the state check below.
    common::require_associated_address(
        &receiver_collateral_ai.key(),
        &request.receiver,
        &vault.collateral_mint,
        &shared.collateral_token_program,
    )?;

    // Only the ACCOUNT'S STATE is a skip: closed, frozen, memo-required, or barring
    // non-confidential credits. Those are the receiver's own doing and must
    // not abort the batch, because the queue is FIFO and an abort leaves the
    // request at the head with nothing able to clear it.
    //
    // Parity: EVM `EmberVault` aborts on all of these, and names its
    // null-receiver check as a partial guard against "freezing the FIFO
    // withdrawal queue at the head". Move cannot reach them at all, since a
    // Sui transfer to any address succeeds. This follows the port's own
    // parking lot, whose EVM twin says the refund "must NOT be allowed to
    // revert - otherwise an undeliverable refund at the FIFO head would wedge
    // the entire queue".
    let deliverable = common::can_receive_transfer(
        receiver_collateral_ai,
        &request.receiver,
        &vault.collateral_mint,
        &shared.collateral_token_program,
    );

    // --- decide the branch ---

    // Computed in u128 and skipped when it will not fit, rather than narrowed
    // here. The narrowing form returns `Overflow` above `u64::MAX`, and this
    // runs BEFORE the skip decision below, so a single over-sized request at
    // the head would abort every batch — and not even the owner cancelling
    // would clear it, because the cancel is only read further down. A payout
    // of 0 is already a skip, which returns the shares to the owner, so
    // routing the overflow there needs no new branch.
    let payout = vault.calculate_amount_from_shares_floor_u128(request.shares)?;
    let mut withdraw_amount = u64::try_from(payout).unwrap_or(0);
    let mut shares_burnt = 0u64;
    let mut permanent_fee_charged = 0u64;
    let mut time_based_fee_charged = 0u64;

    let num_cancelled_requests = account.cancel_withdraw_request.len();
    let cancelled_at = account
        .cancel_withdraw_request
        .iter()
        .position(|s| *s == request.sequence_number);
    let cancelled = cancelled_at.is_some();
    let mut option_index = cancelled_at;

    let bump = [vault.bump];
    let share_mint_key = vault.share_mint;
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&seeds];

    // A receiver of the vault itself would make the payout a transfer from
    // the custody account to itself: nothing moves, but the shares are burnt
    // anyway. `redeem_shares` rejects it at enqueue; this is the
    // settlement-time guard for anything already queued. It *skips* rather
    // than aborting, because an abort on the queue head would block every
    // request behind it.
    //
    // The withdrawal allow list is re-read for the same reason as the
    // blacklist: either end may have been removed since the request was
    // queued, and skipping returns the shares, so nothing is stranded.
    let skip = vault.is_blacklisted(&request.owner)
        || vault.is_blacklisted(&request.receiver)
        || !vault.is_withdrawal_allowed(owner_listed)
        || !vault.is_withdrawal_allowed(receiver_listed)
        || request.receiver == vault_key
        || cancelled
        || withdraw_amount == 0
        || !deliverable;

    if skip {
        // Not cancelled but skipped anyway (blacklist, allow list or zero
        // payout): point the index one past the end of the cancel list, so the
        // removal in `update_account_state` below is a no-op. Move does the
        // same.
        if !cancelled {
            option_index = Some(num_cancelled_requests);
        }
        withdraw_amount = 0;

        // Validated HERE, not above the branch: only this leg touches the
        // owner's share account, and a request that pays out should never
        // depend on it. Hoisted, a closed share account - which a wallet
        // offers to do once the balance hits zero - aborted the payout path
        // too and wedged the queue for everyone behind it.
        //
        // Still an assertion rather than a skip: there is no third branch to
        // skip to, since the shares have nowhere else to go. The operator can
        // always supply a working account, because this is validated by owner
        // and mint rather than pinned to the ATA, and creating a token account
        // for an arbitrary owner needs no signature from them. A FRESH account
        // always works: `DefaultAccountState` is denied on every share mint,
        // so a newly created one cannot be born frozen.
        //
        // What the owner has done to the account they DO hold is not an
        // assertion, though, and must not be: see `return_shares` below.
        let owner_shares: Box<InterfaceAccount<TokenAccount>> =
            Box::new(InterfaceAccount::try_from(owner_shares_ai)?);
        require_keys_eq!(
            owner_shares.mint,
            vault.share_mint,
            EmberError::InvalidAccount
        );
        require_keys_eq!(
            owner_shares.owner,
            request.owner,
            EmberError::InvalidAccount
        );

        // On a permissioned vault the owner's account may be FROZEN, and a
        // frozen account cannot receive either. Left alone this would abort
        // the batch with the request still at the head - and the holder can
        // reach it themselves, since `cancel_pending_withdrawal_request`
        // touches no token account and so stays open to them. The vault is the
        // mint's freeze authority, so settlement undoes the freeze for exactly
        // this transfer and puts it straight back, as `seize_shares` does. The
        // holder ends the batch frozen, with their shares returned.
        let refreeze = vault.permissioned && owner_shares.is_frozen();
        if refreeze {
            super::permissioned::set_token_account_frozen(
                shared.share_token_program,
                owner_shares_ai.clone(),
                shared.share_mint.clone(),
                shared.vault_ai.clone(),
                signer_seeds,
                false,
            )?;
        }

        // Port of `vault::return_shares_to_owner`.
        return_shares(shared, owner_shares_ai, request.shares, signer_seeds)?;

        if refreeze {
            super::permissioned::set_token_account_frozen(
                shared.share_token_program,
                owner_shares_ai.clone(),
                shared.share_mint.clone(),
                shared.vault_ai.clone(),
                signer_seeds,
                true,
            )?;
        }
        vault.pending_shares_to_burn = vault
            .pending_shares_to_burn
            .checked_sub(request.shares)
            .ok_or(EmberError::InsufficientShares)?;
    } else {
        // Port of `vault::burn_shares`.
        require!(
            vault.pending_shares_to_burn >= request.shares,
            EmberError::InsufficientShares
        );
        token_interface::burn(
            CpiContext::new_with_signer(
                shared.share_token_program,
                Burn {
                    mint: shared.share_mint.clone(),
                    from: shared.vault_pending_shares.clone(),
                    authority: shared.vault_ai.clone(),
                },
                signer_seeds,
            ),
            request.shares,
        )?;
        vault.pending_shares_to_burn -= request.shares;
        *running_total_shares -= request.shares;
        shares_burnt = request.shares;

        // Withdrawal fees. Whatever is withheld stays in the vault, as in
        // Move: only the net amount leaves custody, so the fee accrues to
        // the remaining holders.
        (permanent_fee_charged, time_based_fee_charged) = vault.calculate_withdrawal_fees(
            &request.owner,
            withdraw_amount,
            account.last_deposit_ts,
            current_time,
        )?;
        withdraw_amount -= permanent_fee_charged + time_based_fee_charged;

        require!(withdraw_amount > 0, EmberError::ZeroAmount);
        require!(
            *running_custody_balance >= withdraw_amount,
            EmberError::InsufficientBalance
        );

        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                shared.collateral_token_program,
                TransferChecked {
                    from: shared.vault_collateral.clone(),
                    mint: shared.collateral_mint.clone(),
                    to: receiver_collateral_ai.clone(),
                    authority: shared.vault_ai.clone(),
                },
                signer_seeds,
            ),
            withdraw_amount,
            shared.collateral_decimals,
        )?;
        *running_custody_balance -= withdraw_amount;
    }

    update_account_state(&mut account, request, option_index)?;
    account.exit(&crate::ID)?;

    let event = events::RequestProcessedEvent {
        vault_id: vault_key,
        owner: request.owner,
        receiver: request.receiver,
        shares: request.shares,
        withdraw_amount,
        request_timestamp: request.timestamp,
        processed_timestamp: current_time,
        request_sequence_number: request.sequence_number,
        skipped: option_index.is_some(),
        cancelled,
        total_shares: *running_total_shares,
        total_shares_pending_to_burn: vault.pending_shares_to_burn,
        sequence_number: vault.sequence_number,
    };

    let fee_event = (permanent_fee_charged > 0 || time_based_fee_charged > 0).then_some(
        events::WithdrawalFeeChargedEvent {
            vault_id: vault_key,
            owner: request.owner,
            request_sequence_number: request.sequence_number,
            permanent_fee_charged,
            time_based_fee_charged,
        },
    );

    Ok(Settled {
        skipped: option_index.is_some(),
        cancelled,
        withdraw_amount,
        shares_burnt,
        event,
        fee_event,
    })
}

/// Returns a skipped request's shares to their owner: `transfer_checked` when
/// the destination will take one, burn-then-mint of the same amount when it
/// will not.
///
/// The fallback is here because Token-2022 lets a holder close their own
/// account to incoming transfers, and settlement cannot refuse to deliver.
/// `MemoTransfer` with `require_incoming_transfer_memos` set rejects any
/// transfer in that no memo instruction precedes, and settlement emits none.
/// The holder sets it themselves with `Reallocate` + `EnableMemoTransfer`,
/// needing nothing from the vault, so the sequence is: queue a withdrawal,
/// cancel it so settlement takes the skip branch, close the share account to
/// transfers, and the return fails inside the CPI and aborts the batch. The
/// queue is FIFO, so that request stays at the head and every request behind
/// it is stuck too - by one holder, over their own account, at the cost of
/// some rent.
///
/// `mint_to` is the way out, and the parking lot already writes down why:
/// Token-2022's `process_mint_to` consults neither `MemoTransfer` nor
/// `ConfidentialTransferAccount`, only `process_transfer` does. Burning the
/// pending shares and minting the same number to the owner leaves the supply
/// exactly where the transfer would have left it, and leaves the owner
/// holding exactly what they would have held. `ConfidentialTransferAccount`
/// cannot reach this path at all - it needs `ConfidentialTransferMint` on the
/// mint, which `create_vault` forbids on every share mint - but the check
/// covers it rather than relying on that staying true.
///
/// Not the default path, for two reasons. A transfer is one CPI where this is
/// two, and this instruction's batch size is bounded by heap. And a vault's
/// share supply should not churn on every skipped request when almost none of
/// them need this.
///
/// Callers must have established that the account is live, theirs and on the
/// right mint; `settle` deserializes it and asserts both keys just above.
/// Only the extensions are read here, which is why this must be called AFTER
/// the permissioned thaw and not before. Frozen is not an extension: a frozen
/// account would read as perfectly able to take a transfer, and then reject
/// it. The thaw is what makes that question moot, and an ordinary vault
/// cannot reach it at all, since `create_vault` refuses a share mint that has
/// a freeze authority.
fn return_shares<'info>(
    shared: &SharedAccounts<'info>,
    owner_shares_ai: &'info AccountInfo<'info>,
    shares: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    if !common::transfer_barred_by_extension(owner_shares_ai) {
        return token_interface::transfer_checked(
            CpiContext::new_with_signer(
                shared.share_token_program,
                TransferChecked {
                    from: shared.vault_pending_shares.clone(),
                    mint: shared.share_mint.clone(),
                    to: owner_shares_ai.clone(),
                    authority: shared.vault_ai.clone(),
                },
                signer_seeds,
            ),
            shares,
            shared.share_decimals,
        );
    }

    // Burn first, then mint. The other order would carry the whole supply
    // `shares` higher between the two CPIs, and the mint is where a supply
    // cap would bite if one is ever added.
    token_interface::burn(
        CpiContext::new_with_signer(
            shared.share_token_program,
            Burn {
                mint: shared.share_mint.clone(),
                from: shared.vault_pending_shares.clone(),
                authority: shared.vault_ai.clone(),
            },
            signer_seeds,
        ),
        shares,
    )?;
    token_interface::mint_to(
        CpiContext::new_with_signer(
            shared.share_token_program,
            MintTo {
                mint: shared.share_mint.clone(),
                to: owner_shares_ai.clone(),
                authority: shared.vault_ai.clone(),
            },
            signer_seeds,
        ),
        shares,
    )
}

/// Port of the `add = false` half of `vault::update_account_state`.
///
/// Requests always leave the queue in the order they entered it, so the
/// settled request is always at index 0 of the owner's pending vector.
fn update_account_state(
    account: &mut Account<VaultAccount>,
    request: &WithdrawalRequest,
    index: Option<usize>,
) -> Result<()> {
    account.total_pending_withdrawal_shares = account
        .total_pending_withdrawal_shares
        .checked_sub(request.shares)
        .ok_or(EmberError::InsufficientShares)?;

    require!(
        !account.pending_withdrawal_requests.is_empty(),
        EmberError::InvalidRequest
    );
    account.pending_withdrawal_requests.remove(0);

    // Only a genuine cancellation clears an entry here. A skip for any other
    // reason passes the one-past-the-end index, which fails this bound and
    // leaves the list untouched.
    if let Some(i) = index {
        if i < account.cancel_withdraw_request.len() {
            account.cancel_withdraw_request.remove(i);
        }
    }

    // Move drops the whole `Table` entry at this point; the PDA is zeroed
    // instead and reused by the owner's next request. See [`VaultAccount`].
    if account.total_pending_withdrawal_shares == 0 {
        account.clear();
    }

    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct ProcessWithdrawalRequests<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    /// `mint::token_program` ties the program below to this mint, as
    /// `ProcessParkedDeposits` already does. Without it the two adjacent
    /// `Interface<TokenInterface>` slots can be swapped and Anchor accepts
    /// both, since each is independently a valid token program.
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

    pub operator: Signer<'info>,

    pub collateral_token_program: Interface<'info, TokenInterface>,
    pub share_token_program: Interface<'info, TokenInterface>,
}
