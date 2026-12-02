/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! State accounts, ported from the `struct` declarations of
//! `ember_vaults::vault`, `ember_vaults::queue` and `ember_vaults::admin`.
//!
//! Four Move constructs have no direct Solana equivalent and are mapped as
//! follows. Each is also noted on the field it replaces.
//!
//! | Move | Solana |
//! |------|--------|
//! | `Vault.id: UID` | the [`Vault`] PDA's own address |
//! | `Vault.balance: Balance<T>` | a vault-owned custody token account, read live |
//! | `Vault.accounts: Table<address, Account>` | one [`VaultAccount`] PDA per user |
//! | `Vault.pending_withdrawals: Queue<_>` | a [`WithdrawalQueue`] header PDA plus one [`WithdrawalRequestAccount`] PDA per queued request |
//! | `Vault.receipt_token_treasury_cap` | the receipt mint, with the vault PDA as sole mint authority |

use anchor_lang::prelude::*;

use crate::common;
use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::math;

/// Current time in milliseconds.
///
/// Move reads `clock::timestamp_ms`; Solana's `Clock` is in seconds, so every
/// timestamp and interval in this program is the second-resolution value
/// scaled to ms. Keeping the unit identical lets the rate intervals and the
/// fee denominator carry over from Move unchanged.
pub fn now_ms() -> Result<u64> {
    let ts = Clock::get()?.unix_timestamp;
    require!(ts >= 0, EmberError::InvalidAmount);
    Ok((ts as u64) * 1000)
}

/// Port of `admin::ProtocolConfig`.
///
/// Move gates the setters on an `AdminCap` object the caller must own. Solana
/// has no capability objects, so the holder is recorded as [`Self::admin`] and
/// must sign — see [`Self::verify_admin`].
#[account]
#[derive(InitSpace)]
pub struct ProtocolConfig {
    pub bump: u8,
    /// Stands in for ownership of Move's `AdminCap`.
    pub admin: Pubkey,
    /// Nominee for [`Self::admin`], set by `transfer_protocol_admin` and
    /// cleared when they accept. [`Pubkey::default`] means no transfer is
    /// pending.
    ///
    /// Solana-only. Move's `AdminCap` is an owned object, so handing the role
    /// over is just a `transfer`; a plain `admin` field has no equivalent, and
    /// without this a lost key is unrecoverable. Two-step so a typo cannot
    /// strand the role at an unusable address.
    pub pending_admin: Pubkey,
    /// Port of the `guardian` dynamic field on `admin::ProtocolConfig`.
    /// [`Pubkey::default`] is Move's `@0x0` sentinel, meaning no guardian.
    ///
    /// A break-glass role: it can pause, but never move funds or change
    /// configuration. Set by the protocol admin.
    pub guardian: Pubkey,
    /// When true, ALL non-admin operations are paused.
    pub pause_non_admin_operations: bool,
    /// Receives all platform fees accrued on the vaults.
    pub platform_fee_recipient: Pubkey,
    pub min_rate: u64,
    pub max_rate: u64,
    pub default_rate: u64,
    pub min_rate_interval: u64,
    pub max_rate_interval: u64,
    pub max_fee_percentage: u64,
}

impl ProtocolConfig {
    /// Port of `admin::verify_protocol_not_paused`.
    pub fn verify_protocol_not_paused(&self) -> Result<()> {
        require!(!self.pause_non_admin_operations, EmberError::ProtocolPaused);
        Ok(())
    }

    /// Stands in for Move's `_: &AdminCap` parameter.
    pub fn verify_admin(&self, signer: &Pubkey) -> Result<()> {
        require_keys_eq!(*signer, self.admin, EmberError::Unauthorized);
        Ok(())
    }

    /// Port of `admin::verify_guardian`.
    ///
    /// Fails when no guardian is set, so an unset guardian cannot be
    /// impersonated by signing as [`Pubkey::default`].
    pub fn verify_guardian(&self, signer: &Pubkey) -> Result<()> {
        require_keys_neq!(self.guardian, Pubkey::default(), EmberError::Unauthorized);
        require_keys_eq!(*signer, self.guardian, EmberError::Unauthorized);
        Ok(())
    }
}

/// Port of `vault::Rate`.
#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, InitSpace, PartialEq, Eq,
)]
pub struct Rate {
    /// The rate of the vault, in 1e9 fixed-point.
    pub value: u64,
    /// Max allowed change in rate per update.
    pub max_rate_change_per_update: u64,
    /// Interval that must elapse before the rate can be updated again (ms).
    pub rate_update_interval: u64,
    /// When the rate was last updated (ms).
    pub last_updated_at: u64,
}

/// Port of `vault::PlatformFee`.
#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, InitSpace, PartialEq, Eq,
)]
pub struct PlatformFee {
    /// Platform fee accrued on the vault and not yet collected.
    pub accrued: u64,
    /// When the platform fee was last charged (ms).
    pub last_charged_at: u64,
}

/// One member of an allow list, at `[<list seed>, owner, account]`.
///
/// Three lists use it: a vault's deposit and withdrawal lists, seeded on the
/// vault, and a parking lot's deposit list, seeded on the LOT. The `vault`
/// field holds whichever of those owns the entry.
///
/// Move keeps each list as one `vector<address>`; EVM as a mapping plus a
/// count. This is the mapping: membership is the account existing, and
/// `Vault.deposit_user_count` / `withdrawal_user_count` is the count. Created
/// by the operator's add, at the operator's expense, and closed by the remove,
/// which refunds the rent to the signing operator. The fields are for
/// indexers; the program only ever checks existence.
#[account]
#[derive(InitSpace)]
pub struct UserListEntry {
    pub bump: u8,
    pub vault: Pubkey,
    pub account: Pubkey,
}

impl UserListEntry {
    /// The entry address for `account` on `vault`'s list named by `seed`.
    pub fn address(seed: &[u8], vault: &Pubkey, account: &Pubkey) -> Pubkey {
        Pubkey::find_program_address(&[seed, vault.as_ref(), account.as_ref()], &crate::ID).0
    }

    /// Whether `entry`, which must be the entry address for `account`, holds a
    /// live entry. For accounts passed by address only (instruction structs
    /// pin the address with `seeds`; `remaining_accounts` are checked here).
    /// Only this program can create an account at a PDA it owns, so a live
    /// account there is a genuine entry.
    pub fn is_listed(
        entry: &AccountInfo,
        seed: &[u8],
        vault: &Pubkey,
        account: &Pubkey,
    ) -> Result<bool> {
        require_keys_eq!(
            entry.key(),
            Self::address(seed, vault, account),
            EmberError::AccountMismatch
        );
        Ok(Self::exists(entry))
    }

    /// Whether the account at an already-verified entry address is live.
    pub fn exists(entry: &AccountInfo) -> bool {
        entry.owner == &crate::ID && !entry.data_is_empty()
    }
}

/// Port of `vault::WithdrawalFee`, minus `last_deposit_ts`, which lives on
/// each owner's [`VaultAccount`] instead of in a vault-wide table.
///
/// All zero means no withdrawal fee, which is Move's absent dynamic field.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, Default, InitSpace, PartialEq, Eq)]
pub struct WithdrawalFee {
    /// Charged on every withdrawal, in 1e9 fixed-point.
    pub permanent_fee_percentage: u64,
    /// Charged on top when the owner's last deposit is within
    /// [`Self::time_based_fee_threshold`] of settlement, in 1e9 fixed-point.
    pub time_based_fee_percentage: u64,
    /// Window (ms) after a deposit during which the time-based fee applies.
    /// Zero disables the time-based fee.
    pub time_based_fee_threshold: u64,
    /// Owners exempt from both fees.
    #[max_len(MAX_FEE_EXEMPT)]
    pub fee_exempt: Vec<Pubkey>,
}

/// Port of `vault::WithdrawalRequest`.
#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, InitSpace, PartialEq, Eq,
)]
pub struct WithdrawalRequest {
    pub owner: Pubkey,
    /// Address that will receive the withdrawn assets.
    pub receiver: Pubkey,
    /// Number of shares to redeem.
    pub shares: u64,
    /// Assets the user is estimated to receive, floor-rounded to match
    /// settlement.
    pub estimated_withdraw_amount: u64,
    /// When the withdrawal was requested (ms).
    pub timestamp: u64,
    /// The vault's sequence number at the time the request was made.
    pub sequence_number: u128,
}

/// Port of `vault::Account`, renamed to avoid colliding with Anchor's
/// `Account<'info, T>` wrapper, which is in scope in every accounts struct.
///
/// Move creates the entry on first withdrawal request and `table::remove`s it
/// once nothing is pending. The PDA here is created on the same trigger but is
/// zeroed rather than closed when it empties, so the next request reuses it
/// instead of paying rent again. [`Self::is_empty`] is the `table::contains`
/// equivalent.
#[account]
#[derive(InitSpace)]
pub struct VaultAccount {
    pub bump: u8,
    pub vault: Pubkey,
    pub owner: Pubkey,
    /// Port of this owner's `WithdrawalFee.last_deposit_ts` entry: when they
    /// last deposited (ms), zero if never. Drives the time-based withdrawal
    /// fee. Survives [`Self::clear`], as Move's table is separate from
    /// `accounts`. Kept at a fixed offset ([`Self::LAST_DEPOSIT_TS_OFFSET`]) so
    /// the parking lot can stamp it without deserializing the account.
    pub last_deposit_ts: u64,
    /// Shares this account has pending for withdrawal.
    pub total_pending_withdrawal_shares: u64,
    /// Requests made by this account that are pending processing.
    #[max_len(MAX_PENDING_REQUESTS_PER_ACCOUNT)]
    pub pending_withdrawal_requests: Vec<WithdrawalRequest>,
    /// Sequence numbers of requests this account has asked to cancel.
    #[max_len(MAX_CANCELLED_REQUESTS_PER_ACCOUNT)]
    pub cancel_withdraw_request: Vec<u128>,
    /// Solana-only. Seed for this owner's next [`WithdrawalRequestAccount`].
    /// Only ever increases, and survives [`Self::clear`], so no two of an
    /// owner's requests ever share an address.
    pub next_request_nonce: u64,
    /// Solana-only. The same, for this owner's next [`DepositRequest`] in the
    /// vault's parking lot. Separate from [`Self::next_request_nonce`] so the
    /// two queues never move each other's addresses, and only ever increasing
    /// for the same reason: a reused nonce is a reused address.
    pub next_park_nonce: u64,
}

impl VaultAccount {
    /// Byte offset of [`Self::last_deposit_ts`]: discriminator, bump, vault,
    /// owner.
    pub const LAST_DEPOSIT_TS_OFFSET: usize = 8 + 1 + 32 + 32;

    /// Fills in the identity fields of a freshly created account. A no-op on
    /// one that already exists.
    pub fn init_if_new(&mut self, bump: u8, vault: Pubkey, owner: Pubkey) {
        if self.vault == Pubkey::default() {
            self.bump = bump;
            self.vault = vault;
            self.owner = owner;
        }
    }

    /// Sets `last_deposit_ts` on `owner`'s account for `vault` in place,
    /// without deserializing it. Used where the whole account would cost heap
    /// a batch cannot spare. The account must already exist.
    pub fn record_deposit_in_place(
        account: &AccountInfo,
        vault: &Pubkey,
        owner: &Pubkey,
        timestamp: u64,
    ) -> Result<()> {
        require_keys_eq!(*account.owner, crate::ID, EmberError::AccountMismatch);
        require!(account.is_writable, EmberError::AccountMismatch);
        let mut data = account.try_borrow_mut_data()?;
        let end = Self::LAST_DEPOSIT_TS_OFFSET + 8;
        // Exact length, not `>=`. `last_deposit_ts` sits mid-struct so the
        // offset is fixed, which means an account laid out by an older build
        // would pass a `>=` check and take the write on top of
        // `total_pending_withdrawal_shares`. Requiring the current size makes
        // such an account fail loudly instead.
        require!(
            data.len() == 8 + Self::INIT_SPACE && data[..8] == *Self::DISCRIMINATOR,
            EmberError::AccountMismatch
        );
        // The address commits to vault and owner; the stored bump makes this
        // one hash rather than a bump search.
        let expected = Pubkey::create_program_address(
            &[ACCOUNT_SEED, vault.as_ref(), owner.as_ref(), &[data[8]]],
            &crate::ID,
        )
        .map_err(|_| error!(EmberError::AccountMismatch))?;
        require_keys_eq!(account.key(), expected, EmberError::AccountMismatch);
        data[Self::LAST_DEPOSIT_TS_OFFSET..end].copy_from_slice(&timestamp.to_le_bytes());
        Ok(())
    }

    /// True when Move would have no `Table` entry for this owner at all.
    pub fn is_empty(&self) -> bool {
        self.total_pending_withdrawal_shares == 0
            && self.pending_withdrawal_requests.is_empty()
            && self.cancel_withdraw_request.is_empty()
    }

    /// Clears the account back to the state Move leaves behind after
    /// `table::remove`. [`Self::next_request_nonce`] is kept: it is not part of
    /// Move's entry, and resetting it would reuse request addresses.
    pub fn clear(&mut self) {
        self.total_pending_withdrawal_shares = 0;
        self.pending_withdrawal_requests.clear();
        self.cancel_withdraw_request.clear();
    }
}

/// Port of `queue::Queue<WithdrawalRequest>`: the queue's head and tail only.
///
/// Move backs the queue with a `Table<u64, T>` keyed by a monotonic index. The
/// elements here are separate accounts, one [`WithdrawalRequestAccount`] per
/// request, each recording the queue index it was given. So the queue has no
/// fixed capacity, and this account stays a few dozen bytes however long the
/// queue gets. `head` and `tail` keep Move's absolute-index meaning, including
/// the reset to zero once the queue drains; a request's index only has to be
/// unique among the requests still queued.
#[account]
#[derive(InitSpace)]
pub struct WithdrawalQueue {
    pub bump: u8,
    pub vault: Pubkey,
    /// Absolute index of the next element to dequeue.
    pub head: u64,
    /// Absolute index the next element will be enqueued at.
    pub tail: u64,
}

impl WithdrawalQueue {
    /// Port of `queue::new`.
    pub fn initialize(&mut self, vault: Pubkey, bump: u8) {
        self.bump = bump;
        self.vault = vault;
        self.head = 0;
        self.tail = 0;
    }

    /// Port of `queue::is_empty`.
    pub fn is_empty(&self) -> bool {
        self.head == self.tail
    }

    /// Port of `queue::len`.
    pub fn len(&self) -> u64 {
        self.tail - self.head
    }

    /// Port of `queue::head`.
    pub fn head(&self) -> u64 {
        self.head
    }

    /// Port of `queue::enqueue`. Returns the index the new request takes,
    /// which the caller stores on its [`WithdrawalRequestAccount`].
    pub fn enqueue(&mut self) -> u64 {
        let index = self.tail;
        self.tail += 1;
        index
    }

    /// Port of `queue::dequeue`, including the reset of `head`/`tail` to zero
    /// once the queue empties. Returns the index that left the queue; the
    /// caller must have checked that the request account it settles carries it.
    pub fn dequeue(&mut self) -> Result<u64> {
        require!(self.head < self.tail, EmberError::QueueEmpty);
        let index = self.head;
        self.head += 1;

        if self.is_empty() {
            self.head = 0;
            self.tail = 0;
        }

        Ok(index)
    }
}

/// One queued withdrawal request. Solana-only: Move keeps the request inside
/// the queue's `Table`.
///
/// Seeds: `["withdrawal_request", vault, owner, nonce]`, where `nonce` is the
/// owner's [`VaultAccount::next_request_nonce`] at the time of the request.
/// Keying by owner rather than queue index means two users redeeming in the
/// same slot never target the same address.
///
/// Created by `redeem_shares`, with the owner paying the rent, and closed at
/// settlement with the rent returned to the owner. Settlement takes the
/// accounts in FIFO order and checks each one's [`Self::queue_index`] against
/// the queue head, so it cannot be fed a request out of turn.
#[account]
#[derive(InitSpace)]
pub struct WithdrawalRequestAccount {
    pub bump: u8,
    pub vault: Pubkey,
    /// The owner's request nonce this account was created with.
    pub nonce: u64,
    /// Position in the vault's [`WithdrawalQueue`].
    pub queue_index: u64,
    pub request: WithdrawalRequest,
}

/// Port of `deposit_parking_lot::DepositParkingLot<phantom T>`.
///
/// One per vault, at `["parking_lot", vault]`. Move can create several lots
/// for a vault and binds one with `vault::set_parking_lot`; Move's docs treat
/// the lot as 1:1 with its vault, and a PDA makes that structural. The
/// escrowed collateral (Move's `balance: Balance<T>`) sits in a token account
/// at `["parking_lot_escrow", lot]` that this account owns.
///
/// Each queued request is its own [`DepositRequest`] account, keyed by
/// sequence number. The pending window is `(queue_start_index, sequence_number]`
/// exactly as in Move; a cancelled slot is simply an account that no longer
/// exists, which settlement can prove by deriving its address.
#[account]
#[derive(InitSpace)]
pub struct DepositParkingLot {
    pub bump: u8,
    /// The bound vault. Immutable after construction.
    pub vault: Pubkey,
    /// Runs `process_deposits` and manages the allow list. Rotated by the
    /// vault admin.
    pub operator: Pubkey,
    /// Blocks new parks. Processing and cancellation stay live.
    pub deposits_paused: bool,
    /// Blocks `cancel_deposit`. Parking and processing stay live.
    pub cancellations_paused: bool,
    /// Monotonic counter and FIFO tail: the last sequence number handed out.
    pub sequence_number: u128,
    /// FIFO head: the last sequence number settled. Never reset.
    pub queue_start_index: u128,
    /// Collateral escrowed for pending requests.
    pub total_pending_assets: u64,
    /// Solana-only. Collateral owed to depositors whose refund could not be
    /// delivered, awaiting `claim_refund`. The escrow token account holds
    /// `total_pending_assets + total_claimable_assets`.
    pub total_claimable_assets: u64,
    /// Members of the lot's deposit allow list, each a [`UserListEntry`] at
    /// `[PARKING_LOT_USER_SEED, parking_lot, account]`. Zero means open to
    /// all, which is Move's empty `vector`.
    pub deposit_allow_list_count: u64,
}

impl DepositParkingLot {
    /// Signer seeds for CPIs where the lot PDA is the authority (its escrow).
    pub fn signer_seeds<'a>(vault: &'a Pubkey, bump: &'a [u8; 1]) -> [&'a [u8]; 3] {
        [PARKING_LOT_SEED, vault.as_ref(), bump]
    }

    /// Whether the lot owes nobody anything, so closing it strands no money
    /// and carries no state into the lot that replaces it.
    ///
    /// Deliberately says nothing about the escrow's balance. Anyone can
    /// transfer into that account, and a lot that owes nothing but holds a
    /// donated base unit is still finished; `close_parking_lot` sweeps the
    /// surplus rather than refusing, so one unit cannot wedge the only way
    /// to rebuild a lot.
    ///
    /// The allow list is in here for a reason that is not about money: its
    /// entries are PDAs of the LOT's address, which a recreated lot would
    /// derive to again and silently inherit.
    pub fn is_finished(&self) -> bool {
        self.queue_start_index == self.sequence_number
            && self.total_pending_assets == 0
            && self.total_claimable_assets == 0
            && self.deposit_allow_list_count == 0
    }

    /// Port of `deposit_parking_lot::is_deposit_allowed`.
    ///
    /// `listed` is whether the depositor's entry account exists; the caller
    /// reads it, as the vault's lists do, because membership is an account
    /// rather than a field.
    pub fn is_deposit_allowed(&self, listed: bool) -> bool {
        self.deposit_allow_list_count == 0 || listed
    }
}

/// Port of `deposit_parking_lot::DepositRequest`, as its own account at
/// `["deposit_request", lot, depositor, nonce]`. Keyed by the depositor
/// rather than by the lot's sequence number, which every other depositor also
/// writes; the queue position lives in [`Self::sequence_number`] and
/// settlement proves it from there.
///
/// Created by `parking_lot_deposit` with the depositor paying the rent, and
/// closed, rent returned to them, by settlement — including for a cancelled
/// request, which is marked rather than closed so it keeps its place in the
/// queue. One Solana-only state: if a refund could not be
/// delivered (the depositor's token account is frozen, closed or requires a
/// memo), the request stays open with `claimable` set and the depositor
/// collects it with `parking_lot_claim_refund`. That is the EVM lot's
/// `claimable` pull payment; Move needs none because a Sui transfer cannot
/// fail.
#[account]
#[derive(InitSpace)]
pub struct DepositRequest {
    pub bump: u8,
    pub parking_lot: Pubkey,
    /// Position in the lot's FIFO queue. Settlement reads this rather than
    /// deriving the address from it, so a request's address does not depend on
    /// a counter every other depositor also writes.
    pub sequence_number: u128,
    /// The depositor's park nonce this account was created with, which with
    /// `parking_lot` and `depositor` gives its address.
    pub nonce: u64,
    /// Cancelled by the depositor: the collateral is already refunded and
    /// settlement closes the slot without forwarding it.
    pub cancelled: bool,
    /// Escrowed the collateral; receives refunds and the rent.
    pub depositor: Pubkey,
    /// Receives the minted vault shares.
    pub receiver: Pubkey,
    pub assets: u64,
    /// Park time (ms). Informational, as in Move.
    pub timestamp: u64,
    /// Settled, but its refund is waiting to be claimed.
    pub claimable: bool,
}

/// Port of `vault::Vault<phantom T, phantom R>`.
///
/// The two phantom type parameters become the [`Self::collateral_mint`] (`T`)
/// and [`Self::share_mint`] (`R`) fields.
#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub bump: u8,
    /// Name of the vault.
    #[max_len(MAX_NAME_LEN)]
    pub name: String,
    /// Can perform privileged operations such as setting the vault operator.
    pub admin: Pubkey,
    /// Can deposit/withdraw assets, process withdrawals, set the vault rate.
    pub operator: Pubkey,
    /// Move keeps this in a dynamic field; [`Pubkey::default`] means unset,
    /// matching Move's `@0` sentinel.
    pub rate_manager: Pubkey,
    /// Move's phantom `T`.
    pub collateral_mint: Pubkey,
    /// Move's phantom `R`. The vault PDA is its sole mint authority, standing
    /// in for `receipt_token_treasury_cap: TreasuryCap<R>`.
    pub share_mint: Pubkey,
    /// Accounts barred from acting on the vault.
    #[max_len(MAX_BLACKLISTED)]
    pub blacklisted: Vec<Pubkey>,
    /// True if withdrawals, deposits and claims are paused.
    pub paused: bool,
    /// Port of the `paused_deposits` dynamic field. Independent of
    /// [`Self::paused`]: either being set pauses deposits.
    pub paused_deposits: bool,
    /// Port of the `paused_withdrawals` dynamic field.
    pub paused_withdrawals: bool,
    /// Port of the `paused_privileged_operations` dynamic field.
    pub paused_privileged: bool,
    /// Accounts the operator may move vault funds to and from.
    #[max_len(MAX_SUB_ACCOUNTS)]
    pub sub_accounts: Vec<Pubkey>,
    pub rate: Rate,
    /// Annual platform fee, in 1e9 fixed-point.
    pub fee_percentage: u64,
    /// Receipt tokens escrowed against live withdrawal requests.
    ///
    /// Deliberately NOT derived from `vault_pending_shares.amount`, and not
    /// the counterpart of the balance this struct no longer tracks. The two
    /// quantities are different things that normally coincide: the escrow
    /// account holds every share sitting in it, this field holds only those a
    /// queued request will burn.
    ///
    /// Settlement burns exactly `request.shares` against this figure, never
    /// the account balance, so a share that reached the escrow by any other
    /// route could never leave again. It would stay in `supply` for good,
    /// inflating the TVL that prices the platform fee and eating `max_tvl`
    /// headroom -- which is what `reject_share_escrow` exists to prevent.
    ///
    /// So reading the account here would be wrong rather than merely
    /// redundant: a stray share would count as burnable with no request to
    /// burn it against, and the guard at the burn site would pass on it.
    pub pending_shares_to_burn: u64,
    pub fee: PlatformFee,
    /// Minimum shares that can be withdrawn in one request.
    pub min_withdrawal_shares: u64,
    /// Maximum TVL the vault can hold, in collateral decimals.
    pub max_tvl: u64,
    /// Ever-increasing counter tracking actions performed on the vault.
    pub sequence_number: u128,
    /// The bound async-deposit parking lot, or [`Pubkey::default`] for none.
    /// Move keeps this in the `parking_lot` dynamic field. Only the bound lot
    /// can forward parked deposits; direct deposits are unaffected.
    pub parking_lot: Pubkey,
    /// Size of the deposit allow list, Move's `deposit_user_list` dynamic
    /// field. The members are [`UserListEntry`] accounts at
    /// `[DEPOSIT_USER_SEED, vault, account]`, so the list is unbounded, as in
    /// Move and EVM; this is EVM's `_depositAllowListCount`. With no parking
    /// lot bound, zero means direct deposits are open to everyone (Move
    /// removes the field when the list empties). Once a lot is bound the
    /// meaning inverts: only members may still deposit directly, and everyone
    /// else must park. See [`Self::verify_deposit_allowed`].
    ///
    /// This list does NOT gate parked deposits. Who may park is the lot's own
    /// allow list, checked at park time, and that list starts empty and is
    /// the lot OPERATOR's rather than the vault admin's. So restricting
    /// direct deposits here and then binding a lot leaves the vault open to
    /// anyone through the lot until the lot's list is populated too.
    pub deposit_user_count: u64,
    /// Size of the withdrawal allow list, Move's `withdrawal_user_list`
    /// dynamic field; members are [`UserListEntry`] accounts at
    /// `[WITHDRAWAL_USER_SEED, vault, account]`. Zero means withdrawals are
    /// open to everyone. Gates both the owner and the receiver of a
    /// redemption, at request time and again at settlement.
    pub withdrawal_user_count: u64,
    /// Port of the `withdrawal_fee` dynamic field.
    pub withdrawal_fee: WithdrawalFee,
    /// Whether this vault's shares are a permissioned asset.
    ///
    /// Solana-only; Move's `Coin<R>` has no freeze or clawback to expose.
    /// Fixed at creation and never settable afterwards, because the token
    /// authorities it depends on are fixed at MINT creation: a mint with no
    /// freeze authority can never be given one (`MintCannotFreeze`), and an
    /// extension cannot be added to a live mint.
    ///
    /// True means the share mint named the vault PDA as its freeze authority,
    /// so [`crate::instructions::permissioned`] can freeze and thaw holders,
    /// and — where the mint also carries `PermanentDelegate` — seize from
    /// them. False is the ordinary vault: shares are freely transferable and
    /// the mint has no freeze authority at all.
    pub permissioned: bool,

    /// Space for fields a later upgrade adds, always zero until then.
    ///
    /// A vault is allocated at its maximum size and every save rewrites it
    /// from the start, so when a list shrinks the old bytes stay behind after
    /// the new end. A field appended after this struct would sit on those
    /// bytes, which an operator chooses, and would need the account to grow.
    /// A field carved from the front of this array instead, with the array
    /// shrunk by the same width, sits where every save so far has written
    /// zeros. So a new field must be one whose zero value is safe.
    pub _reserved: [u8; VAULT_RESERVED_LEN],
}

impl Vault {
    /// Signer seeds for CPIs where the vault PDA is the authority.
    pub fn signer_seeds<'a>(share_mint: &'a Pubkey, bump: &'a [u8; 1]) -> [&'a [u8]; 3] {
        [VAULT_SEED, share_mint.as_ref(), bump]
    }

    /// Fails unless this vault's shares are a permissioned asset.
    ///
    /// Every freeze, thaw and seizure goes through here. An ordinary vault
    /// has no freeze authority on its share mint, so the CPI would fail
    /// anyway — but with `MintCannotFreeze` from the token program rather
    /// than something an operator can act on.
    pub fn verify_permissioned(&self) -> Result<()> {
        require!(self.permissioned, EmberError::NotPermissioned);
        Ok(())
    }

    // === View functions ===

    /// Port of `vault::get_vault_tvl`.
    ///
    /// `total_shares` is Move's `coin::total_supply(&receipt_token_treasury_cap)`,
    /// which the caller reads off the receipt mint.
    pub fn get_vault_tvl(&self, total_shares: u64) -> Result<u64> {
        math::div(total_shares, self.rate.value)
    }

    /// Port of `vault::get_vault_tvl_u128`, and the TVL every max-TVL check
    /// reads. Widened so it cannot fail when TVL exceeds `u64::MAX`, which
    /// matters on fee accrual: that runs on every exit and locking it would
    /// lock funds.
    pub fn get_vault_tvl_u128(&self, total_shares: u64) -> Result<u128> {
        math::div_u128(total_shares, self.rate.value)
    }

    /// Port of `vault::calculate_shares_from_amount`.
    pub fn calculate_shares_from_amount(&self, amount: u64) -> Result<u64> {
        math::mul(amount, self.rate.value)
    }

    /// Ceil counterpart of [`Self::calculate_shares_from_amount`].
    ///
    /// Solana-only, backing `preview_withdraw`: the shares a caller must give
    /// up to receive `amount`. Rounds up so the quote never understates.
    pub fn calculate_shares_from_amount_ceil(&self, amount: u64) -> Result<u64> {
        math::mul_ceil(amount, self.rate.value)
    }

    /// Port of `vault::calculate_amount_from_shares` (ceil).
    ///
    /// Kept for the mint path, where the caller must supply *enough*
    /// collateral to buy the requested shares — flooring there would let a
    /// share be bought for one unit less than owed.
    pub fn calculate_amount_from_shares(&self, shares: u64) -> Result<u64> {
        math::div_ceil(shares, self.rate.value)
    }

    /// Port of `vault::calculate_amount_from_shares_floor`.
    ///
    /// Matches actual settlement rounding: `process_request` pays out with
    /// floor division, so any estimate reconciled against real settlement must
    /// floor too.
    pub fn calculate_amount_from_shares_floor(&self, shares: u64) -> Result<u64> {
        math::div(shares, self.rate.value)
    }

    /// As [`Self::calculate_amount_from_shares_floor`], keeping the full
    /// `u128` instead of narrowing.
    ///
    /// Settlement needs this: the narrowing form returns `Overflow` above
    /// `u64::MAX`, and it is evaluated before the skip decision, so one
    /// over-sized request at the head would abort every batch with no way to
    /// clear it. Same reasoning as [`Vault::get_vault_tvl_u128`].
    pub fn calculate_amount_from_shares_floor_u128(&self, shares: u64) -> Result<u128> {
        math::div_u128(shares, self.rate.value)
    }

    /// Largest collateral amount a deposit can take right now without hitting
    /// [`EmberError::MaxTvlReached`]. Solana-only, backs `max_deposit`.
    ///
    /// Exact. The deposit mints `floor(amount * rate / BASE)` shares, which
    /// must fit the share headroom `h` from [`Self::max_mint_shares`]; that
    /// holds exactly while `amount * rate < (h + 1) * BASE`. The supply cap is
    /// inside `h` already. Zero when `h` is: the only amounts left would mint
    /// zero shares, which `deposit_asset` rejects.
    pub fn max_deposit_amount(&self, total_shares: u64) -> Result<u64> {
        let rate = self.rate.value as u128;
        require!(rate > 0, EmberError::DivisionByZero);
        let headroom = self.max_mint_shares(total_shares)? as u128;
        if headroom == 0 {
            return Ok(0);
        }
        let max_amount = ((headroom + 1) * (math::BASE as u128) - 1) / rate;
        Ok(max_amount.min(u64::MAX as u128) as u64)
    }

    /// Largest share count `mint_shares` can mint right now without hitting
    /// [`EmberError::MaxTvlReached`]. Solana-only, backs `max_mint`.
    ///
    /// Exact: the check is `floor(supply * BASE / rate) <= max_tvl`, which
    /// holds exactly while `supply * BASE < (max_tvl + 1) * rate`. The largest
    /// such supply is `((max_tvl + 1) * rate - 1) / BASE`, capped at
    /// `u64::MAX`.
    pub fn max_mint_shares(&self, total_shares: u64) -> Result<u64> {
        // Guarded like `max_deposit_amount`: a zero rate makes `bound` zero,
        // and `0u128 - 1` panics under `overflow-checks` rather than giving
        // the quote path a typed error to return.
        require!(self.rate.value > 0, EmberError::DivisionByZero);
        let bound = ((self.max_tvl as u128) + 1) * (self.rate.value as u128);
        let max_supply = (bound - 1) / (math::BASE as u128);
        let max_supply = max_supply.min(u64::MAX as u128) as u64;
        Ok(max_supply.saturating_sub(total_shares))
    }

    /// Port of `vault::is_blacklisted`.
    pub fn is_blacklisted(&self, account: &Pubkey) -> bool {
        self.blacklisted.contains(account)
    }

    /// Port of `vault::verify_vault_not_paused`.
    pub fn verify_vault_not_paused(&self) -> Result<()> {
        require!(!self.paused, EmberError::VaultPaused);
        Ok(())
    }

    /// Port of `vault::verify_not_blacklisted`.
    pub fn verify_not_blacklisted(&self, account: &Pubkey) -> Result<()> {
        require!(
            !self.is_blacklisted(account),
            EmberError::BlacklistedAccount
        );
        Ok(())
    }

    /// Port of `vault::verify_not_sub_account`.
    pub fn verify_not_sub_account(&self, account: &Pubkey) -> Result<()> {
        require!(!self.sub_accounts.contains(account), EmberError::SubAccount);
        Ok(())
    }

    /// Port of `vault::enforce_deposit_gate`, the direct-deposit gate for
    /// `deposit_asset` / `mint_shares`.
    ///
    /// Two modes, as in Move:
    ///
    /// - **A parking lot is bound.** Direct deposits are closed. Only accounts
    ///   explicitly on `deposit_user_list` may still deposit directly;
    ///   everyone else must park ([`EmberError::UseParkingLot`]). An empty
    ///   list here means "nobody", not "everyone" — binding a lot is what
    ///   turns the vault async, so leaving the direct path open would defeat
    ///   it.
    /// - **No parking lot.** An empty list is open to everyone (Move removes
    ///   the dynamic field when the list empties); a non-empty one admits only
    ///   its members.
    ///
    /// `listed` is whether the depositor has a deposit-list entry.
    pub fn verify_deposit_allowed(&self, listed: bool) -> Result<()> {
        if self.parking_lot != Pubkey::default() {
            require!(listed, EmberError::UseParkingLot);
            return Ok(());
        }
        require!(
            self.deposit_list_admits(listed),
            EmberError::DepositNotAllowed
        );
        Ok(())
    }

    /// The deposit list on its own, ignoring any parking-lot binding: open
    /// while empty, members only otherwise. `listed` is whether the account
    /// has a deposit-list entry.
    pub fn deposit_list_admits(&self, listed: bool) -> bool {
        self.deposit_user_count == 0 || listed
    }

    /// Port of `vault::is_fee_exempt`.
    pub fn is_fee_exempt(&self, account: &Pubkey) -> bool {
        self.withdrawal_fee.fee_exempt.contains(account)
    }

    /// The fee branch of `vault::process_request`: the permanent and
    /// time-based fees on a payout of `gross`, as `(permanent, time_based)`.
    ///
    /// Both are taken from the same gross amount, not one after the other, as
    /// in Move and EVM. The time-based fee applies when the owner never
    /// deposited (`last_deposit == 0`), when the clock went backwards, or when
    /// the deposit is less than the threshold old. The setters keep the sum at
    /// or below [`MAX_WITHDRAWAL_FEE_PERCENTAGE`], so it never reaches `gross`.
    ///
    /// BOTH COMPONENTS FLOOR, deliberately. `math::mul` rounds down, so a fee
    /// below one unit is zero and a withdrawal split finely enough pays none.
    /// That is parity, not an oversight: `vault.move` uses `math::mul` (which
    /// has no ceil counterpart there at all) and EVM's `EmberVaultValidator`
    /// uses `FixedPointMath.mul`, which truncates. `mul_ceil` exists here but
    /// is reserved for share quoting, where rounding must favour the vault.
    /// Changing this would diverge from both references and alter fee
    /// economics, so it is a product decision rather than a fix.
    pub fn calculate_withdrawal_fees(
        &self,
        owner: &Pubkey,
        gross: u64,
        last_deposit: u64,
        current_time: u64,
    ) -> Result<(u64, u64)> {
        let fee = &self.withdrawal_fee;
        if self.is_fee_exempt(owner) {
            return Ok((0, 0));
        }
        let mut permanent = 0;
        if fee.permanent_fee_percentage > 0 {
            permanent = math::mul(gross, fee.permanent_fee_percentage)?;
        }
        let mut time_based = 0;
        if fee.time_based_fee_percentage > 0 && fee.time_based_fee_threshold > 0 {
            // Written as Move does to avoid overflowing `last_deposit + threshold`.
            if last_deposit == 0
                || current_time < last_deposit
                || fee.time_based_fee_threshold > current_time - last_deposit
            {
                time_based = math::mul(gross, fee.time_based_fee_percentage)?;
            }
        }
        Ok((permanent, time_based))
    }

    /// Port of `vault::is_withdrawal_allowed`. `listed` is whether the
    /// account has a withdrawal-list entry.
    pub fn is_withdrawal_allowed(&self, listed: bool) -> bool {
        self.withdrawal_user_count == 0 || listed
    }

    /// The `EWithdrawalNotAllowed` assert in `vault::redeem_shares`.
    pub fn verify_withdrawal_allowed(&self, listed: bool) -> Result<()> {
        require!(
            self.is_withdrawal_allowed(listed),
            EmberError::WithdrawalNotAllowed
        );
        Ok(())
    }

    // === Per-operation pause gates ===
    //
    // Move answers each of these with `vault.paused || df(<operation>)`: the
    // whole-vault bit the admin controls, OR the per-operation bit the
    // guardian controls. Either one pauses that operation, and clearing one
    // does not clear the other.

    /// Port of `vault::verify_deposits_not_paused`.
    /// Port of `vault::is_deposits_paused`.
    pub fn is_deposits_paused(&self) -> bool {
        self.paused || self.paused_deposits
    }

    pub fn verify_deposits_not_paused(&self) -> Result<()> {
        require!(
            !self.paused && !self.paused_deposits,
            EmberError::VaultPaused
        );
        Ok(())
    }

    /// Port of `vault::verify_withdrawals_not_paused`.
    pub fn verify_withdrawals_not_paused(&self) -> Result<()> {
        require!(
            !self.paused && !self.paused_withdrawals,
            EmberError::VaultPaused
        );
        Ok(())
    }

    /// Port of `vault::verify_privileged_operations_not_paused`.
    pub fn verify_privileged_operations_not_paused(&self) -> Result<()> {
        require!(
            !self.paused && !self.paused_privileged,
            EmberError::VaultPaused
        );
        Ok(())
    }

    /// Mutable handle on the flag `operation` names, or
    /// [`EmberError::InvalidPauseOperation`] for an unknown name. Port of the
    /// key selection in `vault::set_operation_paused_internal`.
    pub fn paused_flag_mut(&mut self, operation: &str) -> Result<&mut bool> {
        match operation {
            OP_DEPOSITS => Ok(&mut self.paused_deposits),
            OP_WITHDRAWALS => Ok(&mut self.paused_withdrawals),
            OP_PRIVILEGED => Ok(&mut self.paused_privileged),
            _ => Err(error!(EmberError::InvalidPauseOperation)),
        }
    }

    // === Internal ===

    /// Port of `vault::charge_accrued_platform_fees`.
    ///
    /// Fees are computed against TVL net of already-accrued fees, so the
    /// protocol does not re-tax the pending-fee portion each round. TVL is read
    /// as `u128` so this exit-path accrual cannot fail on an over-`u64` TVL,
    /// which would lock every withdrawal.
    ///
    /// The sequence number bumps only when an event is actually emitted, so
    /// every event consumes exactly one sequence number. A very short window
    /// can floor the fee to zero; that returns early, leaving no empty event
    /// for indexers to sift.
    ///
    /// THE CLOCK ALWAYS MOVES, and a window whose fee floors to zero is
    /// discarded. That is audit issue 1, and it is left as-is on all three
    /// chains deliberately — matching EVM `_chargeAccruedPlatformFees`
    /// ("Always advance lastChargedAt so the same elapsed period isn't priced
    /// again later") and `vault.move`.
    ///
    /// The loss is the floored-away fraction, strictly under one base unit per
    /// charge, and it cannot be farmed: the timestamp is fixed within a block,
    /// so a second charge in the same block sees no elapsed time and discards
    /// nothing. The ceiling is therefore one fraction per block, not per call
    /// — about $78 a year of USDC on Solana if someone paid to touch a vault
    /// in every slot, against transaction fees in the millions to do it. On a
    /// $50M vault at 0.25% a year the fee is 3.96 base units per MILLISECOND,
    /// so no window floors to zero at all and the finding cannot fire.
    ///
    /// Two fixes were built and withdrawn. Holding the clock banks the elapsed
    /// time and bills it at a later TVL — it charged 49,863,017 for one second
    /// in the test below. Carrying the sub-unit remainder is correct but costs
    /// a storage write on every deposit and withdrawal, which on EVM is ~2,900
    /// gas to recover $0.000001. Both tests guarding the banking behaviour are
    /// kept, because always-advancing has to keep satisfying them.
    ///
    /// Returns the `VaultPlatformFeeCharged` event for the caller to emit,
    /// rather than emitting it here. Events go out through `emit_cpi!`, which
    /// needs the instruction's `ctx`; returning the event keeps this method
    /// free of account plumbing and lets the unit tests inspect it. Callers
    /// must emit it immediately, so event order matches Move's.
    pub fn charge_accrued_platform_fees(
        &mut self,
        vault_key: Pubkey,
        total_shares: u64,
        current_time: u64,
    ) -> Result<Option<events::VaultPlatformFeeChargedEvent>> {
        let last_charged_at = self.fee.last_charged_at;

        if current_time == last_charged_at {
            return Ok(None);
        }

        let tvl = self.get_vault_tvl_u128(total_shares)?;
        let accrued = self.fee.accrued as u128;
        // Written as the Move conditional rather than `saturating_sub` to
        // keep the accrual body diffable against `vault.move`.
        #[allow(clippy::implicit_saturating_sub)]
        let tvl_for_fee_calc = if tvl > accrued { tvl - accrued } else { 0 };

        let fee_amount = common::compute_platform_fee_delta(
            tvl_for_fee_calc,
            self.fee_percentage,
            last_charged_at,
            current_time,
        )?;

        // Unconditional: the window is priced once, here, and never again.
        // A fee that floored to zero is given up rather than banked.
        self.fee.last_charged_at = current_time;

        if fee_amount == 0 {
            return Ok(None);
        }

        // Saturating (audit L-2): accrual runs first on every exit path, so
        // failing on this add would lock the vault outright.
        let previously_accrued = self.fee.accrued;
        self.fee.accrued = math::saturating_add_u64(previously_accrued, fee_amount);
        // What the ledger actually took, which is less than `fee_amount` when
        // the add saturated. Reporting `fee_amount` there overstates the
        // charge by the clamped remainder.
        let charged = self.fee.accrued - previously_accrued;
        if charged == 0 {
            return Ok(None);
        }
        self.sequence_number += 1;

        Ok(Some(events::VaultPlatformFeeChargedEvent {
            vault_id: vault_key,
            fee_amount: charged,
            total_fee_accrued: self.fee.accrued,
            last_charged_at: self.fee.last_charged_at,
            sequence_number: self.sequence_number,
        }))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    const BASE: u64 = 1_000_000_000;

    fn request(seq: u128, shares: u64) -> WithdrawalRequest {
        WithdrawalRequest {
            owner: Pubkey::new_unique(),
            receiver: Pubkey::new_unique(),
            shares,
            estimated_withdraw_amount: shares,
            timestamp: seq as u64 * 1000,
            sequence_number: seq,
        }
    }

    fn queue() -> WithdrawalQueue {
        let mut q = WithdrawalQueue {
            bump: 0,
            vault: Pubkey::default(),
            head: 0,
            tail: 0,
        };
        q.initialize(Pubkey::new_unique(), 1);
        q
    }

    /// A vault with roles and mints set to fresh keys. Shared with other
    /// modules' tests.
    pub(crate) fn vault(rate: u64, fee_percentage: u64) -> Vault {
        Vault {
            bump: 1,
            name: "test".to_string(),
            admin: Pubkey::new_unique(),
            operator: Pubkey::new_unique(),
            rate_manager: Pubkey::default(),
            collateral_mint: Pubkey::new_unique(),
            share_mint: Pubkey::new_unique(),
            blacklisted: vec![],
            paused: false,
            paused_deposits: false,
            paused_withdrawals: false,
            paused_privileged: false,
            sub_accounts: vec![],
            rate: Rate {
                value: rate,
                max_rate_change_per_update: BASE / 10,
                rate_update_interval: 3_600_000,
                last_updated_at: 0,
            },
            fee_percentage,
            pending_shares_to_burn: 0,
            fee: PlatformFee {
                accrued: 0,
                last_charged_at: 0,
            },
            min_withdrawal_shares: 1,
            max_tvl: u64::MAX,
            sequence_number: 0,
            parking_lot: Pubkey::default(),
            deposit_user_count: 0,
            withdrawal_user_count: 0,
            withdrawal_fee: WithdrawalFee::default(),
            permissioned: false,
            _reserved: [0; VAULT_RESERVED_LEN],
        }
    }

    // === reserved space ===

    fn encode(v: &Vault) -> Vec<u8> {
        let mut buf = Vec::new();
        v.serialize(&mut buf).unwrap();
        buf
    }

    fn full_vault() -> Vault {
        let mut v = vault(BASE, 0);
        v.name = "n".repeat(MAX_NAME_LEN);
        v.blacklisted = (0..MAX_BLACKLISTED).map(|_| Pubkey::new_unique()).collect();
        v.sub_accounts = (0..MAX_SUB_ACCOUNTS)
            .map(|_| Pubkey::new_unique())
            .collect();
        v.withdrawal_fee.fee_exempt = (0..MAX_FEE_EXEMPT).map(|_| Pubkey::new_unique()).collect();
        v
    }

    #[test]
    fn a_full_vault_fills_its_account_reserve_included() {
        let encoded = encode(&full_vault());
        assert_eq!(encoded.len(), Vault::INIT_SPACE);
        assert!(encoded[encoded.len() - VAULT_RESERVED_LEN..]
            .iter()
            .all(|b| *b == 0));
    }

    #[test]
    fn the_reserve_reads_zero_after_lists_shrink_over_old_bytes() {
        let mut data = encode(&full_vault());
        let mut shrunk = full_vault();
        shrunk.name = "x".to_string();
        shrunk.blacklisted.truncate(1);
        shrunk.sub_accounts.clear();
        shrunk.withdrawal_fee.fee_exempt.truncate(3);
        let encoded = encode(&shrunk);
        data[..encoded.len()].copy_from_slice(&encoded);
        let read = Vault::deserialize(&mut &data[..]).unwrap();
        assert_eq!(read._reserved, [0; VAULT_RESERVED_LEN]);
    }

    // === queue.move parity ===

    #[test]
    fn the_per_owner_request_cap_is_what_max_redeem_must_respect() {
        // quote.rs returns 0 once an owner is at the cap, because
        // redeem_shares refuses the next request. Pin the cap the two agree
        // on; the quote reads the same constant.
        let mut account = VaultAccount {
            bump: 1,
            vault: Pubkey::new_unique(),
            owner: Pubkey::new_unique(),
            last_deposit_ts: 0,
            total_pending_withdrawal_shares: 0,
            pending_withdrawal_requests: vec![],
            cancel_withdraw_request: vec![],
            next_request_nonce: 0,
            next_park_nonce: 0,
        };
        assert!(account.pending_withdrawal_requests.len() < MAX_PENDING_REQUESTS_PER_ACCOUNT);
        for i in 0..MAX_PENDING_REQUESTS_PER_ACCOUNT {
            account
                .pending_withdrawal_requests
                .push(request(i as u128, 1));
        }
        assert_eq!(
            account.pending_withdrawal_requests.len(),
            MAX_PENDING_REQUESTS_PER_ACCOUNT,
            "redeem_shares rejects beyond this, so a quote above it would revert"
        );
    }

    #[test]
    fn a_payout_above_u64_max_is_reported_rather_than_failing() {
        // Settlement evaluates the payout BEFORE deciding to skip, so a
        // narrowing `div` here would abort the whole batch and leave the
        // request at the FIFO head with no way to clear it — not even the
        // owner cancelling, which is only read further down. The u128 form
        // lets settlement see the overflow and route it to the skip path,
        // which returns the shares.
        let v = vault(MIN_RATE, 0); // lowest rate => highest payout per share
        let shares = u64::MAX;

        let wide = v.calculate_amount_from_shares_floor_u128(shares).unwrap();
        assert!(
            wide > u64::MAX as u128,
            "expected the payout to overflow u64"
        );
        assert_eq!(
            u64::try_from(wide).unwrap_or(0),
            0,
            "settlement sees 0 => skip"
        );

        // The narrowing form is what would have aborted the batch.
        assert!(v.calculate_amount_from_shares_floor(shares).is_err());

        // A payout that does fit is unchanged by the u128 path.
        let ok = vault(DEFAULT_RATE, 0);
        assert_eq!(
            ok.calculate_amount_from_shares_floor_u128(1_000).unwrap(),
            ok.calculate_amount_from_shares_floor(1_000).unwrap() as u128
        );
    }

    #[test]
    fn queue_hands_out_indices_in_fifo_order() {
        let mut q = queue();
        for i in 0..3u64 {
            assert_eq!(q.enqueue(), i);
        }
        assert_eq!(q.len(), 3);
        for i in 0..3u64 {
            // The head is the index settlement checks the next request account
            // against, and dequeue hands back that same index.
            assert_eq!(q.head(), i);
            assert_eq!(q.dequeue().unwrap(), i);
        }
        assert!(q.is_empty());
    }

    #[test]
    fn draining_resets_head_and_tail_to_zero() {
        // queue.move does this explicitly. Index reuse is safe: an index only
        // has to be unique among requests still queued, and a drained queue
        // has none.
        let mut q = queue();
        q.enqueue();
        q.enqueue();
        q.dequeue().unwrap();
        assert_eq!(q.head(), 1);
        q.dequeue().unwrap();
        assert_eq!(q.head(), 0);
        assert_eq!(q.tail, 0);
        assert_eq!(q.enqueue(), 0);
    }

    #[test]
    fn queue_has_no_capacity_limit() {
        // The ring buffer stopped at 64. Requests are separate accounts now,
        // so the queue grows without bound, as Move's Table does.
        let mut q = queue();
        for i in 0..10_000u64 {
            assert_eq!(q.enqueue(), i);
        }
        assert_eq!(q.len(), 10_000);
        assert_eq!(q.dequeue().unwrap(), 0);
        assert_eq!(q.head(), 1);
    }

    #[test]
    fn dequeue_on_an_empty_queue_fails() {
        let mut q = queue();
        assert!(q.dequeue().is_err());
        q.enqueue();
        q.dequeue().unwrap();
        assert!(q.dequeue().is_err());
    }

    #[test]
    fn the_queue_header_is_small_and_fixed_size() {
        // The old ring buffer was 6,716 bytes, all of it loaded onto the 32 KB
        // heap by every redeem and settlement. Pinned exactly, because clients
        // decode these layouts (e.g. `queue_index` to find the queue head).
        // discriminator + bump + vault + head + tail
        assert_eq!(8 + WithdrawalQueue::INIT_SPACE, 8 + 1 + 32 + 8 + 8);
        // discriminator + bump + vault + nonce + queue_index + 104-byte request
        assert_eq!(
            8 + WithdrawalRequestAccount::INIT_SPACE,
            8 + 1 + 32 + 8 + 8 + 104
        );
    }

    // === vault conversion helpers ===

    #[test]
    fn share_and_amount_conversions_round_the_right_way() {
        // rate 2e9 = 200%: one unit of collateral buys two shares.
        let v = vault(2 * BASE, 0);
        assert_eq!(v.calculate_shares_from_amount(100).unwrap(), 200);
        // Buying 3 shares costs 1.5 -> the mint path ceils so a share is never
        // sold a unit short.
        assert_eq!(v.calculate_amount_from_shares(3).unwrap(), 2);
        // Settlement floors, so the redeem estimate must floor to match.
        assert_eq!(v.calculate_amount_from_shares_floor(3).unwrap(), 1);
    }

    #[test]
    fn preview_withdraw_rounds_up_where_convert_to_shares_rounds_down() {
        // rate 2e9 = 200%: one unit of collateral is two shares.
        let v = vault(2 * BASE, 0);
        // Exact multiples agree.
        assert_eq!(v.calculate_shares_from_amount(100).unwrap(), 200);
        assert_eq!(v.calculate_shares_from_amount_ceil(100).unwrap(), 200);

        // An awkward rate makes the two directions differ by the rounding
        // unit, and ceil must be the larger — a withdraw quote that rounded
        // down would understate what the caller gives up.
        let v = vault(3 * BASE / 7, 0);
        for assets in [1u64, 2, 3, 7, 13, 9_999] {
            let down = v.calculate_shares_from_amount(assets).unwrap();
            let up = v.calculate_shares_from_amount_ceil(assets).unwrap();
            assert!(up >= down, "assets={assets}");
            assert!(up - down <= 1, "assets={assets}");
        }
    }

    #[test]
    fn tvl_is_shares_over_rate() {
        let v = vault(2 * BASE, 0);
        assert_eq!(v.get_vault_tvl(200).unwrap(), 100);
        assert_eq!(v.get_vault_tvl_u128(200).unwrap(), 100);
        // 201 shares is 100.5, and TVL floors, as it does in `vault.move`.
        assert_eq!(v.get_vault_tvl_u128(201).unwrap(), 100);
    }

    // === quote limits ===

    /// The max-TVL check `deposit_asset` and `mint_shares` run after minting.
    fn passes_tvl_check(v: &Vault, supply_after: u64) -> bool {
        v.get_vault_tvl_u128(supply_after).unwrap() <= v.max_tvl as u128
    }

    #[test]
    fn max_deposit_is_the_headroom_under_max_tvl() {
        let mut v = vault(2 * BASE, 0);
        v.max_tvl = 1_000;
        // 200 shares at rate 2 is a TVL of 100, leaving 900.
        assert_eq!(v.max_deposit_amount(200).unwrap(), 900);
        // Full, and over full after a rate drop: zero, not an underflow.
        assert_eq!(v.max_deposit_amount(2_000).unwrap(), 0);
        assert_eq!(v.max_deposit_amount(5_000).unwrap(), 0);
    }

    #[test]
    fn max_mint_is_the_share_headroom_under_max_tvl() {
        let mut v = vault(2 * BASE, 0);
        v.max_tvl = 1_000;
        // TVL floors, as in `vault.move`, so supply 2_001 is a TVL of
        // 1_000.5 that reads as 1_000 and still fits. 2_002 is 1_001 and does
        // not.
        assert_eq!(v.max_mint_shares(200).unwrap(), 1_801);
        assert_eq!(v.max_mint_shares(2_000).unwrap(), 1);
        assert_eq!(v.max_mint_shares(2_001).unwrap(), 0);
        assert_eq!(v.max_mint_shares(5_000).unwrap(), 0);
    }

    #[test]
    fn quoted_maximums_return_an_error_at_a_zero_rate() {
        // A zero rate makes `max_mint_shares`' bound zero, and `0u128 - 1`
        // panics under `overflow-checks` instead of returning. The quote path
        // has to hand back a typed error, so both maximums guard. Called
        // directly because each has its own guard: going through
        // `max_deposit_amount` alone would still pass with
        // `max_mint_shares`' removed.
        let mut v = vault(0, 0);
        v.max_tvl = 1_000;
        let code = |e: anchor_lang::error::Error| match e {
            anchor_lang::error::Error::AnchorError(a) => a.error_code_number,
            other => panic!("expected an AnchorError, got {other:?}"),
        };
        let division_by_zero = EmberError::DivisionByZero as u32 + 6_000;
        assert_eq!(code(v.max_mint_shares(0).unwrap_err()), division_by_zero);
        assert_eq!(code(v.max_deposit_amount(0).unwrap_err()), division_by_zero);
    }

    #[test]
    fn quoted_maximums_never_exceed_what_the_tvl_check_allows() {
        // Awkward rates make every conversion round. Whatever the max quotes
        // say must actually go through.
        for rate in [
            BASE,
            3 * BASE / 7,
            13 * BASE / 11,
            999_999_999,
            1_000_000_001,
        ] {
            for supply in [0u64, 1, 7, 333, 9_999] {
                let mut v = vault(rate, 0);
                v.max_tvl = 10_007;

                if !passes_tvl_check(&v, supply) {
                    // Already over the cap: nothing can be deposited.
                    assert_eq!(v.max_deposit_amount(supply).unwrap(), 0);
                    assert_eq!(v.max_mint_shares(supply).unwrap(), 0);
                    continue;
                }

                let amount = v.max_deposit_amount(supply).unwrap();
                let minted = v.calculate_shares_from_amount(amount).unwrap();
                assert!(
                    passes_tvl_check(&v, supply + minted),
                    "deposit rate={rate} supply={supply}"
                );

                // And it is the true maximum: one more unit mints too much.
                let more = v.calculate_shares_from_amount(amount + 1).unwrap();
                assert!(
                    !passes_tvl_check(&v, supply + more),
                    "deposit+1 rate={rate} supply={supply}"
                );

                let shares = v.max_mint_shares(supply).unwrap();
                assert!(
                    passes_tvl_check(&v, supply + shares),
                    "mint rate={rate} supply={supply}"
                );
                // And it is the true maximum: one more share fails.
                assert!(
                    !passes_tvl_check(&v, supply + shares + 1),
                    "mint+1 rate={rate} supply={supply}"
                );
            }
        }
    }

    #[test]
    fn max_deposit_cannot_overflow_the_share_supply() {
        // Unlimited TVL at a high rate: the u64 supply is the binding limit.
        let mut v = vault(4 * BASE, 0);
        v.max_tvl = u64::MAX;
        let amount = v.max_deposit_amount(0).unwrap();
        assert!(v.calculate_shares_from_amount(amount).is_ok());
        assert_eq!(v.max_mint_shares(0).unwrap(), u64::MAX);
    }

    // === fee accrual sequencing ===

    #[test]
    fn a_zero_fee_percentage_only_advances_the_clock() {
        let mut v = vault(BASE, 0);
        let event = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), 1_000_000, 50_000)
            .unwrap();
        assert!(event.is_none());
        assert_eq!(v.fee.last_charged_at, 50_000);
        assert_eq!(v.fee.accrued, 0);
        // No event emitted, so no sequence number consumed.
        assert_eq!(v.sequence_number, 0);
    }

    #[test]
    fn no_elapsed_time_is_a_no_op() {
        let mut v = vault(BASE, BASE / 10);
        v.fee.last_charged_at = 7_777;
        let event = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), 1_000_000, 7_777)
            .unwrap();
        assert!(event.is_none());
        assert_eq!(v.fee.accrued, 0);
        assert_eq!(v.sequence_number, 0);
    }

    #[test]
    fn a_fee_that_floors_to_zero_moves_the_clock_and_gives_up_its_value() {
        // Audit issue 1, kept: the window is discarded rather than carried.
        // No event, so indexers see no stream of empty charges, and no
        // sequence number is consumed. The clock still moves, which is what
        // keeps the window from being repriced against a later balance.
        let mut v = vault(BASE, BASE / 10);
        let event = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), 1_000, 1)
            .unwrap();
        assert!(event.is_none());
        assert_eq!(v.fee.accrued, 0);
        assert_eq!(v.fee.last_charged_at, 1);
        assert_eq!(v.sequence_number, 0);
    }

    #[test]
    fn a_dormant_window_is_not_repriced_against_a_later_balance() {
        // Holding the clock through windows that floor to zero banks the
        // elapsed time and bills it at whatever TVL arrives later. Advancing
        // it unconditionally prices each window on its own balance, at the
        // cost of the floored-away fraction.
        let vault_key = Pubkey::new_unique();
        let half_year = 182 * 24 * 60 * 60 * 1000u64;

        let mut v = vault(BASE, BASE / 10);
        // Six months at dust: far below one base unit of fee.
        assert!(v
            .charge_accrued_platform_fees(vault_key, 10, half_year)
            .unwrap()
            .is_none());

        // Then a large deposit, and a moment later an exit path charges.
        let event = v
            .charge_accrued_platform_fees(vault_key, 1_000_000_000, half_year + 1_000)
            .unwrap();
        let charged = event.map(|e| e.fee_amount).unwrap_or(0);

        // A second of the new balance at 10% a year is ~3 units. Six months of
        // it would be ~50_000_000.
        assert!(
            charged < 1_000,
            "billed {charged} for one second, so the dormant window was repriced"
        );
    }

    #[test]
    fn an_empty_vault_does_not_bank_the_time_it_sat_empty() {
        // `create_vault` used to leave `last_charged_at` at zero, and holding
        // the clock through a zero-TVL accrual meant the first real one billed
        // from the Unix epoch. At 10% a year that is several times the whole
        // vault.
        let vault_key = Pubkey::new_unique();
        let mut v = vault(BASE, BASE / 10);
        let now = 1_760_000_000_000u64; // ms, roughly today

        // Nothing deposited yet: the clock moves, nothing is charged.
        assert!(v
            .charge_accrued_platform_fees(vault_key, 0, now)
            .unwrap()
            .is_none());
        assert_eq!(v.fee.last_charged_at, now);

        // An hour later, with a real balance, one hour is billed - not 56 years.
        let hour = 60 * 60 * 1000;
        let event = v
            .charge_accrued_platform_fees(vault_key, 1_000_000_000, now + hour)
            .unwrap()
            .expect("an hour on a real balance charges");
        let one_year = 365 * 24 * hour;
        let yearly = 100_000_000u64; // 10% of a 1e9 TVL
        assert!(
            event.fee_amount <= yearly * 2 / (one_year / hour),
            "billed {} for one hour",
            event.fee_amount
        );
    }

    #[test]
    fn repeated_short_windows_give_up_their_fee() {
        // Audit issue 1, accepted rather than fixed, and pinned here so the
        // behaviour is a decision rather than a surprise: a vault touched
        // often enough that no single gap rounds up to one base unit charges
        // nothing at all, because every call moves the clock past the time it
        // failed to bill for.
        //
        // The loss is bounded by one base unit per CHARGE, and a charge only
        // discards anything when the clock has moved, so in practice it is one
        // fraction per block. What makes it acceptable is the scale at which
        // it can fire at all: this needs a TVL so low that a whole hour of fee
        // is under one base unit. At $50M and 0.25% a year the fee is 3.96
        // base units per millisecond and no window floors to zero.
        let one_year_ms = 365 * 24 * 60 * 60 * 1000u64;
        let vault_key = Pubkey::new_unique();

        // TVL small enough that one hour of fee floors to zero: 1_000 at 10%
        // a year is 100 a year, which is 0.0114 an hour.
        const SHARES: u64 = 1_000;
        let step = 60 * 60 * 1000u64;

        let mut drip = vault(BASE, BASE / 10);
        let mut charged = 0u64;
        let mut t = step;
        while t <= one_year_ms {
            if let Some(e) = drip
                .charge_accrued_platform_fees(vault_key, SHARES, t)
                .unwrap()
            {
                charged += e.fee_amount;
            }
            t += step;
        }
        assert_eq!(
            charged, 0,
            "a year of hourly touches charged {charged}; issue 1 is accepted,              so this should still be zero"
        );

        // The same year in one window does charge, which is the whole of the
        // finding: the fee is real, it is the flooring that discards it.
        let mut once = vault(BASE, BASE / 10);
        let expected = once
            .charge_accrued_platform_fees(vault_key, SHARES, one_year_ms)
            .unwrap()
            .expect("one window charges")
            .fee_amount;
        assert!(expected > 0);
    }

    #[test]
    fn a_saturated_ledger_reports_only_what_it_took() {
        // The add clamps, so the event must report the clamped delta rather
        // than the fee it wanted to charge.
        let mut v = vault(BASE / 2, BASE / 10);
        v.fee.accrued = u64::MAX - 10;
        let event = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), u64::MAX, 365 * 86_400_000)
            .unwrap()
            .expect("a clamped-but-non-zero charge still emits");
        assert_eq!(v.fee.accrued, u64::MAX);
        assert_eq!(event.fee_amount, 10, "reported more than the ledger took");
        assert_eq!(event.total_fee_accrued, u64::MAX);
    }

    #[test]
    fn a_fully_saturated_ledger_emits_nothing() {
        let mut v = vault(BASE / 2, BASE / 10);
        v.fee.accrued = u64::MAX;
        let event = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), u64::MAX, 365 * 86_400_000)
            .unwrap();
        assert!(event.is_none(), "nothing was taken, so nothing to report");
        assert_eq!(v.sequence_number, 0);
    }

    #[test]
    fn a_real_accrual_consumes_exactly_one_sequence_number() {
        let one_year_ms = 365 * 24 * 60 * 60 * 1000u64;
        let mut v = vault(BASE, BASE / 10);
        let vault_key = Pubkey::new_unique();
        // rate 1e9 means TVL == shares.
        let event = v
            .charge_accrued_platform_fees(vault_key, 1_000_000, one_year_ms)
            .unwrap()
            .expect("a non-zero fee returns its event");
        assert_eq!(v.fee.accrued, 100_000);
        assert_eq!(v.fee.last_charged_at, one_year_ms);
        assert_eq!(v.sequence_number, 1);
        // The returned event carries the post-accrual state and the one
        // sequence number it consumed.
        assert_eq!(event.vault_id, vault_key);
        assert_eq!(event.fee_amount, 100_000);
        assert_eq!(event.total_fee_accrued, 100_000);
        assert_eq!(event.last_charged_at, one_year_ms);
        assert_eq!(event.sequence_number, 1);
    }

    #[test]
    fn accrual_is_net_of_fees_already_accrued() {
        // The protocol must not re-tax the pending-fee slice of TVL.
        let one_year_ms = 365 * 24 * 60 * 60 * 1000u64;
        let mut v = vault(BASE, BASE / 10);
        v.fee.accrued = 500_000;

        let mut baseline = vault(BASE, BASE / 10);
        let _ = baseline
            .charge_accrued_platform_fees(Pubkey::new_unique(), 1_000_000, one_year_ms)
            .unwrap();

        let _ = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), 1_000_000, one_year_ms)
            .unwrap();
        let charged = v.fee.accrued - 500_000;
        // TVL net of the 500k already accrued is half, so the new charge is
        // half the baseline.
        assert_eq!(charged, baseline.fee.accrued / 2);
    }

    // === pause and membership gates ===

    #[test]
    fn the_global_pause_bit_gates_all_three_operations() {
        let mut v = vault(BASE, 0);
        assert!(v.verify_deposits_not_paused().is_ok());
        v.paused = true;
        assert!(v.verify_vault_not_paused().is_err());
        assert!(v.verify_deposits_not_paused().is_err());
        assert!(v.verify_withdrawals_not_paused().is_err());
        assert!(v.verify_privileged_operations_not_paused().is_err());
    }

    #[test]
    fn each_operation_pauses_independently() {
        let mut v = vault(BASE, 0);

        *v.paused_flag_mut(OP_DEPOSITS).unwrap() = true;
        assert!(v.verify_deposits_not_paused().is_err());
        assert!(v.verify_withdrawals_not_paused().is_ok());
        assert!(v.verify_privileged_operations_not_paused().is_ok());

        *v.paused_flag_mut(OP_WITHDRAWALS).unwrap() = true;
        assert!(v.verify_withdrawals_not_paused().is_err());
        assert!(v.verify_privileged_operations_not_paused().is_ok());

        *v.paused_flag_mut(OP_PRIVILEGED).unwrap() = true;
        assert!(v.verify_privileged_operations_not_paused().is_err());
    }

    #[test]
    fn the_whole_vault_bit_and_the_per_operation_bit_are_independent() {
        // Move ORs the two, so clearing one must not clear the other.
        let mut v = vault(BASE, 0);
        v.paused = true;
        *v.paused_flag_mut(OP_DEPOSITS).unwrap() = true;

        v.paused = false;
        assert!(
            v.verify_deposits_not_paused().is_err(),
            "per-op bit still set"
        );
        assert!(v.verify_withdrawals_not_paused().is_ok());

        *v.paused_flag_mut(OP_DEPOSITS).unwrap() = false;
        assert!(v.verify_deposits_not_paused().is_ok());
    }

    #[test]
    fn an_unknown_pause_operation_is_rejected() {
        let mut v = vault(BASE, 0);
        assert!(v.paused_flag_mut("deposit").is_err());
        assert!(v.paused_flag_mut("").is_err());
        assert!(v.paused_flag_mut("privileged").is_err());
        // The three Move spells exactly.
        assert!(v.paused_flag_mut(OP_DEPOSITS).is_ok());
        assert!(v.paused_flag_mut(OP_WITHDRAWALS).is_ok());
        assert!(v.paused_flag_mut(OP_PRIVILEGED).is_ok());
    }

    #[test]
    fn blacklist_and_sub_account_gates() {
        let mut v = vault(BASE, 0);
        let bad = Pubkey::new_unique();
        let sub = Pubkey::new_unique();
        let ok = Pubkey::new_unique();
        v.blacklisted.push(bad);
        v.sub_accounts.push(sub);

        assert!(v.is_blacklisted(&bad));
        assert!(v.verify_not_blacklisted(&bad).is_err());
        assert!(v.verify_not_blacklisted(&ok).is_ok());
        assert!(v.verify_not_sub_account(&sub).is_err());
        assert!(v.verify_not_sub_account(&ok).is_ok());
    }

    #[test]
    fn accrued_fee_saturates_instead_of_failing() {
        // TVL of 2 * u64::MAX (rate 0.5), so the uncharged TVL stays large even
        // with an almost-full ledger, and a year's fee overflows the add.
        let mut v = vault(BASE / 2, BASE / 10);
        v.fee.accrued = u64::MAX - 1;
        let event = v
            .charge_accrued_platform_fees(Pubkey::new_unique(), u64::MAX, 365 * 86_400_000)
            .unwrap();
        assert!(event.is_some());
        assert_eq!(v.fee.accrued, u64::MAX);
    }

    fn finished_lot() -> DepositParkingLot {
        DepositParkingLot {
            bump: 1,
            vault: Pubkey::new_unique(),
            operator: Pubkey::new_unique(),
            deposits_paused: false,
            cancellations_paused: false,
            sequence_number: 9,
            queue_start_index: 9,
            total_pending_assets: 0,
            total_claimable_assets: 0,
            deposit_allow_list_count: 0,
        }
    }

    #[test]
    fn a_finished_lot_is_one_that_owes_and_holds_nothing() {
        assert!(finished_lot().is_finished());
    }

    #[test]
    fn every_loose_end_keeps_a_lot_open() {
        // Closing frees the address for a new lot at the same seeds, so each
        // of these would either strand money or carry state across.
        let undrained = DepositParkingLot {
            queue_start_index: 8,
            ..finished_lot()
        };
        assert!(!undrained.is_finished(), "a request is still queued");

        let owing = DepositParkingLot {
            total_pending_assets: 1,
            ..finished_lot()
        };
        assert!(!owing.is_finished(), "collateral is still escrowed");

        let claimable = DepositParkingLot {
            total_claimable_assets: 1,
            ..finished_lot()
        };
        assert!(!claimable.is_finished(), "a refund is still unclaimed");

        // Not about money: the entries are PDAs of the lot's own address, so a
        // recreated lot would derive to them again and inherit the list.
        let listed = DepositParkingLot {
            deposit_allow_list_count: 1,
            ..finished_lot()
        };
        assert!(
            !listed.is_finished(),
            "allow-list entries would be inherited"
        );

        // A donated balance is NOT a loose end: anyone can transfer into the
        // escrow, and refusing to close over one base unit would hand a
        // griefer the only way to rebuild a lot. `close_parking_lot` sweeps it.
        assert!(
            finished_lot().is_finished(),
            "a donation is not a liability"
        );
    }

    #[test]
    fn protocol_config_is_the_size_its_decoder_expects() {
        // `scripts/common.ts` decodes this account by hand-written byte
        // offsets, so a field added or removed here silently mis-reads every
        // field after it. 8 discriminator + 1 bump + 3 pubkeys + 1 bool + 1
        // pubkey + 6 u64.
        assert_eq!(
            8 + ProtocolConfig::INIT_SPACE,
            186,
            "ProtocolConfig changed size; update decodeProtocolConfig too"
        );
    }

    #[test]
    fn deposit_user_list_gate() {
        let mut v = vault(BASE, 0);

        // Empty list: open to everyone.
        assert!(v.verify_deposit_allowed(false).is_ok());

        v.deposit_user_count = 1;
        assert!(v.verify_deposit_allowed(true).is_ok());
        assert!(v.verify_deposit_allowed(false).is_err());

        // Emptying the list reopens it, while no lot is bound.
        v.deposit_user_count = 0;
        assert!(v.verify_deposit_allowed(false).is_ok());
    }

    /// Move's `enforce_deposit_gate`: binding a lot closes the direct path to
    /// everyone who is not explicitly listed, and an empty list then means
    /// "nobody" rather than "everyone".
    #[test]
    fn binding_a_parking_lot_closes_direct_deposits() {
        let mut v = vault(BASE, 0);

        v.parking_lot = Pubkey::new_unique();

        // Empty list + bound lot: nobody may deposit directly.
        assert!(v.verify_deposit_allowed(false).is_err());

        // Only explicit listees keep the direct path.
        v.deposit_user_count = 1;
        assert!(v.verify_deposit_allowed(true).is_ok());
        assert!(v.verify_deposit_allowed(false).is_err());

        // The list on its own, as the parking-lot forward reads it, ignores
        // the binding: open while empty.
        v.deposit_user_count = 0;
        assert!(v.deposit_list_admits(false));
        v.deposit_user_count = 1;
        assert!(!v.deposit_list_admits(false));
        assert!(v.deposit_list_admits(true));

        // Unbinding restores the open-deposit meaning of an empty list.
        v.parking_lot = Pubkey::default();
        v.deposit_user_count = 0;
        assert!(v.verify_deposit_allowed(false).is_ok());
    }

    #[test]
    fn withdrawal_user_list_gate() {
        let mut v = vault(BASE, 0);

        // Empty list: open to everyone.
        assert!(v.is_withdrawal_allowed(false));
        assert!(v.verify_withdrawal_allowed(false).is_ok());

        v.withdrawal_user_count = 1;
        assert!(v.is_withdrawal_allowed(true));
        assert!(!v.is_withdrawal_allowed(false));
        assert!(v.verify_withdrawal_allowed(false).is_err());

        // Independent of the deposit list.
        assert!(v.verify_deposit_allowed(false).is_ok());

        v.withdrawal_user_count = 0;
        assert!(v.is_withdrawal_allowed(false));
    }

    #[test]
    fn vault_account_clear_matches_table_removal() {
        let mut a = VaultAccount {
            bump: 1,
            vault: Pubkey::new_unique(),
            owner: Pubkey::new_unique(),
            last_deposit_ts: 9,
            total_pending_withdrawal_shares: 50,
            pending_withdrawal_requests: vec![request(1, 50)],
            cancel_withdraw_request: vec![1],
            next_request_nonce: 7,
            next_park_nonce: 4,
        };
        assert!(!a.is_empty());
        a.clear();
        assert!(a.is_empty());
        // Identity fields survive so the PDA can be reused on the next request.
        assert_ne!(a.vault, Pubkey::default());
        // So do both nonces: resetting either would reuse request addresses.
        assert_eq!(a.next_request_nonce, 7);
        assert_eq!(a.next_park_nonce, 4);
        // And the deposit clock, which Move keeps in a separate table.
        assert_eq!(a.last_deposit_ts, 9);
    }

    #[test]
    fn last_deposit_ts_sits_at_its_fixed_offset() {
        let a = VaultAccount {
            bump: 1,
            vault: Pubkey::new_unique(),
            owner: Pubkey::new_unique(),
            last_deposit_ts: 0x0102_0304_0506_0708,
            total_pending_withdrawal_shares: 50,
            pending_withdrawal_requests: vec![request(1, 50)],
            cancel_withdraw_request: vec![1],
            next_request_nonce: 7,
            next_park_nonce: 0,
        };
        let mut data = Vec::new();
        a.try_serialize(&mut data).unwrap();
        let at = VaultAccount::LAST_DEPOSIT_TS_OFFSET;
        assert_eq!(
            u64::from_le_bytes(data[at..at + 8].try_into().unwrap()),
            a.last_deposit_ts
        );
    }

    #[test]
    fn vault_fits_a_cpi_created_account() {
        // System program `create_account` via CPI caps the size at 10 KiB.
        // Both sides are constants, so this is checked at compile time.
        const _: () = assert!(8 + Vault::INIT_SPACE <= 10_240);
    }

    #[test]
    fn withdrawal_fees() {
        const DAY: u64 = 86_400_000;
        let mut v = vault(BASE, 0);
        let owner = Pubkey::new_unique();
        let now = 10 * DAY;

        // No fee configured.
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, now - DAY, now)
                .unwrap(),
            (0, 0)
        );

        v.withdrawal_fee.permanent_fee_percentage = BASE / 100; // 1%
        v.withdrawal_fee.time_based_fee_percentage = BASE / 50; // 2%
        v.withdrawal_fee.time_based_fee_threshold = 7 * DAY;

        // Recent deposit: both, each on the gross amount.
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, now - DAY, now)
                .unwrap(),
            (10, 20)
        );
        // Exactly at the threshold: past the window, permanent only.
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, now - 7 * DAY, now)
                .unwrap(),
            (10, 0)
        );
        // Never deposited: time-based applies (the conservative direction).
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, 0, now).unwrap(),
            (10, 20)
        );
        // Deposit stamped after `now`: time-based applies.
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, now + 1, now)
                .unwrap(),
            (10, 20)
        );
        // A huge threshold cannot overflow.
        v.withdrawal_fee.time_based_fee_threshold = u64::MAX;
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, now - DAY, now)
                .unwrap(),
            (10, 20)
        );
        // Zero threshold disables the time-based fee.
        v.withdrawal_fee.time_based_fee_threshold = 0;
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, 0, now).unwrap(),
            (10, 0)
        );

        // Exempt owners pay nothing.
        v.withdrawal_fee.time_based_fee_threshold = 7 * DAY;
        v.withdrawal_fee.fee_exempt.push(owner);
        assert!(v.is_fee_exempt(&owner));
        assert_eq!(
            v.calculate_withdrawal_fees(&owner, 1_000, now - DAY, now)
                .unwrap(),
            (0, 0)
        );
    }
}
