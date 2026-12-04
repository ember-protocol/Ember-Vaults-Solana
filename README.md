# Ember Vaults — Solana

An Anchor port of the Ember Protocol Move vault. The reference implementation
is [`sources/vault.move`](../sources/vault.move); this program mirrors it, plus
the slice of `admin.move`, `math.move`, `common.move`, `queue.move` and
`events.move` that the vault depends on.

The goal is traceability. Struct fields, function names, validation order,
event payloads and error numbering are carried over deliberately, so a
reviewer can read the two side by side. Everywhere the execution models forced
a change, it is marked in the code at the point it happens — this README
collects those decisions in one place.

## Scope

This is the **core vault**. Ported:

- `create_vault`
- `deposit_asset`, `mint_shares`
- `redeem_shares`, `cancel_pending_withdrawal_request`,
  `withdraw_from_vault_without_redeeming_shares`
- `process_withdrawal_requests`, `process_withdrawal_requests_up_to_timestamp`
- rate: `update_vault_rate`, `change_vault_rate_update_interval`,
  `update_vault_max_rate_change_per_update`, `update_vault_rate_manager`
- platform fee: accrual (saturating, per audit L-2), `update_vault_fee_percentage`,
  `charge_accrued_platform_fees_by_operator`, `collect_platform_fee`
- the strict max-TVL check: `deposit_asset`, `mint_shares` and
  `update_vault_max_tvl` round TVL up, as Move does; the parking-lot forward
  rounds down, also as Move does
- roles and lists: admin/operator rotation, sub-accounts, blacklist, pause,
  name, max TVL, min withdrawal shares
- deposit allow list: `set_deposit_user_list` and its gate on `deposit_asset`
  / `mint_shares` (the bound parking lot is exempt, as in Move); unbounded,
  see *Allow lists* below
- withdrawal allow list: `set_withdrawal_user_list`, checked on owner and
  receiver in `redeem_shares` and re-checked at settlement (a request that
  fails it is skipped and its shares returned); unbounded, see *Allow lists*
- withdrawal fees: `set_permanent_fee_percentage`,
  `set_time_based_fee_percentage`, `set_time_based_fee_threshold`,
  `set_fee_exemption_list`, the fee branch of `process_request`, and the
  per-owner deposit clock, see *Withdrawal fees* below
- per-operation pause: `guardian_set_vault_paused_status`, independent of the
  whole-vault bit, exactly as Move ORs them
- the guardian role: `admin::set_guardian`,
  `guardian_pause_non_admin_operations`, `guardian_set_blacklisted_account`,
  and - diverging from Move - the whole-vault pause and the blacklist outright,
  see *Containment belongs to the guardian* below
- a `ProtocolConfig` equivalent of `admin.move`
- the async-deposit parking lot, `deposit_parking_lot.move`, with the vault's
  side of it (`set_parking_lot`, `deposit_from_parking_lot`). See *Deposit
  parking lot* below.

Added on the Solana side only: read-only ERC-4626-style quote instructions,
see *Quotes* below.

**Not ported**:

| Feature | Move surface |
|---|---|
| Deprecated stubs | `deposit_asset`, `mint_shares`, `charge_platform_fee`, `collect_platform_fee`, `update_vault_fee_percentage` — Move keeps these as aborting stubs for on-chain upgrade compatibility; a fresh program has no such obligation, so the live `_v2` bodies are ported under the unsuffixed names |

## Allow lists

Move keeps each allow list as a `vector<address>` that grows on demand; EVM
as a mapping plus a count. Both are unbounded, and so are all three here: each
member is its own `UserListEntry` account, and the owning account holds the
count.

| list | entry seeds | count |
|---|---|---|
| vault deposit | `["deposit_user", vault, account]` | `Vault.deposit_user_count` |
| vault withdrawal | `["withdrawal_user", vault, account]` | `Vault.withdrawal_user_count` |
| parking lot deposit | `["parking_lot_user", parking_lot, account]` | `DepositParkingLot.deposit_allow_list_count` |

A count of zero is Move's absent list (open to everyone, with the
bound-parking-lot exception below).

The parking lot's entries are seeded on the LOT, not on its vault. A vault can
be rebound to a different lot with `set_parking_lot`, and a new lot starts
open to everyone; keying on the vault would carry the previous lot's members
across to it.

- **Adding** (`set_deposit_user_list` / `set_withdrawal_user_list` with
  `status = true`) creates the entry, with the signing operator paying its
  rent. **Removing** closes it and refunds the rent to the signer.
- **Checking** membership means passing the entry's address, whether or not
  the account is listed: it is listed exactly when an account exists there.
  `deposit_asset` / `mint_shares` take the depositor's deposit entry;
  `redeem_shares` takes the owner's and the receiver's withdrawal entries;
  `max_deposit` / `max_mint` / `max_redeem` / `max_withdraw` take the owner's.
- **Batches** re-check the lists per request, so their account groups grow
  while a list is non-empty: settlement takes the owner's and receiver's
  withdrawal entries (seven accounts per request instead of five), and the
  parking-lot forward takes the depositor's deposit entry (six instead of
  five). While a list is empty its group stays at the old size.
- **Events.** Move's list events carry the whole list before and after. That
  is not possible unbounded, so `VaultDepositUserListUpdatedEvent` and
  `VaultWithdrawalUserListUpdatedEvent` carry `account`, `status` and the
  new `count`, like EVM's per-account events. Indexers rebuild the list from
  the stream.

## Withdrawal fees

Move's `WithdrawalFee` dynamic field is `Vault.withdrawal_fee`: a permanent
percentage, a time-based percentage and threshold, and a fee-exempt list. All
zero means no fee. The vault admin sets the three numbers; the operator
manages the exempt list. Each percentage, and their sum, is capped at 50%
(`MAX_WITHDRAWAL_FEE_PERCENTAGE`).

At settlement, a paid-out request is charged the permanent fee and, if the
owner's last deposit is less than `time_based_fee_threshold` ms old (or they
never deposited), the time-based fee, both on the gross payout. Exempt owners
pay neither. The fee stays in the vault, accruing to the remaining holders;
`RequestProcessedEvent.withdraw_amount` is net, and a
`WithdrawalFeeChargedEvent` follows it.

**The deposit clock.** Move's `last_deposit_ts: Table<address, u64>` becomes
`VaultAccount.last_deposit_ts`, on the owner's existing per-user account, so
settlement reads it from an account it already receives. Consequences:

- `deposit_asset` and `mint_shares` take the depositor's `VaultAccount`
  (`["account", vault, depositor]`) and create it on first deposit, at the
  depositor's expense. It is never closed, only zeroed, and the clock
  survives that.
- `parking_lot_deposit` creates it too, and `parking_lot_process_deposits`
  stamps it when the request is forwarded. As in Move, the clock is the
  **depositor's**, not the receiver's, so nobody can reset someone else's
  clock by parking dust for them. The stamp is written in place, without
  deserializing the account, to keep batches within the heap.

## Structural mapping

| Move | Solana |
|---|---|
| `Vault.id: UID` | the `Vault` PDA's own address, `seeds = ["vault", share_mint]` |
| `Vault<phantom T, phantom R>` | `Vault.collateral_mint` (`T`) and `Vault.share_mint` (`R`) |
| `Vault.balance: Balance<T>` | a vault-owned custody token account, read live |
| `Vault.pending_shares_to_burn: Balance<R>` | `Vault.pending_shares_to_burn: u64` + a vault-owned escrow token account |
| `Vault.accounts: Table<address, Account>` | one `VaultAccount` PDA per user, `seeds = ["account", vault, owner]` |
| `Vault.pending_withdrawals: Queue<_>` | a `WithdrawalQueue` header PDA (head and tail) plus one `WithdrawalRequestAccount` PDA per queued request |
| `Vault.receipt_token_treasury_cap: TreasuryCap<R>` | the receipt mint, with the vault PDA as sole mint authority |
| `coin::total_supply(&treasury_cap)` | `share_mint.supply` |
| rate manager / guardian dynamic fields | plain struct fields (no layout-stability constraint on a fresh program) |
| `AdminCap` object | `ProtocolConfig.admin` + a required signer |
| `ctx.sender()` | a `Signer` account |
| `clock::timestamp_ms` | `Clock::unix_timestamp * 1000` |
| `transfer::public_transfer` | SPL token CPI signed by the vault PDA |
| `emit(Event { .. })` | `emit_cpi!(Event { .. })`, see *Events* |
| `share_vault` | no-op; a PDA is reachable by anyone who derives it |

### Why the collateral balance is a token-account read, not a field

The vault's liquidity is whatever the custody token account holds. There is no
mirrored figure: every site that needs it reads `vault_collateral.amount`, the
way the EVM vault reads `IERC20(asset()).balanceOf(address(this))`.

Move's `Balance<T>` cannot be donated to and an SPL token account can, so the
two chains differ here on purpose: a donation into custody is vault liquidity
the moment it lands, and can be settled, swept to a sub-account or paid out as
platform fee. It does **not** move anyone's share claim — TVL is
`supply / rate.value`, never balance-derived, so neither the mint price nor the
redemption price reads the custody account at all.

What this costs is a cross-check. While the figure was tracked, `custody.amount
>= Vault.balance` held by construction, and any bug that paid out without
debiting (or the reverse) broke it visibly from off-chain state. With one figure
there is nothing left to disagree, so that leak detector is gone.

Two consequences worth knowing:

- Any read of `.amount` taken **after** a CPI transfer in the same instruction
  is stale until `reload()`. Anchor hands back the copy it deserialized at
  entry. Every event that reports a post-transfer figure reloads first; see
  `tests/custody.test.ts`, which asserts the event values precisely so that a
  dropped `reload()` fails the suite.
- Settlement sees custody as a bare `AccountInfo`, so `process.rs` and the
  parking lot's forward loop read it once before the loop and carry a running
  figure. Re-reading per request would unpack a token account eight times in
  the tightest compute path in the program.

`pending_shares_to_burn` is still a tracked field against the receipt-token
escrow, so the two are inconsistent today. Making it match is a separate change:
it shifts the account layout again, and that is the expensive part.

Removing the field shifted every `Vault` field after it by 8 bytes, so a vault
created by an earlier build does not decode under this layout. Anchor's
deserializer ignores trailing bytes, so such an account reads as plausible
garbage rather than failing: `fee.last_charged_at` picks up the old
`fee.accrued`, which prices the next accrual window from near the epoch. Such a
vault must be recreated, not upgraded over. `yarn check-upgrade` reports this as
an `accounts`-severity finding; do not `--accept` it. See *Upgrading*.

`share_mint.supply` *is* read directly, because the vault PDA is the mint's
only authority and nothing else can inflate it. One asymmetry worth knowing:
on Solana a holder can burn their own receipt tokens directly through the
token program, which Move's `TreasuryCap` model prevents. That lowers supply
without the vault's involvement, raising TVL per remaining share — the same
behaviour as an ERC20 burn on the EVM side, and self-correcting because supply
is read fresh rather than tracked.

### Containment belongs to the guardian

Move gates the blacklist on the operator and the whole-vault pause on the vault
admin, with guardian variants alongside. Here those admin and operator paths
are **gone**, and each control has exactly one caller:

| Control | Instruction | Caller |
|---|---|---|
| Protocol pause | `guardian_pause_non_admin_operations` | guardian |
| Whole-vault pause | `set_vault_paused_status` | guardian |
| Per-operation pause | `guardian_set_vault_paused_status` | guardian |
| Blacklist | `guardian_set_blacklisted_account` | guardian |
| Freeze / thaw a share account | `set_share_account_frozen` | vault admin **or** guardian |
| Seize shares | `seize_shares` | vault admin |

Pausing and blacklisting are containment, and splitting one decision across two
roles meant the role whose whole job is containment could be raced or
contradicted by one that has other jobs. The protocol-level pause went the same
way: `pause_non_admin_operations` is gone, and the guardian variant is the only
way to pause or unpause.

None of this costs the protocol admin ultimate control. Every one of these is
gated on `verify_guardian`, which refuses an unset guardian, so if the key is
lost or cleared the admin rotates it with `set_guardian` and the capability
comes back. Freezing keeps both callers deliberately, on one instruction: it
is the per-account containment a vault admin needs for day-to-day compliance,
and the guardian must be able to reach it when a response cannot wait for
them. Either key signs `set_share_account_frozen`, and either can undo what
the other did — the accounts are identical whoever signs, so a second entry
point would have differed only in which key it compared against.

`seize_shares` stays with the vault admin alone. It is the only one of these
that moves value, so it is remediation rather than containment, and the pauses
above are what hold it back - see *Freeze authority* on why it respects them
while freezing does not.

### Freeze authority

`create_vault` requires the receipt mint's freeze authority to match the
vault's `permissioned` flag, and neither can be changed afterwards.

On an **ordinary** vault (`permissioned: false`) it must be **unset**. A third
party holding it could freeze the share accounts the vault must burn from at
settlement, which is a power Move's `TreasuryCap` does not carry; accepting one
would make the port strictly weaker than the original.

On a **permissioned** vault (`permissioned: true`) it must be the **vault PDA**
itself. The power exists deliberately, and it belongs to the program rather
than to an issuer — that is what unlocks `set_share_account_frozen` and
`seize_shares`. A mint with no freeze authority can never be given one, so this
is fixed when the mint is made. Solana-only: Move's `Coin<R>` has neither
capability and EVM gates with a blacklist instead.

Seizure needs a second thing the freeze authority cannot supply: a **permanent
delegate** that is the vault. Only Token-2022 has that extension, so a
permissioned vault whose share mint is a **classic SPL** mint is admitted and
can freeze and thaw, but `seize_shares` refuses it with
`PermanentDelegateMissing`. That is deliberate rather than an oversight — the
freeze half is the whole of what `permissioned` requires — and
[`permissioned-classic.test.ts`](tests/permissioned-classic.test.ts) holds that
split in place.

Which one you get is `EMBER_VAULT_SEIZABLE`; see *Creating a vault*. The
extension is settable only while the mint is being initialized, so a vault's
answer here is fixed for its lifetime.

## Tests

Unit tests live beside the code and run with `cargo test`. They cover the pure
predicates - rate maths, gate helpers, PDA derivation, the extension denylists.

Anything that needs a token program to answer - whether a frozen account can
receive, what a permanent delegate may do, which signer a gate admits - cannot
be asserted without actually sending the transaction, so those live in
[`tests/`](tests/) and run against a real validator:

```sh
yarn test:manifest                 # manifest keys and --vault, no validator
yarn test:localnet                 # validator up, build, deploy, run, tear down
yarn test:localnet --use-running   # reuse a validator already on 8899
yarn test:localnet --keep          # leave it up afterwards to poke at
```

The runner needs `solana`, `solana-keygen`, `anchor` and (unless
`--use-running`) `solana-test-validator` on PATH. It generates its own funded
keypairs per run and throws them away. 135 tests, about six minutes.

| File | Covers |
|---|---|
| `permissioned.test.ts` | freeze, thaw, seize, the escrow guards, pause gating, and a frozen holder in the withdrawal queue, on a Token-2022 share mint |
| `permissioned-classic.test.ts` | the same vault with a **classic SPL** share mint: freeze and thaw work, the freeze bites on minting, settlement's thaw/refreeze holds, and seizure refuses with `PermanentDelegateMissing` |
| `vault-flows.test.ts` | `deposit_asset`, `mint_shares`, slippage, max TVL, blacklist, the deposit allow list, `redeem_shares`, both settlement branches, cancellation, the rate, and platform and withdrawal fees |
| `admin-flows.test.ts` | role rotation, the two-step protocol-admin handover, the guardian, rate bounds, fee ceiling and intervals |
| `parking-lot.test.ts` | create and bind, park, settle, cancel, both pauses, the allow list, operator rotation, and closing |
| `quotes.test.ts` | every quote checked against what the matching state-changing instruction does, plus the operator's sub-account moves |
| `create-vault.test.ts` | every refusal: freeze authority against the `permissioned` flag, permanent delegate, live supply, colliding roles |
| `vault-reserve.test.ts` | a new vault is allocated with `Vault._reserved`, which reads zero, including after the blacklist shrinks |
| `parking-lot-heap.test.ts` | a full parked-deposit batch from as many distinct depositors as it has slots, every one forwarded, against a vault with every bounded list at its cap and a fee accruing — the case that sets `MAX_DEPOSITS_PER_BATCH`, with knobs to vary one dimension at a time |
| `settle-share-account.test.ts` | a holder who closes their own share account to incoming transfers: the cancelled request still settles, the supply is unchanged, a paying request is untouched, and the logs show which of the two return paths ran |
| `settle-heap.test.ts` | a full batch on a vault with every bounded field at its cap, down each settle path up to the heaviest — frozen *and* closed to transfers — out of an account holding more requests than a batch takes, plus that the caps it fills are the ones the program enforces |
| `settle-many-owners.test.ts` | the worst case: a full batch drawn from as many different owners as it has slots, each holding a full account, sent over an address lookup table — and the compute cost that justifies `SETTLEMENT_COMPUTE_UNITS` |

Instructions are built from the generated IDL ([`idl.ts`](tests/idl.ts)), so
account ORDER and the `writable`/`signer` flags come from the program rather
than from a copy in the tests. A layout change surfaces as a missing account
name, not as a silently mis-ordered transaction. The error table in
[`harness.ts`](tests/harness.ts) is generated from the IDL too.

Everything shares one `ProtocolConfig`, so the files run one at a time and each
test restores whatever global it changed. Each file still builds its own vault
from a fresh share mint.

**Not covered yet**: `process_withdrawal_requests_up_to_timestamp`, the
time-based withdrawal fee, and the parking lot's `claim_refund` path, which
needs an undeliverable refund to reach.

### Settlement needs more than the default compute budget

A skipped request whose owner is frozen costs an extra thaw and refreeze around
the share return, and one whose share account is closed to transfers costs a
burn and a mint instead of one transfer. A request that is both costs four
CPIs, and a full batch of those drawn from as many different owners as it has
slots, each holding a full account, was measured on a validator at **228,438
units** - over the 200,000-unit default. The whole batch is one instruction, so
a run that does not fit completes none of it and leaves the request at the head
of a FIFO queue, wedging everything behind it exactly as an unhandled freeze
would.
`yarn withdraw process` therefore asks for `SETTLEMENT_COMPUTE_UNITS` (400,000)
on every settlement, not only on permissioned vaults - an operator cannot know
which owners are frozen without reading every share account first, and unused
units are not charged. **Any other client settling a batch has to do the
same.** The test asserts the measured cost, not the error text: close enough to
the default that nothing may rely on it, and comfortably inside the budget the
script requests.

One wrinkle it handles for you: Anchor refuses to run a program deployed at an
address other than its `declare_id!`, so when
`target/deploy/ember_vaults-keypair.json` does not match that constant - the
normal state of a repo whose real deployments live elsewhere - the runner
repoints `declare_id!` and `Anchor.toml [programs.localnet]` at the keypair for
the duration of the run and restores both before exiting, including on failure
and on ctrl-c.

## Fixed capacities

Move's `Table`s and `vector`s grow on demand; a Solana account is sized once
at `init`. Every collection therefore has a ceiling, declared in
[`constants.rs`](programs/ember-vaults/src/constants.rs):

| Constant | Value | Bounds |
|---|---|---|
| `MAX_NAME_LEN` | 64 | `Vault.name` |
| `MAX_SUB_ACCOUNTS` | 16 | `Vault.sub_accounts` |
| `MAX_BLACKLISTED` | 64 | `Vault.blacklisted` |
| `MAX_FEE_EXEMPT` | 64 | `Vault.withdrawal_fee.fee_exempt` |
| `MAX_PENDING_REQUESTS_PER_ACCOUNT` | 8 | `Account.pending_withdrawal_requests` |
| `MAX_CANCELLED_REQUESTS_PER_ACCOUNT` | 8 | `Account.cancel_withdraw_request` |

These are the only places a Solana call can fail where the Move one would not.
The withdrawal queue is not among them: like Move's `Table`, it has no
capacity limit, because each request is its own account (see *Settling
withdrawals*), and neither are the three allow lists - the vault's deposit
and withdrawal lists and the parking lot's own (see *Allow lists*).

- **Per-account pending requests** is the limit `vault.move` already warns
  about in its own doc comment ("if a user makes too many requests, the vector
  will grow and will eventually hit its max size... That will cause a denial of
  service attack"). Here it is explicit and fails at enqueue with
  `TooManyPendingRequests` rather than being discovered at the object-size
  limit.

## Settling withdrawals

### The queue

Each withdrawal request is its own account, a `WithdrawalRequestAccount`.
`WithdrawalQueue` only holds the head and tail, so the queue has no capacity
limit, as Move's `Table` has none. (An earlier version stored requests in a
64-slot ring buffer, which let a few addresses fill the queue with dust
requests and make every other `redeem_shares` fail.)

- **Address:** seeds `["withdrawal_request", vault, owner, nonce]`, where
  `nonce` is the owner's `VaultAccount.next_request_nonce` (0 if the owner has
  no `VaultAccount` yet). The nonce only ever increases, so an owner's
  requests never share an address, and two users redeeming at once never
  collide.
- **Rent:** about 0.0015 SOL on mainnet (161 bytes; `solana-test-validator`
  charges an older, higher rate, about 0.002 SOL), paid by the owner in `redeem_shares`
  and refunded to the owner when the request is settled, whether it pays out,
  is skipped or was cancelled.
- **Order:** each account records its `queue_index`. Settlement checks it
  against the queue head, so a request can't be settled out of turn.
- **Per owner:** at most 8 pending at once (`MAX_PENDING_REQUESTS_PER_ACCOUNT`),
  as before.

Dust requests can still delay everyone behind them until the operator settles
them, as on Move. `min_withdrawal_shares` stays the defence against that.

### Settlement accounts

`process_withdrawal_requests` is the one instruction whose call shape differs
materially from Move's. Move reaches every account it needs through the vault
object; Solana requires them declared up front, so the batch's variable-length
tail arrives in `remaining_accounts` as one group of **five per request**
(**seven** while the withdrawal allow list is non-empty), in FIFO order:

| # | Account | Used when |
|---|---|---|
| 0 | the request's `WithdrawalRequestAccount` | always; closed by settlement |
| 1 | `VaultAccount` PDA for `request.owner` | always |
| 2 | `request.owner`'s receipt-token account | the request is skipped |
| 3 | `request.receiver`'s collateral token account | the request is paid out |
| 4 | `request.owner`'s wallet | always; receives the request account's rent |
| 5 | `request.owner`'s withdrawal-list entry | only while the list is non-empty; read-only |
| 6 | `request.receiver`'s withdrawal-list entry | only while the list is non-empty; read-only |

Accounts 0–4 must be **writable**, and all are required for every request even
though each call uses only one of 2 and 3: which branch a request takes
depends on blacklist, allow-list and cancellation state at settlement time, which the
caller cannot know when it builds the transaction.

**Finding the requests.** Request addresses are keyed by owner, so they can't
be derived from the queue. List the vault's request accounts with
`getProgramAccounts`, filtering on the `WithdrawalRequestAccount`
discriminator (offset 0) and the vault (offset 9), and sort by `queue_index`
(a `u64` at offset 49). The first one is the head.

**Repeated owners are cheap.** When one owner has several requests in a batch,
pass their `VaultAccount`, token accounts and wallet again in each group. A
repeated account costs 1 byte in the transaction, not 32, and the refunds add
up correctly.

### Batch size

**A batch settles at most 6 requests** (`MAX_REQUESTS_PER_BATCH`). Asking for
more settles 6; call again for the rest, since the queue is FIFO and resumes
where it left off. Pass at most 6 groups: more are rejected with
`InvalidRemainingAccounts`. `process_withdrawal_requests_up_to_timestamp`
settles as many of the groups you pass as qualify, and stops cleanly when they
run out.

The limit is the program's 32 KB heap, which Solana never frees within an
instruction. Measured on a local validator, on a vault with **every bounded
field at its cap** — blacklist, fee exemptions, sub-accounts, name, both fees
on — and every request on the heaviest settle path: cancelled, share account
frozen *and* closed to transfers, four CPIs each.

| Batch | Owners | Pending each | Heap of 32,768 | CU |
|---|---|---|---|---|
| 6 | 1 | 6 | 24,910 | 193,560 |
| 6 | 1 | 8 | 26,350 | 199,353 |
| 6 | 6 | 8 | **29,590** | 228,438 |

The last row is the worst case and what the cap is set against: 3,178 bytes
spare. A seventh request of that shape extrapolates to 33,054, which the heap
does not hold. Heap figures come from the bump allocator under a throw-away
instrumented build; CU from the shipped one, since the `msg!` that prints a
heap figure costs about 19,000 units itself.

The spread across those rows is `settle` deserializing the owner's whole
`VaultAccount` once per request — pending vector and cancel list included, about
120 bytes an entry. One owner's account *shrinks* as the batch walks it, so the
second request reads one fewer entry than the first. Six owners each holding
`MAX_PENDING_REQUESTS_PER_ACCOUNT` never shrink: every request pays for a full
account, and the batch carries four distinct accounts per owner instead of four
shared ones. Caching the deserialized account per owner would flatten the
shrinking case and do nothing for this one.

**This is a count, and the rule says it should not be.** `CLAUDE.md`: batch
bounds belong on accounts or gas, not on a request count. Both halves of why
bite here — an ordinary paid-out batch costs nothing like 29,590 and settles 6
where the heap would hold far more, and a count over-fills the moment
per-request cost rises, which is how this constant came to sit exactly on its
own ceiling. The bound that fits is on cost: read each owner's vector lengths
out of the raw account before deserializing, keep a running budget, and stop
when the next request will not fit. That reads offsets into `VaultAccount`'s
serialized layout, which `state.rs` warns are silently mis-read when a field
moves, so it wants its own change and its own measurements.

The failure mode is why the margin matters at all: an over-sized batch does not
return an error, it panics out of memory, on the request at the **head** of a
FIFO queue, where nothing behind it can settle until it does.

| Design | Largest batch that fits |
|---|---|
| per-request accounts, `emit_cpi!`, full vault, heaviest path | 6 |
| per-request accounts, `emit_cpi!`, empty vault, paid out | 10 |
| 64-slot ring buffer, `emit_cpi!` | 7 |
| 64-slot ring buffer, `emit!` | 9 |

The ring buffer loaded all 6.7 KB of its slots onto the heap on every
settlement; its replacement header is 57 bytes. An empty vault does not pay the
4,640 bytes the vault's own vectors cost, which is why a measurement taken on
one reads so much higher.

**Compute does not bind, but the default does not cover it.** The worst-case row
costs 228,438 CU against Solana's 200,000 default, and single-owner batches land
either side of it from run to run. Settlement therefore raises the limit
explicitly; `SETTLEMENT_COMPUTE_UNITS` in the scripts does.

**Transaction size is a separate limit.** With every request from a different
owner, each brings five distinct accounts, so a legacy transaction fits 4
(1,185 of 1,232 bytes; 5 would need 1,350). Same-owner requests cost far less.
A batch spanning more owners than that needs an address lookup table, which is
how the worst-case row above was sent. While the withdrawal allow list is
non-empty each request brings up to two more (the list entries), so expect 3 per
legacy transaction.

The heap cap is measured at **five** accounts per request. With the list on a
request brings seven, so the cap is applied to the measured ACCOUNT budget
(6 x 5 = 30 `AccountInfo`s) rather than to the request count: settlement takes
6 requests with the list empty and 4 with it on, instead of letting the worst
case grow on a measurement that was never redone. Re-measure at seven and the
cap can go back to counting requests.

## Events

Every event is emitted with `emit_cpi!`, not `emit!`. `emit!` writes events
into the transaction log, which Solana cuts off at 10,000 bytes per
transaction, silently dropping every later line. Anyone composing a
transaction can fill the log ahead of our instruction, for example with Memo
instructions, so `emit!` events could be erased while the instruction itself
succeeded. Tested on a local validator: a deposit preceded by 45 Memo
instructions lost both its events with `emit!`, and kept them with
`emit_cpi!`.

`emit_cpi!` sends each event as the data of a call from the program to itself,
signed by its event authority PDA. The runtime records that call in the
transaction's inner instructions, which log truncation doesn't touch.

**For clients:** every instruction that emits an event takes two extra
accounts, last: the event authority PDA (seeds `["__event_authority"]`) and
the program itself. Clients built from the IDL get them automatically.
`initialize_protocol` and the quote instructions emit nothing and don't take
them.

**For indexers:** read events from inner instructions via `getTransaction`,
not from logs or `logsSubscribe`. An event is an inner instruction that:

1. targets this program,
2. has the event authority as its only account, and
3. has data starting with the 8-byte tag `e4 45 a5 2e 51 cb 9a 1d`
   (`EVENT_IX_TAG`, little-endian), followed by the event's 8-byte
   discriminator (`sha256("event:<EventName>")[..8]`) and its Borsh fields.

Check all three. The program only accepts that call when the event authority
has signed, and only the program can sign for it, so no other program can
forge an event.

## Deposit parking lot

A port of `deposit_parking_lot.move`, the async-deposit queue that mirrors
EVM `EmberDepositParkingLot`. A user parks collateral; the lot's operator
later forwards queued deposits into the vault, which mints shares to each
request's receiver, or skips and refunds those the vault would reject. A
depositor can cancel for an immediate refund unless cancellations are paused.

**Setting one up:** the protocol admin calls `create_parking_lot` with an
operator, then the vault admin binds it with `set_parking_lot`. Until the
vault points at the lot, parks are refused (`ParkingLotNotRegistered`), and
if the vault is later unbound, settlement refunds everything still queued.

**Binding changes who may deposit, in both directions. Read this before
binding one to a restricted vault.**

Binding CLOSES the direct path: from then on only accounts on the vault's
deposit allow list may call `deposit_asset` or `mint_shares`, and everyone
else gets `UseParkingLot`. An empty list means nobody, not everybody. That
matches EVM's `_enforceDepositGate` and Sui after ember-vaults#85.

Binding also OPENS the vault through the lot. Who may park is the LOT's own
allow list — a different list, starting empty, managed by the lot operator
rather than the vault admin. The vault's deposit allow list does not gate
parked deposits at all. So a vault restricted to a KYC list, with a lot bound
and the lot's list left empty, accepts a deposit from any wallet and mints it
shares. Populate the lot's list with `parking_lot_set_deposit_allow_list`
before binding, or accept that the vault is open.

| Instruction | Who | Move |
|---|---|---|
| `create_parking_lot` | protocol admin | `create_parking_lot` |
| `set_parking_lot` | vault admin | `vault::set_parking_lot` |
| `parking_lot_set_operator` | vault admin | `set_operator` |
| `parking_lot_set_deposits_paused`, `parking_lot_set_cancellations_paused` | guardian | same |
| `parking_lot_set_deposit_allow_list` | lot operator | `set_deposit_allow_list` |
| `parking_lot_deposit` (returns the sequence number) | depositor | `deposit` |
| `parking_lot_cancel_deposit` | depositor | `cancel_deposit` |
| `parking_lot_process_deposits`, `parking_lot_process_deposits_up_to` | lot operator | same |
| `parking_lot_claim_refund` | depositor | none: Solana-only, after EVM `claim` |

### Accounts

| Account | Address | Holds |
|---|---|---|
| `DepositParkingLot` | `["parking_lot", vault]` | the queue's head and tail, pause flags, operator, allow-list count, totals |
| `UserListEntry` | `["parking_lot_user", parking_lot, account]` | one member of the lot's deposit allow list |
| escrow token account | `["parking_lot_escrow", lot]` | the parked collateral; the lot PDA is its authority |
| `DepositRequest` | `["deposit_request", lot, seq]` (`seq` as a little-endian `u128`) | one parked deposit; rent paid by the depositor |

One lot per vault: Move can create several and bind one, but its docs treat
the lot as 1:1 with the vault, and a PDA makes that structural.

**Parking.** `parking_lot_deposit` creates the request at sequence number
`lot.sequence_number + 1`, so a client reads the lot first. If someone else
parks in between, the address no longer matches and the transaction fails
with `ConstraintSeeds`; rebuild it and resend.

### Refunds that can't be delivered

A Sui transfer always lands, so Move refunds directly. An SPL transfer
doesn't if the destination is frozen (by the collateral's freeze authority),
closed, or requires a memo, and a failed transfer would abort the operator's
whole batch with the queue head stuck on it. So settlement checks the
depositor's collateral ATA first, and if it can't take the refund, leaves the
request open with `claimable` set and emits `RefundCreditedEvent`. The
depositor collects it later with `parking_lot_claim_refund`, into any of
their token accounts. This is the EVM lot's `claimable` pull payment.

The escrow always holds `total_pending_assets + total_claimable_assets`.

### Settlement accounts

`remaining_accounts` carries one group per slot, in sequence order from the
head:

| Slot | Accounts (all writable) |
|---|---|
| cancelled | its `DepositRequest` address, now empty |
| live | `DepositRequest`, depositor's wallet (gets the rent back), depositor's collateral ATA (for refunds), receiver's share ATA (for the shares), depositor's `VaultAccount` (for the deposit clock), and, only while the vault's deposit allow list is non-empty, the depositor's deposit-list entry (passed whether or not they are listed) |

The program derives each address and checks it, so a slot can't be skipped
or reordered. The receiver's share ATA must exist when the request is
forwarded; if it doesn't, the request is skipped and refunded, so operator
tooling should create missing ATAs in the same transaction first.

A batch settles at most **10 slots** (`MAX_DEPOSITS_PER_BATCH`), cancelled
ones included, and rejects more than 10 groups. Measured on a local
validator, 13 forwarded deposits from distinct depositors fit the 32 KB heap
and 14 don't. The sixth account a non-empty deposit allow list adds is
handled the same way settlement handles its seventh: the cap applies to the
measured account budget (10 x 5 = 50), so a batch settles 10 slots with the
list empty and 8 with it on.

Two client-side limits bite before the heap does, both re-measured at five
accounts per live slot:

- **Compute.** ~29,200 CU fixed plus ~23,100 a slot, so a full batch of 10
  costs ~260,600 and Solana's 200,000 default fits only 7 — the eighth slot
  fails with `exceeded CUs meter`. Settling a full batch means raising the
  limit with a `ComputeBudgetProgram.setComputeUnitLimit` instruction;
  300,000 is enough.
- **Transaction size.** A distinct depositor brings a whole group of five
  accounts, 165 bytes, so a legacy transaction fits only **3** of them (4
  need 1,241 of the 1,232 available). Slots from one depositor share four of
  their five accounts and cost 37 bytes each, so 10 of those fit in 1,079.
  Any batch past three distinct depositors needs an address lookup table.

**Cancelling at the head.** Move moves the head past the cancelled slot and
any settled slots right behind it. Here the caller passes those following
request addresses as `remaining_accounts`, and the head moves as far as they
reach. Passing none is fine; settlement walks past gaps anyway.

### Other differences

- **Error codes.** Move numbers the lot's errors 3000..=3011, which collides
  with `math`, so here they are 3100..=3111 (on chain 9100..=9111), named with
  a `ParkingLot` prefix.
- **`process_deposits_up_to`** settles at most one batch per call; repeat it
  with the same sequence number until the head reaches it.
- Move's view functions are plain account reads here.

## Quotes

The vault is not ERC-4626: the share price is the rate manager's
`Vault.rate`, not `totalAssets / totalSupply`, and redemption is an async
request settled by the operator (closer to ERC-7540). Solana also has no view
functions. To give integrators the familiar read side anyway, the program has
eight read-only instructions named after the ERC-4626 views. Each returns a
`u64` as return data and writes nothing.

| Instruction | ERC-4626 | Returns | Rounding |
|---|---|---|---|
| `total_assets()` | `totalAssets` | TVL, `share_supply / rate` | down |
| `convert_to_shares(assets)` | `convertToShares` | shares for `assets` | down |
| `convert_to_assets(shares)` | `convertToAssets` | collateral for `shares` | down |
| `preview_deposit(assets)` | `previewDeposit` | shares `deposit_asset` would mint | down |
| `preview_mint(shares)` | `previewMint` | collateral `mint_shares` would charge | up |
| `preview_redeem(shares)` | `previewRedeem` | estimated payout at the current rate | down |
| `preview_withdraw(assets)` | `previewWithdraw` | shares to give up for `assets` | up |
| `max_deposit(owner)` | `maxDeposit` | most collateral `owner` can deposit now | exact |
| `max_mint(owner)` | `maxMint` | most shares `owner` can mint now | exact |
| `max_redeem()` | `maxRedeem` | shares the owner can queue now | exact |
| `max_withdraw()` | `maxWithdraw` | collateral for `max_redeem` at the current rate | down |

Most take the same three read-only accounts: `config`, `vault`, `share_mint`.
`max_redeem` and `max_withdraw` also take the owner's receipt-token account —
the owner is read off it rather than passed as an argument, so the balance and
the identity cannot disagree.
Call them with `simulateTransaction`, which needs no signature or fee. With
the Anchor TS client that is `.view()`:

```ts
const shares = await program.methods
  .previewDeposit(new BN(1_000_000))
  .accounts({ config, vault, shareMint })
  .view();
```

Things to know:

- **Previews use the same helper as the real instruction**, so they match it
  exactly at the current rate. Like ERC-4626, they ignore pause, blacklist,
  deposit allow list and max-TVL limits. Check `max_deposit`/`max_mint` for those.
- **`preview_redeem` is an estimate.** Settlement pays at the rate in force
  when `process_withdrawal_requests` runs, less any withdrawal fee, and a
  skipped request returns the shares instead. The previews and
  `max_withdraw` are gross: the fee depends on the owner and on when the
  request settles. It equals the `estimated_withdraw_amount` stored on the
  request.
- **`max_deposit`/`max_mint` return 0** when the protocol or vault is paused,
  `owner` is blacklisted or a sub-account, or `owner` is missing from a
  non-empty deposit allow list. They ignore `owner`'s token
  balance, as ERC-4626 specifies.
- **No `withdraw`.** Redemption is share-denominated on every chain, so no
  instruction takes an asset amount. `preview_withdraw` is provided anyway,
  for surface parity with `EmberVault.sol`.
- **`max_redeem`/`max_withdraw` return 0** when the protocol or withdrawals
  are paused, the owner is blacklisted or missing from a non-empty
  withdrawal allow list, or the balance is below
  `min_withdrawal_shares` — under that floor no redemption succeeds, so any
  other answer would be a number that reverts. The withdrawal queue has no
  capacity limit, so it doesn't factor in.

### Where `EmberVault.sol` differs

These quotes are the reference semantics; the EVM vault has three deltas, all
tracked in BFE-1052:

| View | `EmberVault.sol` | Here |
|---|---|---|
| `maxDeposit` | ignores the blacklist, though it does check the pause | returns 0 for a blacklisted owner |
| `maxMint` | `convertToShares(remaining)`, which can overstate because TVL floors | exact |
| `maxRedeem` | raw `balanceOf`, ignoring the blacklist and `minWithdrawableShares` | 0 unless a redemption would actually succeed |

ERC-4626 requires `maxDeposit`/`maxMint` to factor in user-specific limits and
to not overestimate, so the difference is the EVM side's to close.

## Error codes

Anchor permits one `#[error_code]` enum per program, so the three Move error
namespaces fold into `EmberError`. Each variant's **discriminant is its Move
error code**, and Anchor emits `discriminant + 6000`:

| Move module | Move codes | On-chain codes |
|---|---|---|
| `admin` | 1000..=1008 | 7000..=7008 |
| `vault` | 2000..=2024 | 8000..=8024 |
| Solana-only | 2100..=2106 | 8100..=8106 |
| `math` | 3000..=3001 | 9000..=9001 |

So reading a Move code off a failed transaction is a subtraction. Three names
collide between `admin` and `vault` (`InvalidRate`, `InvalidFeePercentage`,
`SameValue`); Move separates them by module, a single enum cannot, so the
`admin` ones carry a `Protocol` prefix. Codes are unaffected.

Variants for the unported features are kept as placeholders so the numbering
does not drift when they land.

## Sequence numbers

`Vault.sequence_number` keeps Move's semantics exactly: **one event consumes
exactly one sequence number**. Two consequences that are easy to get wrong and
are covered by tests:

- `charge_accrued_platform_fees` bumps only when it actually emits. A window
  short enough to floor the fee to zero advances `last_charged_at` and returns
  without emitting or bumping, so indexers never see a stream of empty
  `VaultPlatformFeeCharged` events.
- `process_withdrawal_requests` bumps **once before the loop**. Every
  per-request `RequestProcessed` and the closing `ProcessRequestsSummary` share
  that one number, matching Move and EVM `AtomicLiquidity`.

## Building and testing

### Prerequisites

| Tool | Version used | Check |
|---|---|---|
| Anchor CLI | 1.2.1 | `anchor --version` |
| Rust | pinned by `rust-toolchain.toml` (1.89.0) | `rustc --version` |
| Solana CLI | any recent release | `solana --version` |

The Rust toolchain is pinned in-repo, so rustup installs the right one on
first build. Anchor crates resolve to 1.2.1.

### Running the tests

From this directory:

```sh
cd solana
cargo test
```

Expect **68 passing tests** in about a second. They are plain host-side Rust
tests — no validator, no `anchor build`, no network, no keypair.

Useful variations:

```sh
cargo test --lib                       # skip the (empty) doc-test pass
cargo test queue                       # substring match on the test name
cargo test state::tests::              # everything in one module
cargo test -- --nocapture              # show println!/msg! output
cargo test -- --list                   # list every test without running
```

### What the tests cover

All of it is logic that can be exercised without a runtime; the modules each
carry their own `#[cfg(test)] mod tests`.

| Module | Tests | What it pins down |
|---|---|---|
| `math.rs` | 8 | Fixed-point `mul`/`div`/`div_ceil`, floor-vs-ceil rounding, division by zero, and the `u128`/`u256` widening that keeps an over-`u64` TVL from failing on an exit path, and the saturating helpers |
| `common.rs` | 14 | Platform-fee accrual (a full year at 10% charges 10%, linearity, the three zero cases, short windows flooring to zero), the `u256` widening and saturation past `u64`, list-membership invariants, role-collision checks, and token-account deliverability: when a credit lands and when it does not (frozen, memo-required, confidential-credit-barring, wrong owner or mint, closed), and that minting ignores the two transfer-only extensions |
| `state.rs` | 43 | The queue against `queue.move` semantics — FIFO indices, head/tail reset on drain, no capacity limit, empty errors, the account layouts clients decode, and the request nonce surviving `VaultAccount.clear` — plus share/amount rounding asymmetry, TVL, pause, blacklist and deposit/withdrawal allow-list gates, withdrawal-fee math and the deposit clock's fixed offset, that `Vault` fits a CPI-created account, that its reserve fills a full vault's account and reads zero after lists shrink over old bytes, the sequence-number discipline on fee accrual, accrual saturating rather than failing, and that the `max_deposit`/`max_mint` quotes are exactly what the ceil max-TVL check allows |
| `instructions/create_vault.rs` | 12 | Mint extension checks against real Token-2022 layouts: a transfer hook (even with no hook program set) and a transfer fee are rejected on collateral; `Pausable` is rejected on both mints — on collateral because a paused *mint* is invisible to the deliverability check, which reads the token *account*; `PermanentDelegate` and classic mints are accepted |
| `instructions/parking_lot.rs` | 11 | Which parked deposits settlement forwards and which it skips (pauses, blacklist, role or sub-account receiver, zero shares, max TVL against a running share supply, arithmetic failure as a skip rather than an abort), and that a bound lot with an empty allow list still forwards |
| `instructions/permissioned.rs` | 5 | Freeze, thaw and seize against real Token-2022 account layouts |
| `errors.rs`, `events.rs` | 4 | That error codes and event discriminators are stable |

Not covered: anything needing a runtime — CPI token movement, PDA derivation
against a live ledger, `remaining_accounts` handling in
`process_withdrawal_requests`, and the account constraints in each
`#[derive(Accounts)]`. Those need integration tests; see below.

### Building the program

```sh
yarn build            # anchor build --ignore-keys: SBF program -> target/deploy/ember_vaults.so, IDL -> target/idl/
cargo check           # faster, host target only, no SBF
cargo clippy --lib --all-targets
```

Plain `anchor build` fails with `Program ID mismatch` unless
`target/deploy/ember_vaults-keypair.json` is the keypair for `declare_id!`.
That file is gitignored and only the key holder has the real one; on a fresh
clone Anchor generates a random one that can never match. `--ignore-keys`
skips that check. The program id is `declare_id!`, and nothing about the
build needs the private key. Don't run `anchor keys sync` to "fix" the error:
it rewrites `declare_id!` to the local keypair's address.

`yarn build` is the one that catches SBF-specific problems that `cargo
check` cannot — most importantly the 4 KB stack frame limit, which is why the
large accounts in this program are `Box`ed.

`anchor test` is wired to `cargo test` via `[scripts]` in `Anchor.toml`, but
it also builds and spins up a local validator first. Since every test here is
host-side, there is no reason to use it until integration tests exist — run
`cargo test` directly.

### Adding integration tests

The Anchor 1.x template uses [litesvm](https://github.com/LiteSVM/litesvm),
which runs the built `.so` in-process without a validator. The dev-dependencies
are not yet declared; to add them, put this in
`programs/ember-vaults/Cargo.toml`:

```toml
[dev-dependencies]
litesvm = "0.10.0"
solana-message = "3.0.1"
solana-transaction = "3.0.2"
solana-signer = "3.0.0"
solana-keypair = "3.0.1"
```

Tests then live in `programs/ember-vaults/tests/` and load the program with
`svm.add_program(ember_vaults::id(), include_bytes!("../../../target/deploy/ember_vaults.so"))`,
so `yarn build` has to run before `cargo test`.

### Troubleshooting

**`sparse registry url must end in a slash`**

```
error: failed to get `anchor-lang` as a dependency of package `ember-vaults`
Caused by: sparse registry url must end in a slash `/`:
  sparse+https://<registry-host>/cargo
```

A sparse registry entry in `~/.cargo/config.toml` is missing its trailing
slash. Cargo rejects the URL outright, which breaks every Rust project on the
machine, not just this one. Fix it there:

```toml
[registries.socket]
index = "sparse+https://<registry-host>/cargo/"
#                                            ^ required
```

If some tooling rewrites that file and the slash keeps disappearing, override
per invocation instead:

```sh
CARGO_REGISTRIES_SOCKET_INDEX="sparse+https://<registry-host>/cargo/" cargo test
```

**`Could not resolve host`** for that registry

The registry proxy is internal to the organisation — connect to the VPN. Once
the dependencies are in `~/.cargo/registry`, `cargo test --offline` works
without it.

**`Stack offset of N exceeded max offset of 4096`**

An SBF stack frame overflowed, almost always because a large account is
deserialized onto the stack. Wrap it in `Box` in the `#[derive(Accounts)]`
struct — `Box<Account<'info, Vault>>`. Only `yarn build` (`anchor build`) reports this;
`cargo check` will not.

**`Multiple error definitions are not allowed`**

Anchor permits one `#[error_code]` enum per program. Add variants to
`EmberError` rather than declaring a second enum — see *Error codes* above for
how the numbering is kept aligned with Move.

## Deploying

[`scripts/deploy.ts`](scripts/deploy.ts) deploys the program to any of the
four clusters. Install the Node tooling once:

```sh
yarn install
```

Yarn 4, pinned in `.yarnrc.yml` and committed under `.yarn/releases/`, as in
`evm/`. Any `yarn` on PATH delegates to it, so no separate install is needed.

Then:

```sh
yarn deploy --cluster localnet
yarn deploy --cluster devnet --wallet ~/.config/solana/devnet.json
yarn deploy --cluster mainnet --dry-run     # full plan, deploys nothing
yarn deploy --help
```

For a local chain to deploy to, see
[Running a local Solana validator](docs/running-a-local-validator.md). For
the whole sequence, from deploy to a working vault, see
[Deploying a token and a vault](docs/deploying-a-token-and-vault.md).

### The deployment manifest

Every deploy step records what it created in
`deployments/<cluster>.json`, committed to the repo the way the EVM side keeps
`deployments/<network>-deployment.json`. `slot` stands in for EVM's
`deploymentBlockNumber`.

```sh
yarn deployment --cluster devnet            # show what is recorded
yarn deployment --cluster devnet --verify   # read it all back from the chain
```

Each script merges into its own section, so creating a second vault leaves the
program and protocol records untouched, and re-running a step is idempotent.
The file is written atomically, so an interrupted script cannot truncate it.

`vaults` is keyed by the vault's name in lowerCamelCase — `"Ember USD Beta"`
files as `emberUsdBeta` — which is how the EVM manifests key
`contracts.vaults`. The name itself is in the record, and `--vault` accepts
either, matched on letters and digits alone: `emberUsdBeta`, `"Ember USD
Beta"` and `ember-usd-beta` are one vault.

Deriving the key is what makes two names that differ only in case, padding or
punctuation collide in the map instead of becoming two records nothing can
tell apart, and `yarn create-vault` refuses a name the cluster already
records — unless that record's vault is gone from chain, which is a stale file
rather than a clash and is replaced with a warning.

The name is mutable on chain (`update_vault_name`) where the share mint is
not, so code holding an address looks the record up by `shareMint`, and
`--verify` reports a key that no longer derives from its record's name.

`deployedAt` and `deploySlot` are written on the **first** deploy and never
rewritten — an upgrade lands in `lastUpgradedAt`/`lastUpgradeSlot` instead.

`program.gitCommit` is the commit the deployed binary was built from,
rewritten by every deploy and upgrade. It is what the next upgrade's
compatibility check compares against (see *Upgrading*). Commit the manifest
after each deploy, or the next person upgrades against a stale base. If the
program sources had uncommitted changes at build time, `gitDirty: true` marks
the commit as approximate; on mainnet `yarn deploy` refuses to build from
uncommitted program sources at all.
That matters because the chain-events listener backfills from the first
deploy, so its `START_SLOT` must not move under it.

`--verify` reads every recorded address back and reports anything that
disagrees: a program upgraded out of band, an admin handed over, a guardian
set, a vault that no longer exists. It exits non-zero on a mismatch, so CI can
run it. The manifest is a record, never a source of truth — the chain is.

### `--cluster` is required on purpose

The Solana CLI reads its default cluster from
`~/.config/solana/cli/config.yml`, and on a developer machine that is very
often `mainnet-beta`. The script never consults it, so a forgotten flag is an
error rather than a production deploy. `localhost`/`local` and `mainnet-beta`
are accepted as aliases.

### What it checks before spending anything

| Check | Why |
|---|---|
| Program id agrees across the keypair, `declare_id!` and `[programs.<cluster>]` | `declare_id!` is compiled into the binary, so a mismatch deploys a program that rejects every one of its own instructions |
| Cluster reachable | Fails in a second instead of after a full rebuild — and names `solana-test-validator` when localnet is down |
| Program already on chain | Decides initial deploy vs upgrade, and reports which |
| Upgrade authority matches the wallet | Read from the ProgramData account over RPC. A mismatch is refused locally rather than burning a rejected transaction |
| Program is not immutable | A `--final` program can never be upgraded; that needs a new program id |
| Balance against rent | Warns, with the airdrop command on devnet/localnet |
| Program keypair exists | Never auto-generated on mainnet; elsewhere needs `--allow-new-program-id`, since generating one changes the program id |

Mainnet additionally requires typing `deploy to mainnet` in full. `--yes`
suppresses the prompt on every other cluster but is deliberately ignored
there.

Use `--dry-run` to run every check and print the plan without deploying. It is
read-only and safe to point at mainnet.

### Options

| Flag | Effect |
|---|---|
| `-c, --cluster <name>` | **Required.** `localnet`, `devnet`, `testnet` or `mainnet` |
| `-w, --wallet <path>` | Payer and upgrade authority. Default: `[provider] wallet` in `Anchor.toml` |
| `-k, --program-keypair <path>` | First deploy only; upgrades ignore it. Default: `target/deploy/ember_vaults-keypair.json` |
| `--skip-build` | Deploy the existing `.so` without rebuilding |
| `--no-idl` | Skip publishing the IDL (Anchor skips it on localnet regardless) |
| `--dry-run` | Check everything, deploy nothing |
| `-y, --yes` | Skip confirmation. Ignored on mainnet |
| `--allow-new-program-id` | Permit generating a missing program keypair. Never on mainnet |
| `--upgrade-base <ref>` | Upgrades: commit to check compatibility against. Default: `program.gitCommit` in the manifest |
| `--accept <id>` | Upgrades: acknowledge a deliberate breaking finding. Repeatable |
| `--skip-upgrade-check` | Upgrades: don't check compatibility. Never on mainnet |

### The program keypair

The program id is `declare_id!` in `programs/ember-vaults/src/lib.rs`, and
every `[programs.*]` entry in `Anchor.toml` must match it. The deploy script
checks both.

The program keypair (`target/deploy/ember_vaults-keypair.json` by default)
is the private key for that address. **It is needed only for the first deploy
to a cluster**, where its signature creates the program. Upgrades are
authorised by the **upgrade authority** alone, so the script upgrades by
program id and ignores the keypair. A stale local keypair for some other id
only produces a warning. In practice:

- **Building** never needs it (`yarn build`).
- **Upgrading** needs the upgrade authority's key, via `--wallet` or
  `EMBER_WALLET`. Losing *that* key means the program can never be upgraded
  again.
- **A first deploy** to a new cluster needs the real program keypair. `target/`
  is gitignored, so restore it from the team's key store. The script refuses
  a keypair whose address isn't `declare_id!`.

To move to a new program id, generate a keypair, set `declare_id!` and every
`[programs.*]` entry in `Anchor.toml` to its address, then deploy.

### Upgrading

An upgrade replaces the program's bytecode and leaves every account exactly as
it was: same program id, same PDAs, same bytes. `yarn deploy` against a
cluster where the program already exists does this, signed by the upgrade
authority. The runtime only checks that the authority signed and that
ProgramData is big enough (`solana program extend` first if the binary grew).
It checks nothing about whether the new code can still read the old data.
That part is on us.

What may and may not change in an upgrade, and why, is
[Upgrade rules](docs/upgrade-rules.md). CI enforces the machine-checkable part
of it on every pull request.

**`yarn deploy` checks compatibility before every upgrade.** It compares the
IDL it just built with the IDL of the commit recorded as deployed
(`program.gitCommit` in `deployments/<cluster>.json`). If anything would
break, it stops before the confirmation prompt, having spent nothing:

```sh
yarn deploy --cluster mainnet --dry-run     # shows the plan and the check's findings
yarn deploy --cluster mainnet               # checks, then upgrades
```

To check without deploying, for example in CI or before opening a PR:

```sh
yarn check-upgrade --cluster mainnet        # against the commit recorded as deployed there
yarn check-upgrade --base <git-ref>         # against any commit
yarn check-upgrade --base-idl old.json      # against an IDL you already have
```

A manifest written before commits were recorded has no `gitCommit`. Then
`yarn deploy` asks for `--upgrade-base <commit>` (or, off mainnet,
`--skip-upgrade-check`), and records the commit for next time.

The check builds both IDLs (host-side, about 20 seconds) and reports, in three groups:

| Group | Examples | Fails the check |
|---|---|---|
| Breaks existing accounts | an account's fields reordered, retyped, appended or removed; a nested type changed; an account renamed (new discriminator); a PDA seed changed | yes |
| Breaks clients and indexers | an instruction's args or account list changed, or an account newly writable/signer; an event changed or dropped; an error renumbered | yes |
| Check | a field renamed; new instructions, accounts or events; event fields appended | no |

**Appending a field to an account is not safe.** Existing accounts were
allocated at the old size. A fixed-size account can't hold the new field at
all, and one with `Vec` fields fails once those fill. It needs a migration
that reallocs existing accounts first.

**`Vault` has room to grow without that.** It ends in `_reserved`, 512 bytes
written as zeros on every save. A new field comes out of the front of it, with
the array shrunk by the field's width, so the encoding stays the same size and
every existing vault reads the field as zero. Two rules follow:

- **Carve, never append.** A vault is allocated at its maximum size, so when a
  list or the name shrinks, the old bytes stay behind after the new end. A
  field appended after `_reserved` sits on those bytes, and an operator chose
  them by editing the lists.
- **A carved field must be safe at zero,** because that is what every vault
  created before it holds.

When a breaking change is deliberate, for example because the cluster holds
no live data of that type, acknowledge it with `--accept <id>` so the check
passes. Both `yarn deploy` and `yarn check-upgrade` take it. The id is printed
with each finding, and a prefix covers everything under it:
`--accept "account VaultAccount"` covers every `VaultAccount` finding.

**What it can't see,** because the IDL doesn't record it:

- **`remaining_accounts` shapes.** For example, settlement going from 3 to 5
  accounts per request.
- **Account sizes.** Raising a `max_len`, such as
  `MAX_PENDING_REQUESTS_PER_ACCOUNT`, leaves existing accounts too small for
  the new maximum: they fail once they grow past the old one.
- **Behaviour.** Changed checks, limits or meanings.

Review those by hand.

### After deploying

The program is live but inert until `initialize_protocol` has run once against
that cluster. It creates the `ProtocolConfig` PDA that every other
instruction reads, setting the protocol admin, fee recipient and rate bounds.
[`scripts/initialize-protocol.ts`](scripts/initialize-protocol.ts) does it:

```sh
yarn initialize-protocol --cluster localnet
yarn initialize-protocol --cluster mainnet --wallet ~/keys/admin.json --dry-run
```

It takes the same `--cluster`, `--wallet`, `--dry-run` and `--yes` flags as
`yarn deploy`, plus `-p, --program-id` to override `Anchor.toml` and
`-u, --url` for a different RPC endpoint. Mainnet needs `initialize mainnet`
typed in full.

- **Only the program's upgrade authority can call it**, so `--wallet` must be
  that key. Nobody else can claim the protocol by calling it first.
- **The protocol admin is a separate signer**, the same wallet by default.
  Pass `--admin <keypair>` to use a different key. The admin is also the
  initial fee recipient, which `update_platform_fee_recipient` can change
  later. The role can be handed over with `transfer_protocol_admin` and
  `accept_protocol_admin`.
- If the config already exists, the script prints it and exits 0 when the
  admin is your wallet, or fails loudly when it is someone else's.

### Creating a collateral token

Skip this if the vault uses an existing token such as USDC. For a test
token, or a token of your own,
[`scripts/create-collateral-mint.ts`](scripts/create-collateral-mint.ts)
creates one from a JSON file:

```sh
yarn create-collateral-mint --cluster localnet
yarn create-collateral-mint --cluster devnet --dry-run
```

One transaction creates the mint, its metadata, the recipient's token
account, mints the initial supply, and hands the mint authority to its final
holder. By default it creates a classic SPL Token mint. Classic mints have no
on-chain name or symbol, so those go in a [Metaplex Token
Metadata](https://developers.metaplex.com/token-metadata) account, which
wallets and explorers read. `--token-2022` creates the mint under Token-2022
instead, with its name, symbol and URI in the mint's own metadata extension
(found through a metadata pointer to the mint itself) and no other extension:
Metaplex's `CreateMetadataAccountV3` refuses Token-2022 mints.

Copy [`.env.example`](.env.example) to `.env` and fill in the `EMBER_TOKEN_*`
section. Only `name`, `symbol` and `decimals` are required:

| Key | Default | Notes |
|---|---|---|
| `name` | required | Up to 32 bytes |
| `symbol` | required | Up to 10 bytes |
| `decimals` | required | 0 to 255; usually 6 or 9 |
| `uri` | `""` | Up to 200 bytes. Link to an off-chain JSON with the logo and description, in the [Metaplex fungible token format](https://developers.metaplex.com/token-metadata/token-standard#the-fungible-standard) |
| `initialSupply` | `"0"` | Whole tokens, converted exactly at `decimals` |
| `initialSupplyRecipient` | payer | Receives the initial supply in its associated token account |
| `mintAuthority` | payer | Who can mint more later. `null` revokes it after the initial mint, fixing the supply for good |
| `freezeAuthority` | `null` | Who can freeze token accounts. See below |
| `updateAuthority` | payer | Who can edit the metadata |
| `isMutable` | `true` | `false` locks the name, symbol and URI for good |

Royalties, creators, collections and uses are NFT features with no meaning
for a fungible token, so the script always leaves them empty.

#### Setting the guardian

[`scripts/guardian.ts`](scripts/guardian.ts) reads and sets the protocol
guardian, which is protocol-wide rather than per vault:

```sh
yarn guardian show  --cluster testnet
yarn guardian set   --cluster testnet --operator      # or --guardian <pubkey>
yarn guardian clear --cluster testnet
```

Admin-signed, and it records the result in the deployment manifest so
`deployment --verify` does not report the change as drift.

The guardian is a **second key for the emergency controls** — the protocol-wide
pause, per-vault pauses, and the blacklist — so an incident does not wait on the
admin. Each of those takes a boolean, so the guardian can **unpause as well as
pause**, including lifting what the admin set. It is a second admin for those
three, not a one-way brake. It cannot rotate itself, and cannot touch roles,
rates, fees or funds.

Until one is set, every guardian-gated call fails `Unauthorized`, so clearing
is a real loss of the emergency path rather than a no-op.

#### Handing the token out

[`scripts/mint.ts`](scripts/mint.ts) mints more of an existing token to
anyone, which is how testers get collateral once the mint exists:

```sh
yarn mint --cluster testnet --to <pubkey> --amount 10000
yarn mint --cluster testnet --to <pubkey> --amount 10000 --dry-run
```

The mint defaults to the only token in `deployments/<cluster>.json`; name one
with `--mint` when a cluster has several. The wallet must still hold the mint
authority, so a token created with `mintAuthority: null` cannot be topped up —
that is permanent.

The recipient's associated token account is created when missing and paid for
by the wallet, so a brand-new address works in one transaction. It then holds
tokens but no SOL, and cannot transact until someone funds it.

**It refuses to run on mainnet.** Minting collateral is a property of test
deployments; real collateral is bridged or bought.

As with the other scripts, it validates everything, simulates before sending,
and checks the result on chain. `--dry-run` stops after the simulation,
`--mint` names the token when a cluster has several, `--to` and `--amount`
say who gets how much, and `--url` overrides the RPC endpoint. The options
that shape a NEW mint — `--mint-keypair`, `--no-metadata`, `--token-2022` —
belong to `create-collateral-mint`, below; `yarn mint` rejects them.

Two things to know:

- **Leave `freezeAuthority` null.** A freeze authority can freeze any account
  holding the token, including a vault's custody account, which would lock
  every deposit in that vault. The script warns when one is set.
- **A local validator doesn't include Metaplex.** Start it with the program
  cloned from mainnet (see
  [Running a local Solana validator](docs/running-a-local-validator.md)), or
  pass `--no-metadata`. Devnet, testnet and mainnet already have it.

### Creating a vault

[`scripts/create-vault.ts`](scripts/create-vault.ts) creates a vault from a
JSON file of parameters:

```sh
yarn create-vault --cluster localnet
yarn create-vault --cluster mainnet \
  --protocol-admin ~/keys/admin.json --dry-run
```

`create_vault` needs a share mint whose mint authority is already the vault
PDA, and the PDA is derived from the mint's address. The script generates
the mint keypair, derives the PDA, and sends one transaction that creates the
mint (collateral's decimals, no freeze authority), names it, and then creates
the vault. Either all of it lands or none of it does.

Two config keys decide what the shares can be subjected to, and both are
fixed when the mint is created — neither can be turned on for a vault that
already exists:

| | `permissioned` | `seizable` | Share mint | Vault can |
|---|---|---|---|---|
| default | `false` | `false` | classic SPL, no freeze authority | nothing |
| freeze only | `true` | `false` | classic SPL, freeze authority = vault | freeze, thaw |
| full | `true` | `true` | **Token-2022**, freeze authority **and** permanent delegate = vault | freeze, thaw, seize |

`seizable` requires `permissioned`, and switches the share mint to Token-2022:
seizure runs on a permanent delegate, which only Token-2022 carries and which
can only be set while the mint is being initialized. `--share-token-2022` asks
for the same token program without the delegate. The script writes whichever
extensions apply in the order the token program demands — `createAccount`,
`InitializePermanentDelegate`, `InitializeMetadataPointer`, `InitializeMint2`,
then the metadata — so there is nothing to provision by hand:

```sh
EMBER_VAULT_PERMISSIONED=true EMBER_VAULT_SEIZABLE=true \
  yarn create-vault --cluster devnet --dry-run
```

You can still **adopt** a mint you provisioned yourself: pass it with
`-m/--share-mint-keypair` and, if it already exists on chain, the script skips
creation and verifies it instead — owner, supply, decimals against the
collateral, both authorities, and the permanent delegate. That is the path for
a vanity address, metadata written elsewhere, or extensions this script does
not write. Metadata is not written on that path, since the mint authority is
already the vault PDA and only the program can sign for it — the configured
name and symbol are instead checked against the mint before anything is sent,
reading the Token-2022 extension or the Metaplex account as the mint requires.

**A Token-2022 share mint cannot use Metaplex.** `CreateMetadataAccountV3`
refuses one outright — verified against the mainnet program cloned into a
validator, which fails with `0x99`. So a Token-2022 share mint, whether
`seizable` or `--share-token-2022` asked for it, carries its name and symbol
in its own `TokenMetadata` extension, found through a `MetadataPointer` at the
mint itself. That needs no Metaplex program at all, which is also why these
vaults can be created on a bare local validator while a classic one with
metadata cannot.

See [`scripts/permissioned.ts`](scripts/permissioned.ts) for operating one;
`yarn permissioned show` reports which of the three rows above a live vault
is.

Parameters come from the environment, not flags, so the values for a real
cluster can be reviewed and committed. Fill in the `EMBER_VAULT_*` section of
`.env`:

| Key | Format | Example |
|---|---|---|
| `name` | up to 64 bytes | `"Ember USDC Vault"` |
| `collateralMint` | pubkey of an SPL Token **or** Token-2022 mint. Mints with a transfer fee or a transfer hook are rejected on chain; vet `PermanentDelegate` and freeze authority yourself | |
| `admin`, `operator` | pubkeys, must differ | |
| `subAccounts` | optional pubkey array, at most 14 at creation | `[]` |
| `feePercentage` | annual %, up to the protocol max (10% by default) | `"1.5"` |
| `maxRateChangePerUpdate` | %, above 0 and below 100 | `"1"` |
| `rateUpdateInterval` | ms, or `s`/`m`/`h`/`d`; within the protocol bounds (1h to 1d by default) | `"1h"` |
| `maxTvl` | whole collateral tokens | `"1000000"` |
| `minWithdrawalShares` | whole share tokens | `"10"` |
| `rateManager` | optional pubkey, must differ from `admin`, `operator` and every sub-account. Unset leaves the rate frozen until the admin calls `update_vault_rate_manager` | |
| `shareSymbol` | **required**, up to 10 bytes | `"emUSDC"` |
| `shareName` | up to 32 bytes, defaults to `name` | `"Ember USDC"` |
| `shareUri` | optional, up to 200 bytes | |
| `shareUpdateAuthority` | optional pubkey, defaults to `admin` | |
| `shareMutable` | optional, defaults to `true` | |

Amounts are converted exactly at the mint's decimals; a value with more
decimal places than the mint is rejected rather than rounded. Unknown keys
are rejected too, so a typo cannot silently drop a setting.

Before sending, the script checks every value against the same rules as
`create_vault` and the live `ProtocolConfig`, checks that the signer is the
protocol admin, and simulates the transaction. `--dry-run` stops after the
simulation. The other flags match the other scripts: `--wallet` is the payer,
`--protocol-admin` the admin keypair if it differs, and
`--share-mint-keypair` lets you supply the mint keypair, for example a vanity
address.

Three things to know:

- **`minWithdrawalShares` is the spam guard for the withdrawal queue.** The
  queue has no size limit, but it is FIFO, so a tiny minimum lets someone
  queue many dust requests ahead of everyone else and delay their redemptions
  until the operator settles the dust.
- **The share token gets its name and symbol here, and only here.** A classic
  SPL mint has no room for either, so they go in a [Metaplex Token
  Metadata](https://developers.metaplex.com/token-metadata) account written in
  the same transaction — the counterpart of EVM's
  `__ERC20_init(params.name, params.receiptTokenSymbol)`. Writing it needs the
  mint authority's signature, so the payer holds that authority across the
  metadata instruction and hands it to the vault PDA immediately after.
  `create_vault` re-checks `mint_authority == vault` at the end of the same
  transaction, so a mint that never reached the vault cannot survive.
  `--no-metadata` skips it, leaving a share token wallets show only by mint
  address; a local validator needs it, since it has no Metaplex program.
  `--share-token-2022` creates the share mint under Token-2022, with the name
  and symbol in its own metadata extension instead of Metaplex, and no other
  extension. Collateral and shares are independent, so all four combinations
  of classic and Token-2022 work.
- **Sub-accounts are limited by transaction size, not by the program.** The
  program's own cap is 16, but Solana's 1,232-byte transaction limit bites
  first and the share token's name, symbol and URI are sent inline. Measured
  on devnet: 12 with `--no-metadata`, about 5 with a name and symbol, and 3
  with a 64-byte URI as well. Create the vault with fewer and add the rest
  with `set_sub_account`; the script fails before sending and says so.

## Using a vault

Once a vault exists, `yarn deposit` and `yarn withdraw` exercise it. Both take
`--cluster`, resolve the vault from `deployments/<cluster>.json` when it holds
exactly one (`--vault <name|share mint|vault account>` otherwise), and
simulate before sending;
`--dry-run` stops after the simulation.

```sh
yarn deposit  --cluster devnet --amount 10000
yarn withdraw redeem  --cluster devnet --shares 5000
yarn withdraw list    --cluster devnet
yarn withdraw process --cluster devnet --count 4
yarn rate show --cluster devnet
yarn rate set  --cluster devnet --rate 99
```

**Deposits are synchronous, withdrawals are not.** `deposit` mints shares in
the same transaction. `redeem` only moves shares into the vault's escrow and
appends a request; no collateral moves and no shares burn until the operator
runs `process`, which settles the queue in FIFO order. That is the Move
design, not a limitation of these scripts — the operator may need to pull
funds back from sub-accounts before a payout can be covered.

Three things worth knowing:

- **`process` is operator-signed.** It takes the operator keypair from
  `--operator` or `$EMBER_OPERATOR`, and fails early if that key is not the
  vault's operator rather than letting the chain reject it.
- **Request accounts cannot be derived.** They are keyed by owner and nonce,
  so `list` and `process` enumerate the program's `WithdrawalRequestAccount`s
  and sort by queue index. Each is still checked against the queue head on
  chain, so a wrong order is rejected, not settled out of turn.
- **A batch is limited by transaction size.** Each request contributes five
  accounts, which is four requests from distinct owners in a legacy
  transaction. Use `--count` to settle fewer, or an address lookup table for a
  full batch. `process` fails before sending and says so.

A request whose receiver cannot be paid — blacklisted, de-listed, or holding
an unusable token account — is skipped and its shares returned, rather than
retried forever at the head of the queue.

The return itself cannot be refused either. Token-2022 lets a holder close
their own account to incoming transfers (`MemoTransfer`, set with
`Reallocate` + `EnableMemoTransfer`, needing nothing from the vault), which
would make the share return fail inside its CPI and take the whole batch with
it — queued, cancelled, then closed, by one holder, over their own account.
When the destination will not take a transfer, settlement burns the pending
shares and mints the same number to the owner instead: `mint_to` consults
neither that extension nor confidential-transfer credits, and the supply ends
exactly where a transfer would have left it.

### The rate runs inverse to share value

`rate` is shares per unit of collateral in 1e9 fixed point, so a share
redeems for `1 / rate`. A vault that has earned yield **lowers** its rate, so
each share buys back more collateral:

| rate | 1,000 collateral buys | 1 share redeems for |
|---|---|---|
| 100% | 1,000 shares | 1.000000 |
| 99% | 990 shares | 1.010101 |

Three bounds apply, and `yarn rate set` checks all of them before sending:
the protocol's `min_rate`/`max_rate`, the vault's
`max_rate_change_per_update` measured against the *current* rate, and
`rate_update_interval` since the last move.

Lowering the rate does not create value, it only promises it. Total claimable
is `supply / rate`, so dropping the rate while the vault's balance is
unchanged leaves a shortfall that the last redeemers would hit. In production
the order is the other way round: deploy to strategies, earn, bring the funds
back, then move the rate to reflect what arrived.

## Layout

```
scripts/
├── common.ts             # shared CLI, output, keypair and encoding helpers
├── check-upgrade.ts      # CLI: is the working tree a safe upgrade of a deployed commit?
├── upgrade-compat.ts     # the IDL comparison rules, shared with deploy.ts
├── deploy.ts             # cluster-aware deploy with preflight checks
├── initialize-protocol.ts  # one-shot ProtocolConfig setup
├── create-collateral-mint.ts  # SPL token + Metaplex metadata, from .env
├── create-vault.ts       # share mint + metadata + vault, from .env
├── deposit.ts            # deposit collateral, receive shares
├── withdraw.ts           # redeem / list / process the withdrawal queue
├── rate.ts               # show / set the vault rate
├── vault.ts              # decode Vault, VaultAccount and queue state
├── metadata.ts           # Metaplex Token Metadata, shared by both
├── deployments.ts        # typed per-cluster manifest, read and merge
└── deployment.ts         # print or verify a cluster's manifest

.env.example              # every EMBER_* key the scripts read

deployments/
└── <cluster>.json        # what is deployed where, written by the scripts

programs/ember-vaults/src/
├── lib.rs            # #[program] entry points, one per Move public fun
├── state.rs          # Vault, Rate, PlatformFee, VaultAccount, WithdrawalQueue, ProtocolConfig
├── events.rs         # #[event] structs, fields verbatim from events.move
├── errors.rs         # EmberError, numbered against the Move constants
├── math.rs           # port of math.move (u256 intermediate via `uint`)
├── common.rs         # port of common.move
├── constants.rs      # seeds, capacities, protocol defaults
└── instructions/
    ├── protocol.rs      # admin.move
    ├── create_vault.rs
    ├── vault_admin.rs   # roles, sub-accounts, blacklist, pause, name, TVL
    ├── rate.rs
    ├── deposit.rs
    ├── withdraw.rs      # redeem, cancel, operator withdrawal
    ├── process.rs       # settlement + process_request internals
    ├── quote.rs         # read-only ERC-4626-style quotes (Solana-only)
    ├── parking_lot.rs   # deposit_parking_lot.move: park, cancel, claim, process
    └── fee.rs
```
