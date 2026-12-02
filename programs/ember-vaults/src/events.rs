/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Port of the vault-relevant half of `ember_vaults::events`.
//!
//! Field names and ordering are carried over verbatim so an indexer written
//! against the Move events maps across by name. Three mechanical differences
//! apply throughout:
//!
//! - `vault_id: ID` becomes `vault_id: Pubkey` (the vault PDA's address).
//! - `address` becomes `Pubkey`.
//! - Move's phantom `<T>` / `<R>` type parameters cannot ride along on a
//!   Borsh event, so the events that carried them (`VaultCreatedEvent`,
//!   `VaultDepositEvent`, `ProtocolFeeCollectedEvent`, …) name the mints in
//!   explicit fields instead, on [`VaultCreatedEvent`].
//!
//! Move emits each event from a `public(package) fun emit_*` wrapper; Anchor's
//! `emit_cpi!` plays that role, so the wrappers are not reproduced.
//!
//! `emit_cpi!`, not `emit!`: `emit!` writes the event into the transaction
//! log, which Solana truncates at 10,000 bytes per transaction, silently
//! dropping every later line. Anyone composing a transaction can fill the log
//! ahead of our instruction, so `emit!` events could be erased at will.
//! `emit_cpi!` carries each event as the data of a self-CPI signed by the
//! program's event authority PDA, which the runtime records in the
//! transaction's inner instructions, out of reach of log truncation.

use anchor_lang::prelude::*;

// === Protocol config events ===

#[event]
pub struct PauseNonAdminOperationsEvent {
    pub status: bool,
}

/// Solana-only. Emitted by `transfer_protocol_admin`.
#[event]
pub struct ProtocolAdminTransferInitiatedEvent {
    pub current_admin: Pubkey,
    /// [`Pubkey::default`] when no nomination was outstanding.
    pub previous_pending_admin: Pubkey,
    pub pending_admin: Pubkey,
}

/// Solana-only. Emitted by `accept_protocol_admin`.
#[event]
pub struct ProtocolAdminTransferredEvent {
    pub previous_admin: Pubkey,
    pub new_admin: Pubkey,
}

/// Solana-only. Emitted by `cancel_protocol_admin_transfer`.
#[event]
pub struct ProtocolAdminTransferCancelledEvent {
    pub current_admin: Pubkey,
    pub cancelled_admin: Pubkey,
}

/// Port of `admin::GuardianUpdatedEvent`. Move names the fields `previous`
/// and `new`; spelled out here to match this module's `previous_*`/`new_*`
/// convention.
#[event]
pub struct GuardianUpdatedEvent {
    /// [`Pubkey::default`] when no guardian was set.
    pub previous_guardian: Pubkey,
    /// [`Pubkey::default`] when the guardian is being unset.
    pub new_guardian: Pubkey,
}

#[event]
pub struct PlatformFeeRecipientUpdateEvent {
    pub previous_recipient: Pubkey,
    pub new_recipient: Pubkey,
}

#[event]
pub struct MinRateUpdateEvent {
    pub previous_min_rate: u64,
    pub new_min_rate: u64,
}

#[event]
pub struct MaxRateUpdateEvent {
    pub previous_max_rate: u64,
    pub new_max_rate: u64,
}

#[event]
pub struct DefaultRateUpdateEvent {
    pub previous_default_rate: u64,
    pub new_default_rate: u64,
}

#[event]
pub struct MaxAllowedFeePercentageUpdatedEvent {
    pub previous_max_fee_percentage: u64,
    pub new_max_fee_percentage: u64,
}

#[event]
pub struct MinRateIntervalUpdateEvent {
    pub previous_min_rate_interval: u64,
    pub new_min_rate_interval: u64,
}

#[event]
pub struct MaxRateIntervalUpdateEvent {
    pub previous_max_rate_interval: u64,
    pub new_max_rate_interval: u64,
}

// === Vault lifecycle events ===

/// Move's `VaultCreatedEvent<phantom T, phantom R>`. The two phantom
/// parameters become the `collateral_mint` / `share_mint` fields.
#[event]
pub struct VaultCreatedEvent {
    pub vault_id: Pubkey,
    pub name: String,
    pub admin: Pubkey,
    pub operator: Pubkey,
    pub sub_accounts: Vec<Pubkey>,
    pub min_withdrawal_shares: u64,
    pub max_rate_change_per_update: u64,
    pub fee_percentage: u64,
    pub rate_update_interval: u64,
    pub rate: u64,
    /// Solana-only addition to Move's event. [`Pubkey::default`] when unset.
    /// `ChainEventsV2.VaultCreatedEvent` already carries this field.
    pub rate_manager: Pubkey,
    pub max_tvl: u64,
    pub collateral_mint: Pubkey,
    pub share_mint: Pubkey,
    /// Solana-only: whether the share mint named the vault as its freeze
    /// authority, so shares can be frozen, thawed and seized.
    pub permissioned: bool,
}

#[event]
pub struct VaultMaxTvlUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_max_tvl: u64,
    pub new_max_tvl: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultRateUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_rate: u64,
    pub new_rate: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultAdminChangedEvent {
    pub vault_id: Pubkey,
    pub previous_admin: Pubkey,
    pub new_admin: Pubkey,
    pub sequence_number: u128,
}

#[event]
pub struct VaultOperatorChangedEvent {
    pub vault_id: Pubkey,
    pub previous_operator: Pubkey,
    pub new_operator: Pubkey,
    pub sequence_number: u128,
}

#[event]
pub struct VaultRateManagerUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_manager: Pubkey,
    pub new_manager: Pubkey,
    pub sequence_number: u128,
}

#[event]
pub struct VaultNameUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_name: String,
    pub new_name: String,
    pub sequence_number: u128,
}

#[event]
pub struct VaultPausedStatusUpdatedEvent {
    pub vault_id: Pubkey,
    pub status: bool,
    pub sequence_number: u128,
}

/// Port of `vault::VaultOperationPausedUpdatedEvent`.
///
/// Distinct from [`VaultPausedStatusUpdatedEvent`], which carries the
/// whole-vault bit. `operation` travels as one of the three strings in
/// [`crate::constants`] so Sui and Solana map onto `OperationType` in
/// `ChainEventsV2` with the same table.
#[event]
pub struct VaultOperationPausedUpdatedEvent {
    pub vault_id: Pubkey,
    pub operation: String,
    pub paused: bool,
    pub sequence_number: u128,
}

#[event]
/// Move's event carries the whole list before and after. Serializing both
/// copies grows with the list and runs the SBF heap out before the list
/// reaches its own cap, so this carries the change and the new size instead,
/// as EVM's per-account event does; indexers rebuild the list from the stream.
pub struct VaultSubAccountUpdatedEvent {
    pub vault_id: Pubkey,
    pub account: Pubkey,
    pub status: bool,
    /// The list's size after this change.
    pub count: u64,
    pub sequence_number: u128,
}

#[event]
/// One share account frozen or thawed on a permissioned vault.
///
/// Solana-only: Move's `Coin<R>` has no freeze, so no Move event corresponds.
/// Carries the change rather than a snapshot, like the blacklist stream.
pub struct VaultShareAccountFrozenEvent {
    pub vault_id: Pubkey,
    /// The token account, not its owner: a holder with several share
    /// accounts is frozen one account at a time.
    pub account: Pubkey,
    pub frozen: bool,
    pub sequence_number: u128,
}

#[event]
/// Shares taken from a holder by the vault acting as the share mint's
/// permanent delegate.
///
/// `burned` separates the two outcomes because the value ends up in
/// different places. A burn drops the share supply and leaves the collateral
/// behind it in the vault as surplus, which no holder can claim until the
/// rate manager LOWERS the rate — redemption pays `shares / rate`, so a lower
/// rate is more collateral per share. A transfer moves the shares to
/// `destination` and leaves the supply alone. `destination` is
/// [`Pubkey::default`] on a burn.
pub struct VaultSharesSeizedEvent {
    pub vault_id: Pubkey,
    pub from: Pubkey,
    pub amount: u64,
    pub burned: bool,
    pub destination: Pubkey,
    pub sequence_number: u128,
}

#[event]
/// Move's event carries the whole list before and after. Serializing both
/// copies grows with the list and runs the SBF heap out before the list
/// reaches its own cap, so this carries the change and the new size instead,
/// as EVM's per-account event does; indexers rebuild the list from the stream.
pub struct VaultBlacklistedAccountUpdatedEvent {
    pub vault_id: Pubkey,
    pub account: Pubkey,
    pub status: bool,
    /// The list's size after this change.
    pub count: u64,
    pub sequence_number: u128,
}

#[event]
/// Move's event carries the whole list before and after. The list is
/// unbounded here, so this carries the change and the new size instead, as
/// EVM's per-account event does; indexers rebuild the list from the stream.
pub struct VaultDepositUserListUpdatedEvent {
    pub vault_id: Pubkey,
    pub account: Pubkey,
    pub status: bool,
    /// The list's size after this change.
    pub count: u64,
    pub sequence_number: u128,
}

#[event]
/// Move's event carries the whole list before and after. Serializing both
/// copies grows with the list and runs the SBF heap out before the list
/// reaches its own cap, so this carries the change and the new size instead,
/// as EVM's per-account event does; indexers rebuild the list from the stream.
pub struct VaultFeeExemptListUpdatedEvent {
    pub vault_id: Pubkey,
    pub account: Pubkey,
    pub status: bool,
    /// The list's size after this change.
    pub count: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultPermanentFeePercentageUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_permanent_fee_percentage: u64,
    pub new_permanent_fee_percentage: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultTimeBasedFeePercentageUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_time_based_fee_percentage: u64,
    pub new_time_based_fee_percentage: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultTimeBasedFeeThresholdUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_time_based_fee_threshold: u64,
    pub new_time_based_fee_threshold: u64,
    pub sequence_number: u128,
}

/// Emitted after `RequestProcessedEvent` when a paid-out request was charged
/// a withdrawal fee. `RequestProcessedEvent.withdraw_amount` is net of it.
#[event]
pub struct WithdrawalFeeChargedEvent {
    pub vault_id: Pubkey,
    pub owner: Pubkey,
    pub request_sequence_number: u128,
    pub permanent_fee_charged: u64,
    pub time_based_fee_charged: u64,
}

#[event]
/// See [`VaultDepositUserListUpdatedEvent`] for why this differs from Move.
pub struct VaultWithdrawalUserListUpdatedEvent {
    pub vault_id: Pubkey,
    pub account: Pubkey,
    pub status: bool,
    /// The list's size after this change.
    pub count: u64,
    pub sequence_number: u128,
}

#[event]
pub struct MinWithdrawalSharesUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_min_withdrawal_shares: u64,
    pub new_min_withdrawal_shares: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultRateUpdateIntervalChangedEvent {
    pub vault_id: Pubkey,
    pub previous_interval: u64,
    pub new_interval: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultMaxRateChangePerUpdateUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_max_rate_change_per_update: u64,
    pub new_max_rate_change_per_update: u64,
    pub sequence_number: u128,
}

// === Fee events ===

#[event]
pub struct VaultFeePercentageUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_fee_percentage: u64,
    pub new_fee_percentage: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultPlatformFeeChargedEvent {
    pub vault_id: Pubkey,
    pub fee_amount: u64,
    pub total_fee_accrued: u64,
    pub last_charged_at: u64,
    pub sequence_number: u128,
}

#[event]
pub struct ProtocolFeeCollectedEvent {
    pub vault_id: Pubkey,
    pub collected_fee: u64,
    pub current_vault_balance: u64,
    pub recipient: Pubkey,
    pub sequence_number: u128,
}

// === Balance movement events ===

#[event]
pub struct VaultDepositEvent {
    pub vault_id: Pubkey,
    pub owner: Pubkey,
    pub total_amount: u64,
    pub shares_minted: u64,
    pub previous_balance: u64,
    pub current_balance: u64,
    pub total_shares: u64,
    pub sequence_number: u128,
}

#[event]
pub struct VaultWithdrawalWithoutRedeemingSharesEvent {
    pub vault_id: Pubkey,
    pub sub_account: Pubkey,
    pub previous_balance: u64,
    pub new_balance: u64,
    pub amount: u64,
    pub sequence_number: u128,
}

// === Withdrawal queue events ===

#[event]
pub struct RequestRedeemedEvent {
    pub vault_id: Pubkey,
    pub owner: Pubkey,
    pub receiver: Pubkey,
    pub shares: u64,
    pub timestamp: u64,
    pub total_shares: u64,
    pub total_shares_pending_to_burn: u64,
    pub sequence_number: u128,
}

#[event]
pub struct RequestCancelledEvent {
    pub vault_id: Pubkey,
    pub owner: Pubkey,
    pub sequence_number: u128,
    pub cancel_withdraw_request: Vec<u128>,
}

#[event]
pub struct RequestProcessedEvent {
    pub vault_id: Pubkey,
    pub owner: Pubkey,
    pub receiver: Pubkey,
    pub shares: u64,
    pub withdraw_amount: u64,
    pub request_timestamp: u64,
    pub processed_timestamp: u64,
    pub request_sequence_number: u128,
    pub skipped: bool,
    pub cancelled: bool,
    pub total_shares: u64,
    pub total_shares_pending_to_burn: u64,
    pub sequence_number: u128,
}

#[event]
pub struct ProcessRequestsSummaryEvent {
    pub vault_id: Pubkey,
    pub total_request_processed: u64,
    pub requests_skipped: u64,
    pub requests_cancelled: u64,
    pub total_shares_burnt: u64,
    pub total_amount_withdrawn: u64,
    pub total_shares: u64,
    pub total_shares_pending_to_burn: u64,
    pub rate: u64,
    pub sequence_number: u128,
}

// === Deposit parking lot events ===
//
// `parking_lot_id` is the lot PDA's address. Move's `<phantom T>` on some of
// these has no Borsh counterpart; the lot's collateral is its vault's.

/// Port of `events::VaultParkingLotUpdatedEvent`. `new_parking_lot` is the
/// default pubkey when the binding was cleared.
#[event]
pub struct VaultParkingLotUpdatedEvent {
    pub vault_id: Pubkey,
    pub previous_parking_lot: Pubkey,
    pub new_parking_lot: Pubkey,
    pub sequence_number: u128,
}

#[event]
/// Solana-only: the lot's accounts are closed and its address freed for a
/// fresh `create_parking_lot`. Move never closes a lot.
pub struct ParkingLotClosedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
}

#[event]
pub struct ParkingLotCreatedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub operator: Pubkey,
}

#[event]
pub struct ParkingLotOperatorUpdatedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub previous_operator: Pubkey,
    pub new_operator: Pubkey,
}

#[event]
pub struct ParkingLotDepositsPausedUpdatedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub paused: bool,
}

#[event]
pub struct ParkingLotCancellationsPausedUpdatedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub paused: bool,
}

/// `count == 0` means the list is empty and the lot is open to all.
#[event]
pub struct ParkingLotAllowListUpdatedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub account: Pubkey,
    pub status: bool,
    pub count: u64,
}

#[event]
pub struct DepositRequestedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub depositor: Pubkey,
    pub receiver: Pubkey,
    pub assets: u64,
    pub total_pending_assets: u64,
    pub sequence_number: u128,
    pub timestamp: u64,
}

#[event]
pub struct DepositCancelledEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub depositor: Pubkey,
    pub assets: u64,
    pub sequence_number: u128,
    pub total_pending_assets: u64,
}

#[event]
pub struct DepositForwardedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub depositor: Pubkey,
    pub receiver: Pubkey,
    pub assets: u64,
    pub shares_minted: u64,
    pub sequence_number: u128,
}

#[event]
pub struct DepositSkippedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub depositor: Pubkey,
    pub receiver: Pubkey,
    pub assets: u64,
    pub sequence_number: u128,
}

/// `processed` counts forwarded plus skipped; cancelled slots walked past are
/// not counted.
#[event]
pub struct ProcessParkedDepositsSummaryEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub processed: u64,
    pub forwarded: u64,
    pub skipped: u64,
    pub total_pending_assets: u64,
    pub new_queue_start_index: u128,
}

/// Solana-only, after EVM `EmberDepositParkingLot.RefundCredited`. A refund
/// could not be delivered, so it stays in escrow on request
/// `sequence_number` until the depositor claims it.
#[event]
pub struct RefundCreditedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub depositor: Pubkey,
    pub assets: u64,
    pub sequence_number: u128,
    pub total_claimable_assets: u64,
}

/// Solana-only, after EVM `EmberDepositParkingLot.Claimed`.
#[event]
pub struct RefundClaimedEvent {
    pub parking_lot_id: Pubkey,
    pub vault_id: Pubkey,
    pub depositor: Pubkey,
    pub assets: u64,
    pub sequence_number: u128,
    pub total_claimable_assets: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::{MAX_BLACKLISTED, MAX_FEE_EXEMPT, MAX_SUB_ACCOUNTS};
    use anchor_lang::AnchorSerialize;

    /// The audit finding: the list events used to carry the whole list twice,
    /// so their size grew with the list and the SBF heap ran out somewhere
    /// around 62 entries — below the caps the program itself enforces. Each of
    /// these must now serialize to the same number of bytes whatever the list
    /// holds, which is only true while they carry a count rather than members.
    #[test]
    fn list_events_do_not_grow_with_the_list() {
        for count in [0u64, 1, 62, MAX_SUB_ACCOUNTS as u64] {
            let e = VaultSubAccountUpdatedEvent {
                vault_id: Pubkey::new_unique(),
                account: Pubkey::new_unique(),
                status: true,
                count,
                sequence_number: 1,
            };
            let mut buf = Vec::new();
            e.serialize(&mut buf).unwrap();
            assert_eq!(buf.len(), 32 + 32 + 1 + 8 + 16);
        }
        for count in [0u64, 1, 62, MAX_BLACKLISTED as u64] {
            let e = VaultBlacklistedAccountUpdatedEvent {
                vault_id: Pubkey::new_unique(),
                account: Pubkey::new_unique(),
                status: true,
                count,
                sequence_number: 1,
            };
            let mut buf = Vec::new();
            e.serialize(&mut buf).unwrap();
            assert_eq!(buf.len(), 32 + 32 + 1 + 8 + 16);
        }
        for count in [0u64, 1, 62, MAX_FEE_EXEMPT as u64] {
            let e = VaultFeeExemptListUpdatedEvent {
                vault_id: Pubkey::new_unique(),
                account: Pubkey::new_unique(),
                status: true,
                count,
                sequence_number: 1,
            };
            let mut buf = Vec::new();
            e.serialize(&mut buf).unwrap();
            assert_eq!(buf.len(), 32 + 32 + 1 + 8 + 16);
        }
    }
}
