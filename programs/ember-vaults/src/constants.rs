/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Seeds and fixed-capacity bounds for the Solana port of `ember_vaults::vault`.
//!
//! Move's `Table` / `vector` grow without a declared ceiling; a Solana account
//! is sized once at `init`, so every collection the Move vault leaves unbounded
//! has to pick a capacity here. The caps below are the only reason a Solana
//! call can fail where the Move one would not — each is called out in the
//! module that enforces it.

use anchor_lang::prelude::*;

// === PDA seeds ===

/// `ProtocolConfig` singleton. Mirrors the shared `admin::ProtocolConfig` object.
#[constant]
pub const PROTOCOL_CONFIG_SEED: &[u8] = b"protocol_config";

/// `Vault`. One vault per receipt-token mint, mirroring the Move vault's
/// ownership of exactly one `TreasuryCap<R>`.
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";

/// Vault-owned custody token account for the collateral `T`. Holds what Move
/// keeps in `Vault.balance: Balance<T>`.
#[constant]
pub const VAULT_COLLATERAL_SEED: &[u8] = b"vault_collateral";

/// Vault-owned escrow token account for receipt tokens `R` awaiting burn.
/// Holds what Move keeps in `Vault.pending_shares_to_burn: Balance<R>`.
#[constant]
pub const VAULT_PENDING_SHARES_SEED: &[u8] = b"vault_pending_shares";

/// Per-user withdrawal bookkeeping. Mirrors one entry of
/// `Vault.accounts: Table<address, Account>`.
#[constant]
pub const ACCOUNT_SEED: &[u8] = b"account";

/// One [`crate::state::UserListEntry`] per account on a vault's deposit allow
/// list, at `["deposit_user", vault, account]`. Port of Move's
/// `deposit_user_list` vector, split into one account per member so the list
/// has no fixed capacity, as in Move and EVM.
#[constant]
pub const DEPOSIT_USER_SEED: &[u8] = b"deposit_user";

/// As [`DEPOSIT_USER_SEED`], for the withdrawal allow list:
/// `["withdrawal_user", vault, account]`.
#[constant]
pub const WITHDRAWAL_USER_SEED: &[u8] = b"withdrawal_user";

/// As [`DEPOSIT_USER_SEED`], for a parking lot's own deposit allow list:
/// `["parking_lot_user", parking_lot, account]`.
///
/// Seeded on the LOT, not the vault. A vault can be rebound to a different lot
/// (`set_parking_lot`), and a new lot starts with an empty list; keying on the
/// vault would carry the old lot's members across.
pub const PARKING_LOT_USER_SEED: &[u8] = b"parking_lot_user";

/// The vault's FIFO withdrawal queue. Mirrors
/// `Vault.pending_withdrawals: Queue<WithdrawalRequest>`.
#[constant]
pub const WITHDRAWAL_QUEUE_SEED: &[u8] = b"withdrawal_queue";

/// One queued withdrawal request, keyed by vault, owner and the owner's
/// request nonce. See [`crate::state::WithdrawalRequestAccount`].
#[constant]
pub const WITHDRAWAL_REQUEST_SEED: &[u8] = b"withdrawal_request";

/// A vault's async-deposit parking lot, one per vault. Mirrors the shared
/// `deposit_parking_lot::DepositParkingLot<T>` object.
#[constant]
pub const PARKING_LOT_SEED: &[u8] = b"parking_lot";

/// The parking lot's escrow token account for the collateral. Holds what Move
/// keeps in `DepositParkingLot.balance: Balance<T>`.
#[constant]
pub const PARKING_LOT_ESCROW_SEED: &[u8] = b"parking_lot_escrow";

/// One parked deposit, keyed by parking lot and sequence number. Mirrors one
/// entry of `DepositParkingLot.requests: Table<u128, DepositRequest>`.
#[constant]
pub const DEPOSIT_REQUEST_SEED: &[u8] = b"deposit_request";

// === Capacity bounds ===

/// Max bytes in `Vault.name`.
pub const MAX_NAME_LEN: usize = 64;

/// Max entries in `Vault.sub_accounts`.
pub const MAX_SUB_ACCOUNTS: usize = 16;

/// Max entries in `Vault.blacklisted`.
pub const MAX_BLACKLISTED: usize = 64;

/// Max entries in `Vault.withdrawal_fee.fee_exempt`. Move's `vector` grows on
/// demand; matches [`MAX_BLACKLISTED`].
pub const MAX_FEE_EXEMPT: usize = 64;

/// Bytes in `Vault._reserved`.
pub const VAULT_RESERVED_LEN: usize = 512;

/// Protocol ceiling on withdrawal fees, 50% in 1e9 fixed-point. Caps the
/// permanent and time-based percentages individually and combined, so a vault
/// admin cannot set a near-total confiscatory fee. Port of
/// `vault::MAX_WITHDRAWAL_FEE_PERCENTAGE`.
pub const MAX_WITHDRAWAL_FEE_PERCENTAGE: u64 = 500_000_000;

/// Max concurrent pending requests for one account — the ceiling on
/// `Account.pending_withdrawal_requests`.
///
/// `vault.move` flags this vector as an unbounded-growth DoS vector in its own
/// doc comment ("if a user makes too many requests, the vector will grow and
/// will eventually hit its max size"). Here the ceiling is explicit and
/// enforced at enqueue time with [`crate::errors::EmberError::TooManyPendingRequests`]
/// rather than discovered at the object-size limit.
pub const MAX_PENDING_REQUESTS_PER_ACCOUNT: usize = 8;

/// Max entries in `Account.cancel_withdraw_request`. Bounded by
/// [`MAX_PENDING_REQUESTS_PER_ACCOUNT`]: a request can only be cancelled while
/// it is pending, and each cancellation is cleared when its request settles.
pub const MAX_CANCELLED_REQUESTS_PER_ACCOUNT: usize = MAX_PENDING_REQUESTS_PER_ACCOUNT;

/// Most requests one `process_withdrawal_requests*` call settles. Asking for
/// more settles this many; the operator calls again for the rest.
///
/// The binding limit is the program's 32 KB heap. Solana's allocator never
/// frees within an instruction, so everything a batch touches accumulates:
/// the vault, each request's account and `VaultAccount`, the token accounts,
/// and every CPI.
///
/// Measured on a local validator, on a vault with EVERY bounded field at its
/// cap - `MAX_BLACKLISTED` blacklist entries, `MAX_FEE_EXEMPT` exemptions,
/// `MAX_SUB_ACCOUNTS` sub-accounts, a `MAX_NAME_LEN` name, both fees on - and
/// every request on the heaviest settle path: cancelled, share account frozen
/// AND closed to transfers, four CPIs each.
///
/// | Batch | Owners | Pending each | Heap of 32,768 | CU |
/// |---|---|---|---|---|
/// | 6 | 1 | 6 | 24,910 | 193,560 |
/// | 6 | 1 | 8 | 26,350 | 199,353 |
/// | 6 | 6 | 8 | 29,590 | 228,438 |
///
/// The last row is the worst case and what this cap is set against: 3,178
/// bytes spare. A seventh request of that shape extrapolates to 33,054, which
/// the heap does not hold. Heap figures come from the bump allocator under a
/// throw-away instrumented build; CU from the shipped one, since the `msg!`
/// that prints a heap figure costs about 19,000 units itself.
///
/// The spread across those rows is `settle` deserializing the owner's whole
/// `VaultAccount` once per request - pending vector and cancel list included,
/// about 120 bytes an entry. One owner's account SHRINKS as the batch walks
/// it, so the second request reads one fewer entry than the first. Six owners
/// each holding [`MAX_PENDING_REQUESTS_PER_ACCOUNT`] never shrink: every
/// request pays for a full account, and the batch carries four distinct
/// accounts per owner instead of four shared ones, each costing `Rc`
/// allocations at the entrypoint. Caching the deserialized account per owner
/// would flatten the shrinking case and do nothing for this one.
///
/// # This is a count, and the rule says it should not be
///
/// `CLAUDE.md`: batch bounds belong on accounts or gas, not on a request
/// count. Both halves of why bite here. An ordinary batch - paid out, one
/// pending request an owner - costs nothing like 29,590 and settles 6 where
/// the heap would hold far more. And a count over-fills the moment
/// per-request cost rises, which is how this constant came to sit exactly on
/// its own ceiling.
///
/// The bound that fits is on cost: read each owner's vector lengths out of
/// the raw account before deserializing, keep a running budget, and stop the
/// batch when the next request will not fit. That reads offsets into
/// `VaultAccount`'s serialized layout, which [`crate::state`] warns are
/// silently mis-read when a field moves, so it wants its own change and its
/// own measurements rather than a corner of an audit fix.
///
/// # The rest of the envelope
///
/// | Design | Largest batch |
/// |---|---|
/// | ring-buffer queue, `emit!` | 9 |
/// | ring-buffer queue, `emit_cpi!` | 7 |
/// | per-request accounts, `emit_cpi!`, empty vault, paid out | 10 |
/// | per-request accounts, `emit_cpi!`, full vault, heaviest path | 6 |
///
/// The ring buffer loaded all 6.7 KB of its 64 slots onto the heap on every
/// settlement; the queue header that replaced it is 57 bytes. An empty vault
/// does not pay the 4,640 bytes the vault's own vectors cost, which is why a
/// measurement taken on one reads so much higher.
///
/// Every account passed to the instruction also costs heap, so settlement
/// rejects more than `MAX_REQUESTS_PER_BATCH` groups of remaining accounts.
/// With the ring buffer, a batch of 6 given 162 remaining accounts ran out of
/// memory.
///
/// Address lookup tables do not lift this limit; they only make room for more
/// accounts. Raising it needs a larger heap frame (`RequestHeapFrame`)
/// together with a custom allocator, since the default one only uses 32 KB.
///
/// Transaction size is a separate, client-side limit. Each request brings up
/// to five distinct accounts, so a legacy transaction fits 4 requests from 4
/// different owners (1,185 of 1,232 bytes; 5 need 1,350). Requests from the
/// same owner share four of their five accounts and cost far less. A batch
/// spanning more owners than that needs a lookup table, which is how the
/// worst-case row above was sent.
///
/// Compute does not bind, but Solana's 200,000 default does not cover it: the
/// worst-case row costs 228,438 units, and the single-owner rows land either
/// side of the default from run to run. The whole batch is one instruction,
/// so a run that does not fit completes none of it. `SETTLEMENT_COMPUTE_UNITS`
/// in the scripts raises the limit for that reason, as it does for
/// [`MAX_DEPOSITS_PER_BATCH`].
///
/// One owner can hold [`MAX_PENDING_REQUESTS_PER_ACCOUNT`] requests, more
/// than this: settling all of them takes two calls, and the queue is FIFO, so
/// the second picks up exactly where the first stopped.
///
/// Published in the IDL (`#[constant]`) so the scripts and the TypeScript SDK
/// can read it instead of keeping a copy of their own.
#[constant]
pub const MAX_REQUESTS_PER_BATCH: u64 = 6;

/// Most slots one `parking_lot_process_deposits*` call settles, cancelled
/// slots included. Asking for more settles this many; the operator calls again
/// for the rest, and more than this many account groups are rejected.
///
/// Bounded by the program's 32 KB heap, like [`MAX_REQUESTS_PER_BATCH`].
/// Measured on a local validator with every request forwarded and every
/// depositor distinct (through an address lookup table): 13 fit, 14 fail. 10
/// leaves headroom. A forwarded request also uses four of the 64 instruction
/// trace entries (escrow transfer, share mint, two events).
///
/// That was measured with four accounts per live slot. Re-measured at five,
/// on a local validator, forwarding every slot:
///
/// | slots | compute | legacy tx, distinct depositors |
/// |-------|------------|-------------|
/// | 7 | 191,091 CU | 1,736 bytes |
/// | 8 | 214,367 CU | 1,901 bytes |
/// | 10 | 260,620 CU | 2,177 bytes |
///
/// **The heap binds after all, and those numbers missed it**: they were taken
/// against a vault whose bounded lists were empty. The lists live in the
/// `Vault` account, so they are paid on entry, before the first slot. Against
/// a vault at its caps (name 64, blacklist 64, sub-accounts 16, fee-exempt
/// 64) with a fee accruing, forwarding every slot from a distinct depositor:
///
/// | slots | heap at the last slot | left of 32,768 |
/// |-------|-----------------------|----------------|
/// | 8  | 28,468 | 4,300 |
/// | 9  | 30,828 | 1,940 |
/// | 10 | 32,642 | **−420 once the summary event runs** |
///
/// Ten slots abort with `memory allocation failed, out of memory`, and the
/// queue head does not move. 14,584 bytes are gone before the first slot —
/// 4,664 of them the maxed lists — each forwarded slot costs 1,758, and the
/// closing summary needs 546.
///
/// Per slot that is 156 bytes for the request's `Box`, 398 for the two CPIs
/// and **1,204 for three `emit_cpi!` calls**: the events dominate, at 68% of
/// the loop. The in-place `VaultAccount` write costs nothing, as intended.
///
/// Eight, not nine. Nine leaves 1,940 bytes, less than one slot's full cost
/// of 2,358 (1,758 in the loop plus 600 in the entrypoint's account vec), so
/// nine is one more list entry away from failing again. Eight leaves 4,300.
///
/// Compute still needs raising by the client: ~29,200 fixed plus ~23,100 per
/// slot, so at Solana's 200,000 default only 7 slots fit. A full batch
/// settles inside the 400,000 the settlement script requests.
///
/// **Transaction size binds sooner still.** A distinct depositor brings a
/// whole group of five accounts, 165 bytes, so a legacy transaction fits
/// only 3 (4 need 1,241 of 1,232). Slots from one depositor share four of
/// their five accounts and cost 37 bytes each, so 10 of those fit in 1,079.
/// Any batch mixing more than three depositors needs a lookup table.
///
/// Forwarded slots were measured. A cancelled slot deserializes the same
/// request and closes it but emits nothing, so it should be cheaper on heap;
/// a skipped-and-refunded slot pays a transfer CPI and its own events and may
/// not be. Neither is measured, and nor is a Token-2022 collateral mint,
/// whose larger `InterfaceAccount<Mint>` would raise the 14,584 entry figure.
/// `tests/parking-lot-heap.test.ts` varies one dimension at a time if the
/// remaining cases need pinning down.
///
/// Published in the IDL (`#[constant]`) so the scripts and the TypeScript SDK
/// can read it instead of keeping a copy of their own.
#[constant]
pub const MAX_DEPOSITS_PER_BATCH: u64 = 8;

/// Solana's per-transaction instruction trace limit
/// (`MAX_INSTRUCTION_TRACE_LENGTH`), which counts top-level instructions and
/// every CPI. A paid-out request uses up to four entries (payout, burn, its
/// event, a withdrawal-fee event) and a batch three of its own. Not the
/// binding limit today; checked so that raising [`MAX_REQUESTS_PER_BATCH`]
/// cannot silently cross it.
const MAX_INSTRUCTION_TRACE_LENGTH: u64 = 64;
const _: () = assert!(
    MAX_REQUESTS_PER_BATCH * 4 + 3 <= MAX_INSTRUCTION_TRACE_LENGTH,
    "a full batch would exceed the transaction instruction trace limit"
);
// A forwarded deposit: escrow transfer, share mint, vault and lot events. A
// batch adds its own instruction, a fee event and the summary.
const _: () = assert!(
    MAX_DEPOSITS_PER_BATCH * 4 + 3 <= MAX_INSTRUCTION_TRACE_LENGTH,
    "a full parked-deposit batch would exceed the transaction instruction trace limit"
);

// === Protocol defaults ===
//
// Verbatim from `admin.move`.

/// 25%, in 1e9 fixed-point.
pub const MIN_RATE: u64 = 250_000_000;
/// 500%, in 1e9 fixed-point.
pub const MAX_RATE: u64 = 5_000_000_000;
/// 100%, in 1e9 fixed-point.
pub const DEFAULT_RATE: u64 = 1_000_000_000;
/// 1 hour, in ms.
pub const MIN_RATE_INTERVAL: u64 = 60 * 60 * 1000;
/// 1 day, in ms.
pub const MAX_RATE_INTERVAL: u64 = 24 * 60 * 60 * 1000;
/// 10% annual, in 1e9 fixed-point.
pub const MAX_FEE_PERCENTAGE: u64 = 100_000_000;

// === Pause operations ===
//
// The three operation names `guardian_set_vault_paused_status` accepts,
// verbatim from `vault.move`'s `OP_*` constants. They travel on the event as
// strings so the indexer maps Sui and Solana with one table.

/// `vault::OP_DEPOSITS`.
pub const OP_DEPOSITS: &str = "deposits";
/// `vault::OP_WITHDRAWALS`.
pub const OP_WITHDRAWALS: &str = "withdrawals";
/// `vault::OP_PRIVILEGED`.
pub const OP_PRIVILEGED: &str = "privileged_operations";

/// Longest of the three, for the event's `#[max_len]`.
pub const MAX_OPERATION_LEN: usize = 21;

/// 100% in 1e9 fixed-point. The exclusive ceiling on
/// `Rate.max_rate_change_per_update`.
pub const PERCENT_MAX: u64 = 1_000_000_000;
