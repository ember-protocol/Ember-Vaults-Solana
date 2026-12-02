/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Port of `ember_vaults::common`.
//!
//! Like the Move module, this holds no state and takes no vault-typed
//! parameters: primitives in, primitives or errors out.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address_with_program_id;
use anchor_spl::token_2022::spl_token_2022::extension::{
    confidential_transfer::ConfidentialTransferAccount, memo_transfer::MemoTransfer,
    BaseStateWithExtensions, StateWithExtensions,
};
use anchor_spl::token_2022::spl_token_2022::state::{Account as SplTokenAccount, AccountState};

use crate::errors::EmberError;
use crate::math::{self, U256};

/// Denominator for the annualized platform-fee math.
///
/// `1e9 (rate precision) * 365 d * 24 h * 60 m * 60 s * 1000 ms`, so that
/// `(tvl * fee_pct_1e9 * elapsed_ms) / FEE_DENOMINATOR` lands in the vault's
/// collateral-decimal scale.
pub const FEE_DENOMINATOR: u128 = 31_536_000_000_000_000_000;

/// Returns [`FEE_DENOMINATOR`] so callers can compose against the same constant
/// without redeclaring it.
pub fn fee_denominator() -> u128 {
    FEE_DENOMINATOR
}

/// Requires `account` to be the canonical associated address for
/// `(owner, mint, token_program)`, making a mismatch caller error rather
/// than a state condition.
///
/// **Not a program-wide invariant.** It applies where an account is named on
/// one side of a deferred operation and supplied by someone else on the
/// other, so its address has to be a function of the request rather than of
/// whatever the operator passes later. In one place because five sites
/// depend on it being identical: redeeming and parking pin the payout and
/// share accounts while the owner is still signing, and withdrawal
/// settlement and the parked-deposit forward (refund and shares) rederive
/// them afterwards with no owner present.
///
/// Where the owner signs for their own account there is nothing to defer, so
/// those paths check owner and mint and take any account that matches:
/// `DepositAsset` does, and so does the withdrawal return leg - deliberately,
/// so that a closed payout account cannot wedge the queue behind it. Escrow
/// and custody accounts are program-derived addresses, not associated ones.
///
/// Deriving rather than reading the owner and mint off whatever was passed
/// is what keeps "operator passed the wrong account" an abort while leaving
/// "nothing at the right address" to each caller's own liveness check,
/// which is the distinction the two queues route on.
pub fn require_associated_address(
    account: &Pubkey,
    owner: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> Result<()> {
    require_keys_eq!(
        *account,
        get_associated_token_address_with_program_id(owner, mint, token_program),
        EmberError::AccountMismatch
    );
    Ok(())
}

/// Platform fee accrued on `tvl` over `current_time - last_charged_at` ms at
/// `fee_percentage` (1e9 = 100% per year).
///
/// Returns `0` when no time has elapsed, the fee percentage is zero, or the
/// vault is empty; the caller advances `last_charged_at` regardless.
///
/// The division floors, so a window too short to accrue one whole base unit
/// charges nothing and that fraction is discarded rather than carried. Audit
/// issue 1 names this, and it is left as-is on all three chains deliberately —
/// see `charge_accrued_platform_fees` for the arithmetic behind that call.
///
/// `tvl` is taken as `u128` so a TVL above `u64::MAX` (large, low-rate vault)
/// does not fail here: this runs on every exit path and a failure would lock
/// funds. The `u256` intermediate is load-bearing for the same reason —
/// `tvl * fee_percentage * elapsed_ms` can exceed `u128` while the
/// post-division fee still fits `u64`. A fee that does not fit `u64` saturates
/// rather than failing (audit L-2): it is unrecordable in the `u64` ledger
/// anyway, and failing here would lock the vault.
pub fn compute_platform_fee_delta(
    tvl: u128,
    fee_percentage: u64,
    last_charged_at: u64,
    current_time: u64,
) -> Result<u64> {
    if current_time <= last_charged_at || fee_percentage == 0 || tvl == 0 {
        return Ok(0);
    }
    let elapsed_time_ms = current_time - last_charged_at;
    let numerator = U256::from(tvl) * U256::from(fee_percentage) * U256::from(elapsed_time_ms);
    Ok(math::saturating_cast_u256_to_u64(
        numerator / U256::from(FEE_DENOMINATOR),
    ))
}

/// Adds (`status = true`) or removes (`status = false`) `account` from
/// `accounts`, enforcing list-membership invariants.
///
/// Mirrors `vault::update_accounts` — which uses the vault's own error codes
/// rather than `common`'s, so this does too.
///
/// Errors:
/// - [`EmberError::InvalidAccount`] if `account` is the default pubkey (Move `@0`)
/// - [`EmberError::AlreadyExists`] if adding an account already in the list
/// - [`EmberError::InvalidRequest`] if removing an account not in the list
/// - [`EmberError::CapacityExceeded`] if adding past `capacity` (Solana-only;
///   Move's `vector` grows on demand)
pub fn update_accounts(
    accounts: &mut Vec<Pubkey>,
    account: Pubkey,
    status: bool,
    capacity: usize,
) -> Result<()> {
    require!(account != Pubkey::default(), EmberError::InvalidAccount);

    let index = accounts.iter().position(|a| *a == account);

    if status {
        require!(index.is_none(), EmberError::AlreadyExists);
        require!(accounts.len() < capacity, EmberError::CapacityExceeded);
        accounts.push(account);
    } else {
        let index = index.ok_or(EmberError::InvalidRequest)?;
        accounts.remove(index);
    }

    Ok(())
}

/// Asserts that `candidate` is non-default, distinct from each privileged role
/// address, and absent from both the sub-account and blacklist vectors.
///
/// Pass [`Pubkey::default`] for `rate_manager` when the vault has not set one.
pub fn assert_role_candidate_valid(
    candidate: Pubkey,
    admin: Pubkey,
    operator: Pubkey,
    rate_manager: Pubkey,
    sub_accounts: &[Pubkey],
    blacklisted: &[Pubkey],
) -> Result<()> {
    require!(
        candidate != Pubkey::default()
            && candidate != admin
            && candidate != operator
            && candidate != rate_manager
            && !sub_accounts.contains(&candidate)
            && !blacklisted.contains(&candidate),
        EmberError::InvalidAccount
    );
    Ok(())
}

// === Token-account deliverability ===
//
// Stateless predicates over a token account: whether a credit of a given kind
// would land. Every settlement path that credits someone consults one, because
// an SPL transfer that fails takes its whole batch with it, and the batches
// here are FIFO queues where an abort strands everyone behind the failure.

/// Whether `ai` is a live token account owned by `owner` for `mint` under
/// `token_program`, and not frozen.
///
/// The gates every credit shares, whatever the instruction. Callers add the
/// ones their own instruction enforces: [`can_receive_mint`] adds none,
/// [`can_receive_transfer`] adds two.
fn is_live_token_account(
    ai: &AccountInfo,
    owner: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> bool {
    if ai.owner != token_program || ai.data_is_empty() {
        return false;
    }
    let Ok(data) = ai.try_borrow_data() else {
        return false;
    };
    let Ok(state) = StateWithExtensions::<SplTokenAccount>::unpack(&data) else {
        return false;
    };
    let base = state.base;
    base.owner == *owner && base.mint == *mint && base.state == AccountState::Initialized
}

/// Whether `mint_to` into `ai` would succeed: the destination of a forwarded
/// deposit's shares.
///
/// `MintTo` is deliberately *not* gated on the two extensions
/// [`can_receive_transfer`] checks. Token-2022's `process_mint_to` consults
/// neither `MemoTransfer` nor `ConfidentialTransferAccount` on its
/// destination — only `process_transfer` does. Applying the transfer rules
/// here would skip and refund deposits whose share mint would have succeeded.
pub(crate) fn can_receive_mint(
    ai: &AccountInfo,
    owner: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> bool {
    is_live_token_account(ai, owner, mint, token_program)
}

/// Whether `transfer_checked` into `ai` would succeed: the destination of a
/// skipped deposit's refund.
///
/// Token-2022's `process_transfer` gates the destination on two extensions a
/// token holder controls themselves, and a failed CPI aborts the whole batch:
///
/// - `MemoTransfer` — incoming transfers must be preceded by a memo
///   instruction, which settlement does not emit.
/// - `ConfidentialTransferAccount` — with `allow_non_confidential_credits`
///   cleared, a plain transfer in is rejected outright. Reachable because a
///   `ConfidentialTransferMint` collateral is not in
///   `FORBIDDEN_COLLATERAL_EXTENSIONS`: the depositor can park, then disable
///   non-confidential credits on their own ATA.
///
/// Either one returns false here, so the refund takes the claim-credit path
/// instead of wedging the queue.
pub(crate) fn can_receive_transfer(
    ai: &AccountInfo,
    owner: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> bool {
    is_live_token_account(ai, owner, mint, token_program) && !transfer_barred_by_extension(ai)
}

/// Whether an extension the ACCOUNT HOLDER controls would make
/// `process_transfer` refuse an incoming transfer.
///
/// Split out of [`can_receive_transfer`] for callers that have already
/// established the account is live, theirs and on the right mint. Settlement's
/// share return is one: it deserializes the account and asserts both keys
/// before it gets here, and a second unpack to re-derive what it already knows
/// costs compute a batch measured at the default budget does not have.
///
/// A borrow or unpack that fails counts as barred. Either way the caller must
/// not attempt a transfer it cannot reason about, and on the one path that
/// reaches this the alternative is a mint, which does not care.
pub(crate) fn transfer_barred_by_extension(ai: &AccountInfo) -> bool {
    let Ok(data) = ai.try_borrow_data() else {
        return true;
    };
    let Ok(state) = StateWithExtensions::<SplTokenAccount>::unpack(&data) else {
        return true;
    };
    if let Ok(memo) = state.get_extension::<MemoTransfer>() {
        if bool::from(memo.require_incoming_transfer_memos) {
            return true;
        }
    }
    if let Ok(confidential) = state.get_extension::<ConfidentialTransferAccount>() {
        if !bool::from(confidential.allow_non_confidential_credits) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::solana_program::program_pack::Pack;
    use anchor_spl::token_2022::spl_token_2022::extension::{
        BaseStateWithExtensionsMut, ExtensionType, StateWithExtensionsMut,
    };

    /// The flooring form these tests were written against. Production carries
    /// the remainder instead, so this is the carry with nothing carried in.
    const ONE_DAY_MS: u64 = 24 * 60 * 60 * 1000;
    const ONE_YEAR_MS: u64 = 365 * ONE_DAY_MS;
    const BASE: u64 = 1_000_000_000;

    #[test]
    fn a_full_year_at_ten_percent_charges_ten_percent_of_tvl() {
        let tvl = 1_000_000u128;
        let fee = compute_platform_fee_delta(tvl, BASE / 10, 0, ONE_YEAR_MS).unwrap();
        assert_eq!(fee, 100_000);
    }

    #[test]
    fn accrual_is_linear_in_elapsed_time() {
        let tvl = 1_000_000_000u128;
        let pct = BASE / 10;
        let year = compute_platform_fee_delta(tvl, pct, 0, ONE_YEAR_MS).unwrap();
        let half = compute_platform_fee_delta(tvl, pct, 0, ONE_YEAR_MS / 2).unwrap();
        assert_eq!(year, 100_000_000);
        // integer division can cost at most one unit against the exact half
        assert!(half.abs_diff(year / 2) <= 1);
    }

    #[test]
    fn the_three_zero_cases_return_zero() {
        // no time elapsed
        assert_eq!(
            compute_platform_fee_delta(1_000, BASE, 500, 500).unwrap(),
            0
        );
        // clock went backwards
        assert_eq!(
            compute_platform_fee_delta(1_000, BASE, 900, 500).unwrap(),
            0
        );
        // zero fee percentage
        assert_eq!(
            compute_platform_fee_delta(1_000, 0, 0, ONE_YEAR_MS).unwrap(),
            0
        );
        // empty vault
        assert_eq!(
            compute_platform_fee_delta(0, BASE, 0, ONE_YEAR_MS).unwrap(),
            0
        );
    }

    #[test]
    fn a_short_window_floors_to_zero() {
        // 1 ms on a small TVL rounds away entirely — the vault relies on this
        // to skip the emit and the sequence bump.
        assert_eq!(
            compute_platform_fee_delta(1_000, BASE / 10, 0, 1).unwrap(),
            0
        );
    }

    #[test]
    fn a_tvl_above_u64_max_does_not_overflow() {
        // This is why the intermediate is u256: tvl * pct * elapsed here is
        // ~7.4e40, well past u128::MAX (~3.4e38), while the quotient fits u64.
        let tvl = (u64::MAX as u128) * 4;
        let fee = compute_platform_fee_delta(tvl, MAX_FEE_PCT, 0, ONE_YEAR_MS).unwrap();
        // 10% of 4 * u64::MAX fits u64.
        assert_eq!(fee, ((u64::MAX as u128) * 4 / 10) as u64);
    }
    const MAX_FEE_PCT: u64 = 100_000_000;

    #[test]
    fn a_fee_that_cannot_fit_u64_saturates() {
        let tvl = (u64::MAX as u128) * 1_000;
        assert_eq!(
            compute_platform_fee_delta(tvl, MAX_FEE_PCT, 0, ONE_YEAR_MS * 100).unwrap(),
            u64::MAX
        );
    }

    #[test]
    fn update_accounts_enforces_membership() {
        let mut list = vec![];
        let a = Pubkey::new_unique();
        let b = Pubkey::new_unique();

        update_accounts(&mut list, a, true, 4).unwrap();
        assert_eq!(list, vec![a]);

        // adding twice is rejected
        assert!(update_accounts(&mut list, a, true, 4).is_err());
        // removing something absent is rejected
        assert!(update_accounts(&mut list, b, false, 4).is_err());
        // the default pubkey stands in for Move's @0 and is always rejected
        assert!(update_accounts(&mut list, Pubkey::default(), true, 4).is_err());

        update_accounts(&mut list, a, false, 4).unwrap();
        assert!(list.is_empty());
    }

    #[test]
    fn update_accounts_respects_capacity() {
        let mut list = vec![];
        update_accounts(&mut list, Pubkey::new_unique(), true, 2).unwrap();
        update_accounts(&mut list, Pubkey::new_unique(), true, 2).unwrap();
        assert!(update_accounts(&mut list, Pubkey::new_unique(), true, 2).is_err());
    }

    #[test]
    fn role_candidates_cannot_collide() {
        let admin = Pubkey::new_unique();
        let operator = Pubkey::new_unique();
        let rate_manager = Pubkey::new_unique();
        let sub = Pubkey::new_unique();
        let bad = Pubkey::new_unique();
        let fresh = Pubkey::new_unique();

        let check = |c: Pubkey| {
            assert_role_candidate_valid(c, admin, operator, rate_manager, &[sub], &[bad])
        };

        assert!(check(fresh).is_ok());
        assert!(check(admin).is_err());
        assert!(check(operator).is_err());
        assert!(check(rate_manager).is_err());
        assert!(check(sub).is_err());
        assert!(check(bad).is_err());
        assert!(check(Pubkey::default()).is_err());
    }

    // === can_receive_transfer: is a refund deliverable? ===

    /// Token account data owned by `owner` for `mint`, with optional
    /// Token-2022 memo requirement and frozen state.
    fn token_account(owner: Pubkey, mint: Pubkey, frozen: bool, memo_required: bool) -> Vec<u8> {
        let extensions: &[ExtensionType] = if memo_required {
            &[ExtensionType::MemoTransfer]
        } else {
            &[]
        };
        let len = ExtensionType::try_calculate_account_len::<SplTokenAccount>(extensions).unwrap();
        let mut data = vec![0u8; len];
        let mut state =
            StateWithExtensionsMut::<SplTokenAccount>::unpack_uninitialized(&mut data).unwrap();
        if memo_required {
            let memo = state.init_extension::<MemoTransfer>(true).unwrap();
            memo.require_incoming_transfer_memos = true.into();
        }
        state.base = SplTokenAccount {
            mint,
            owner,
            state: if frozen {
                AccountState::Frozen
            } else {
                AccountState::Initialized
            },
            ..Default::default()
        };
        state.pack_base();
        if memo_required {
            state.init_account_type().unwrap();
        }
        data
    }

    /// A Token-2022 account carrying `ConfidentialTransferAccount`, with
    /// non-confidential credits allowed or not.
    fn confidential_token_account(
        owner: Pubkey,
        mint: Pubkey,
        allow_non_confidential_credits: bool,
    ) -> Vec<u8> {
        let extensions: &[ExtensionType] = &[ExtensionType::ConfidentialTransferAccount];
        let len = ExtensionType::try_calculate_account_len::<SplTokenAccount>(extensions).unwrap();
        let mut data = vec![0u8; len];
        let mut state =
            StateWithExtensionsMut::<SplTokenAccount>::unpack_uninitialized(&mut data).unwrap();
        let confidential = state
            .init_extension::<ConfidentialTransferAccount>(true)
            .unwrap();
        confidential.approved = true.into();
        confidential.allow_non_confidential_credits = allow_non_confidential_credits.into();
        state.base = SplTokenAccount {
            mint,
            owner,
            state: AccountState::Initialized,
            ..Default::default()
        };
        state.pack_base();
        state.init_account_type().unwrap();
        data
    }

    fn mintable(
        data: &mut [u8],
        program_owner: &Pubkey,
        owner: &Pubkey,
        mint: &Pubkey,
        token_program: &Pubkey,
    ) -> bool {
        let key = Pubkey::new_unique();
        let mut lamports = 1u64;
        let ai = AccountInfo::new(&key, false, true, &mut lamports, data, program_owner, false);
        can_receive_mint(&ai, owner, mint, token_program)
    }

    #[test]
    fn an_account_that_does_not_exist_yet_can_take_neither_a_mint_nor_a_transfer() {
        // Three things lean on this. `park_deposit` and `redeem_shares` reject
        // it at request time, so the requester funds the receiver's account
        // rather than the operator. And withdrawal settlement now routes on it
        // rather than aborting: the payout ADDRESS is derived and a wrong one
        // still fails the call, while an address with nothing at it — owned by
        // the system program, holding no data — is the receiver's own doing
        // and skips, as frozen and memo-required already did.
        let (owner, mint) = (Pubkey::new_unique(), Pubkey::new_unique());
        let spl = anchor_spl::token::ID;
        let mut empty: [u8; 0] = [];
        assert!(!mintable(
            &mut empty,
            &anchor_lang::system_program::ID,
            &owner,
            &mint,
            &spl
        ));
        let mut empty2: [u8; 0] = [];
        assert!(!deliverable(
            &mut empty2,
            &anchor_lang::system_program::ID,
            &owner,
            &mint,
            &spl
        ));
    }

    #[test]
    fn a_refund_into_a_confidential_account_that_bars_credits_is_undeliverable() {
        // A ConfidentialTransferMint collateral is not forbidden, so the
        // depositor can park and then clear `allow_non_confidential_credits`
        // on their own ATA. `process_transfer` rejects the refund, and an
        // aborted CPI would take the whole batch with it.
        let (owner, mint) = (Pubkey::new_unique(), Pubkey::new_unique());
        let t22 = anchor_spl::token_2022::ID;
        assert!(!deliverable(
            &mut confidential_token_account(owner, mint, false),
            &t22,
            &owner,
            &mint,
            &t22
        ));
        assert!(deliverable(
            &mut confidential_token_account(owner, mint, true),
            &t22,
            &owner,
            &mint,
            &t22
        ));
    }

    #[test]
    fn minting_shares_ignores_the_transfer_only_extensions() {
        // `process_mint_to` consults neither extension, so a receiver whose
        // share ATA requires a memo, or bars non-confidential credits, still
        // gets their shares. Gating the mint on the transfer rules would skip
        // and refund a deposit that would have succeeded.
        let (owner, mint) = (Pubkey::new_unique(), Pubkey::new_unique());
        let t22 = anchor_spl::token_2022::ID;

        let mut memo = token_account(owner, mint, false, true);
        assert!(!deliverable(&mut memo, &t22, &owner, &mint, &t22));
        assert!(mintable(&mut memo, &t22, &owner, &mint, &t22));

        let mut barred = confidential_token_account(owner, mint, false);
        assert!(!deliverable(&mut barred, &t22, &owner, &mint, &t22));
        assert!(mintable(&mut barred, &t22, &owner, &mint, &t22));

        // Frozen still blocks a mint: `process_mint_to` does check that.
        let mut frozen = token_account(owner, mint, true, false);
        assert!(!mintable(&mut frozen, &t22, &owner, &mint, &t22));
    }

    fn deliverable(
        data: &mut [u8],
        program_owner: &Pubkey,
        owner: &Pubkey,
        mint: &Pubkey,
        token_program: &Pubkey,
    ) -> bool {
        let key = Pubkey::new_unique();
        let mut lamports = 1u64;
        let ai = AccountInfo::new(&key, false, true, &mut lamports, data, program_owner, false);
        can_receive_transfer(&ai, owner, mint, token_program)
    }

    #[test]
    fn a_normal_token_account_takes_a_refund() {
        let (owner, mint) = (Pubkey::new_unique(), Pubkey::new_unique());
        let token = anchor_spl::token::ID;
        let mut data = token_account(owner, mint, false, false);
        assert_eq!(data.len(), SplTokenAccount::LEN);
        assert!(deliverable(&mut data, &token, &owner, &mint, &token));
    }

    #[test]
    fn refunds_that_would_fail_are_detected() {
        let (owner, mint) = (Pubkey::new_unique(), Pubkey::new_unique());
        let token = anchor_spl::token::ID;
        let t22 = anchor_spl::token_2022::ID;
        // Frozen by the collateral's freeze authority.
        assert!(!deliverable(
            &mut token_account(owner, mint, true, false),
            &token,
            &owner,
            &mint,
            &token
        ));
        // Token-2022 account that requires a memo on incoming transfers.
        assert!(!deliverable(
            &mut token_account(owner, mint, false, true),
            &t22,
            &owner,
            &mint,
            &t22
        ));
        // Someone else's account, or the wrong mint.
        assert!(!deliverable(
            &mut token_account(owner, mint, false, false),
            &token,
            &Pubkey::new_unique(),
            &mint,
            &token
        ));
        assert!(!deliverable(
            &mut token_account(owner, mint, false, false),
            &token,
            &owner,
            &Pubkey::new_unique(),
            &token
        ));
        // Closed: no data, owned by the system program.
        assert!(!deliverable(
            &mut [],
            &anchor_lang::system_program::ID,
            &owner,
            &mint,
            &token
        ));
    }
}
