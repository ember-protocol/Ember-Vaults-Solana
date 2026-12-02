/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Error codes, numbered to stay in 1:1 correspondence with the Move constants.
//!
//! Anchor permits exactly one `#[error_code]` enum per program, so the three
//! Move error namespaces (`admin`, `vault`, `math`) are folded into one. Each
//! variant's **discriminant is literally its Move error code**, and Anchor
//! emits `discriminant + 6000` as the on-chain code — 6000 being the floor
//! above which custom program errors may not collide with Anchor's own:
//!
//! | Move module | Move codes  | On-chain codes |
//! |-------------|-------------|----------------|
//! | `admin`     | 1000..=1008 | 7000..=7008    |
//! | `vault`     | 2000..=2024 | 8000..=8024    |
//! | `math`      | 3000..=3001 | 9000..=9001    |
//! | `deposit_parking_lot` | 3000..=3011 | 9100..=9111 (offset, see below) |
//! | Solana-only | 2100..      | 8100..         |
//!
//! So `on_chain_code = move_code + 6000`, and reading a Move code off a failed
//! transaction is a subtraction. The one exception is `deposit_parking_lot`:
//! Move numbers it 3000..=3011, the same range as `math` (Move error codes are
//! per module), so here it sits 100 higher, at 3100..=3111, and its names
//! carry a `ParkingLot` prefix.
//!
//! Three names appear in both `admin` and `vault` (`InvalidRate`,
//! `InvalidFeePercentage`, `SameValue`). Move keeps them apart by module;
//! a single enum cannot, so the `admin` ones carry a `Protocol` prefix. The
//! codes are unaffected.
//!
//! Variants the core-vault port does not raise are retained so the numbering
//! does not drift if the remaining features are ported later — each is noted.

use anchor_lang::prelude::*;

#[error_code]
pub enum EmberError {
    // === ember_vaults::admin (1000..=1008 -> 7000..=7008) ===
    /// Move `EUnsupportedPackage`. Not raised here: Move needs a version gate
    /// because an upgraded package keeps its old ids callable, while a Solana
    /// upgrade replaces the bytecode at one program id and the old code
    /// becomes unreachable. Kept so the numbering does not drift.
    #[msg("Unsupported package version")]
    UnsupportedPackage = 1000,
    /// Move `EPackageAlreadySupported`. Unreachable for the same reason as
    /// [`Self::UnsupportedPackage`], and kept for the same reason.
    #[msg("Package version already supported")]
    PackageAlreadySupported,
    /// Move `EInvalidRecipient`.
    #[msg("Invalid platform fee recipient")]
    InvalidRecipient,
    /// Move `admin::EInvalidRate`.
    #[msg("Invalid protocol rate bound")]
    ProtocolInvalidRate,
    /// Move `admin::EInvalidFeePercentage`.
    #[msg("Invalid protocol fee percentage")]
    ProtocolInvalidFeePercentage,
    /// Move `EProtocolPaused`.
    #[msg("Protocol is paused")]
    ProtocolPaused,
    /// Move `EInvalidRateInterval`.
    #[msg("Invalid rate interval")]
    InvalidRateInterval,
    /// Move `admin::ESameValue`.
    #[msg("Protocol value is the same as the current value")]
    ProtocolSameValue,
    /// Move `EUnauthorized`. Also stands in for a missing `AdminCap`.
    #[msg("Caller is not authorized")]
    Unauthorized,

    // === ember_vaults::vault (2000..=2024 -> 8000..=8024) ===
    /// Move `EInvalidPermission`.
    #[msg("Caller does not have permission to perform this operation")]
    InvalidPermission = 2000,
    /// Move `EInvalidAccount`.
    #[msg("Invalid account")]
    InvalidAccount,
    /// Move `vault::EInvalidRate`.
    #[msg("Rate is outside the allowed bounds")]
    InvalidRate,
    /// Move `vault::EInvalidFeePercentage`.
    #[msg("Fee percentage exceeds the maximum allowed")]
    InvalidFeePercentage,
    /// Move `EZeroAmount`.
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    /// Move `EInvalidStatus`.
    #[msg("Status is the same as the current status")]
    InvalidStatus,
    /// Move `EVaultPaused`.
    #[msg("Vault is paused")]
    VaultPaused,
    /// Move `EInsufficientBalance`.
    #[msg("Insufficient vault balance")]
    InsufficientBalance,
    /// Move `EBlacklistedAccount`.
    #[msg("Account is blacklisted")]
    BlacklistedAccount,
    /// Move `EInsufficientShares`.
    #[msg("Shares are below the minimum withdrawal amount")]
    InsufficientShares,
    /// Move `EInvalidInterval`.
    #[msg("Invalid interval")]
    InvalidInterval,
    /// Move `EInvalidAmount`.
    #[msg("Invalid amount")]
    InvalidAmount,
    /// Move `EInvalidRequest`.
    #[msg("Invalid withdrawal request")]
    InvalidRequest,
    /// Move `EUserDoesNotHaveAccount`.
    #[msg("User does not have an account in the vault")]
    UserDoesNotHaveAccount,
    /// Move `vault::ESameValue`.
    #[msg("Value is the same as the current value")]
    SameValue,
    /// Move `EAlreadyExists`.
    #[msg("Account already exists in the list")]
    AlreadyExists,
    /// Move `EMaxTVLReached`.
    #[msg("Max TVL reached")]
    MaxTvlReached,
    /// Move `EReceiptTokenTreasuryCapNotEmpty`. Here: the receipt mint handed
    /// to `create_vault` already has non-zero supply.
    #[msg("Receipt token mint supply is not zero")]
    ReceiptTokenSupplyNotEmpty,
    /// Move `ESubAccount`.
    #[msg("Account is a sub account")]
    SubAccount,
    /// Move `EDeprecatedFunctionUsage`. The Move module keeps aborting stubs
    /// for on-chain upgrade compatibility; a fresh Solana program has no such
    /// obligation, so nothing raises this. Kept to preserve the numbering.
    #[msg("Deprecated function")]
    DeprecatedFunctionUsage,
    /// Move `ESlippageToleranceExceeded`.
    #[msg("Slippage tolerance exceeded")]
    SlippageToleranceExceeded,
    /// Move `EDepositNotAllowed`. A direct depositor is not on the vault's
    /// non-empty `deposit_user_list`.
    #[msg("Deposit is not allowed for this account")]
    DepositNotAllowed,
    /// Move `EInvalidPauseOperation`. Raised by the per-operation pause
    /// setters, which the core-vault port does not include.
    #[msg("Unknown pause operation")]
    InvalidPauseOperation,
    /// Move `EUseParkingLot`, raised from two sites with opposite meanings.
    ///
    /// The one depositors reach is the direct-deposit gate
    /// ([`crate::state::Vault::verify_deposit_allowed`]): the vault has a lot
    /// bound and the caller is not on `deposit_user_list`, so the deposit must
    /// be parked. The other is `deposit_from_parking_lot`, called by a lot the
    /// vault is not bound to, which the lot pre-checks and skips before it can
    /// happen.
    ///
    /// The message describes the reachable one. It previously described the
    /// unreachable one, which told a depositor their vault was misconfigured
    /// when the vault was working exactly as intended.
    #[msg("Direct deposits are closed on this vault: deposit through its parking lot")]
    UseParkingLot,
    /// Move `EWithdrawalNotAllowed`. The share owner or the payout receiver is
    /// not on the vault's non-empty `withdrawal_user_list`.
    #[msg("Withdrawal is not allowed for this account")]
    WithdrawalNotAllowed,

    // === Solana-only (2100.. -> 8100..) ===
    //
    // Deliberately past the Move vault range, so porting the rest of
    // `vault.move` can keep claiming 2023+ without renumbering anything here.
    // Each guards a fixed account capacity that Move does not need, because
    // its `Table`s and `vector`s grow on demand.
    /// A collection declared in [`crate::constants`] is at capacity.
    #[msg("Collection has reached its fixed capacity")]
    CapacityExceeded = 2100,
    /// `Account.pending_withdrawal_requests` is at
    /// [`crate::constants::MAX_PENDING_REQUESTS_PER_ACCOUNT`].
    #[msg("Account has too many pending withdrawal requests")]
    TooManyPendingRequests,
    /// No longer raised: the withdrawal queue has no fixed capacity since
    /// each request became its own account. Kept so the codes after it in
    /// this block, which are numbered implicitly, do not shift.
    #[msg("Withdrawal queue is full")]
    QueueFull,
    /// `queue::dequeue` on an empty queue. Move `queue::EEmptyQueue` (4000),
    /// renumbered here because 4000 would collide with the Solana-only block.
    #[msg("Withdrawal queue is empty")]
    QueueEmpty,
    /// `remaining_accounts` did not carry the per-request group that
    /// `process_withdrawal_requests` expects. See that module's docs.
    #[msg("Malformed remaining_accounts for request processing")]
    InvalidRemainingAccounts,
    /// A PDA passed in `remaining_accounts` is not the one its seeds derive to.
    #[msg("Account does not match its expected PDA")]
    AccountMismatch,
    /// `Vault.name` exceeds [`crate::constants::MAX_NAME_LEN`].
    #[msg("Vault name is too long")]
    NameTooLong,
    /// `accept_protocol_admin` or `cancel_protocol_admin_transfer` with no
    /// nomination outstanding. Move has no counterpart: handing over its
    /// `AdminCap` is an object transfer, not a two-step protocol.
    #[msg("No protocol admin transfer is pending")]
    NoPendingAdmin,
    /// A mint passed to `create_vault` carries a Token-2022 extension the
    /// vault cannot hold safely. Move has no counterpart: Sui coins have no
    /// equivalent of mint extensions.
    #[msg("Mint carries an unsupported Token-2022 extension")]
    UnsupportedMintExtension,
    /// A freeze, thaw or seizure was attempted on a vault whose shares are
    /// not a permissioned asset. No Move counterpart: `Coin<R>` has neither
    /// capability to expose.
    #[msg("Vault shares are not a permissioned asset")]
    NotPermissioned,
    /// `seize_shares` on a permissioned vault whose share mint carries no
    /// `PermanentDelegate`, so the program has no authority to move another
    /// holder's shares. Freeze and thaw still work on such a vault.
    #[msg("Share mint has no permanent delegate, so shares cannot be seized")]
    PermanentDelegateMissing,

    // === ember_vaults::deposit_parking_lot (Move 3000..=3011 -> 3100..=3111 -> 9100..=9111) ===
    /// Move `deposit_parking_lot::EInvalidPermission`.
    #[msg("Caller is not permitted to perform this parking lot operation")]
    ParkingLotInvalidPermission = 3100,
    /// Move `deposit_parking_lot::EZeroAmount`.
    #[msg("Amount must be greater than zero")]
    ParkingLotZeroAmount,
    /// Move `deposit_parking_lot::EOperationPaused`.
    #[msg("Parking lot operation is paused")]
    ParkingLotOperationPaused,
    /// Move `deposit_parking_lot::EInvalidRequest`.
    #[msg("Invalid parked deposit request")]
    ParkingLotInvalidRequest,
    /// Move `deposit_parking_lot::EInvalidReceiver`.
    #[msg("Receiver has no way to redeem the vault shares")]
    ParkingLotInvalidReceiver,
    /// Move `deposit_parking_lot::EBlacklistedAccount`.
    #[msg("Account is blacklisted on the vault")]
    ParkingLotBlacklistedAccount,
    /// Move `deposit_parking_lot::EInvalidAccount`.
    #[msg("Invalid account")]
    ParkingLotInvalidAccount,
    /// Move `deposit_parking_lot::ESameValue`.
    #[msg("Value is unchanged")]
    ParkingLotSameValue,
    /// Move `deposit_parking_lot::EIndexOutOfBounds`.
    #[msg("Sequence number is past the end of the queue")]
    ParkingLotIndexOutOfBounds,
    /// Move `deposit_parking_lot::EDepositNotAllowed`.
    #[msg("Depositor is not on the parking lot's allow list")]
    ParkingLotDepositNotAllowed,
    /// Move `deposit_parking_lot::EVaultMismatch`.
    #[msg("Vault is not the one this parking lot is bound to")]
    ParkingLotVaultMismatch,
    /// Move `deposit_parking_lot::ENotRegisteredParkingLot`.
    #[msg("The vault is not bound to this parking lot")]
    ParkingLotNotRegistered,
    /// Solana-only, past the Move range: `close_parking_lot` on a lot that is
    /// still bound, still owes somebody, or still has allow-list entries.
    /// Move has no counterpart because it never closes a lot.
    #[msg("Parking lot is not finished: unbind it and settle what it owes first")]
    ParkingLotNotEmpty,

    // === ember_vaults::math (3000..=3001 -> 9000..=9001) ===
    /// Move `EOverflow`.
    #[msg("Arithmetic overflow")]
    Overflow = 3000,
    /// Move `EDivisionByZero`.
    #[msg("Division by zero")]
    DivisionByZero,
}

#[cfg(test)]
mod tests {
    use super::*;

    // 8023 is raised from two sites with opposite meanings. The one a user
    // reaches is the direct-deposit gate in `Vault::verify_deposit_allowed`:
    // deposit into a vault that has a lot bound, while not on its deposit
    // list. The message has to describe that, not the binding mismatch raised
    // by `deposit_from_parking_lot`, which the lot pre-checks and never hits.
    #[test]
    fn use_parking_lot_tells_the_depositor_to_park() {
        let message = EmberError::UseParkingLot.to_string();
        assert!(
            !message.contains("not bound"),
            "8023 reads as a binding error, which is the unreachable site's \
             meaning, not the one depositors hit: {message}"
        );
        assert!(
            message.to_lowercase().contains("parking lot"),
            "the message must name the parking lot as the way in: {message}"
        );
    }

    // Clients match on the number, and it is also the Move code plus 6000, so
    // a variant inserted above this one breaks both at once.
    #[test]
    fn use_parking_lot_keeps_its_code() {
        assert_eq!(EmberError::UseParkingLot as u32 + 6000, 8023);
    }

    // The three messages differ by a word, so the text alone cannot say which
    // error a transaction failed with. 8023 is not a binding error at all.
    #[test]
    fn the_binding_errors_stay_distinct_from_the_gate() {
        let gate = EmberError::UseParkingLot.to_string();
        for binding in [
            EmberError::ParkingLotVaultMismatch.to_string(),
            EmberError::ParkingLotNotRegistered.to_string(),
        ] {
            assert_ne!(gate, binding);
        }
    }
}
