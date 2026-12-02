/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Port of `ember_vaults::math`.
//!
//! Same 1e9 fixed-point `BASE` and the same widening strategy: `u128` for the
//! `u64 x u64` products, and a `u256` intermediate for the one product that can
//! legitimately exceed `u128` (see [`safe_cast_u256_to_u64`] and
//! [`crate::common::compute_platform_fee_delta`]).
//!
//! Where Move aborts, these return `Err`. The workspace builds with
//! `overflow-checks = true`, so every widening step below is explicit rather
//! than relying on wrapping.

use anchor_lang::prelude::*;

use crate::errors::EmberError;

/// Isolated so `uint`'s generated code sees the real `std::result::Result`.
/// Anchor's prelude aliases `Result<T>` to a single-parameter type, which the
/// macro expansion cannot compile against.
#[allow(clippy::manual_div_ceil, clippy::assign_op_pattern)]
mod u256 {
    uint::construct_uint! {
        /// 256-bit unsigned integer, standing in for Move's native `u256`.
        pub struct U256(4);
    }
}

pub use u256::U256;

/// Fixed-point denominator. `1e9` represents 100%.
pub const BASE: u64 = 1_000_000_000;

/// `(a * b) / BASE`.
///
/// The `u128` product cannot overflow: `u64::MAX^2 < u128::MAX`.
pub fn mul(a: u64, b: u64) -> Result<u64> {
    let result = (a as u128) * (b as u128) / (BASE as u128);
    safely_cast_to_u64(result)
}

/// `(a * BASE) / b`, truncating toward zero.
pub fn div(a: u64, b: u64) -> Result<u64> {
    require!(b > 0, EmberError::DivisionByZero);
    let result = (a as u128) * (BASE as u128) / (b as u128);
    safely_cast_to_u64(result)
}

/// Same as [`div`] but keeps the full `u128` result instead of narrowing.
///
/// For callers that must tolerate a value above `u64::MAX` rather than fail —
/// chiefly TVL (`shares * BASE / rate`) on a large, low-rate vault, which is
/// read on every exit path where a failure would lock funds.
pub fn div_u128(a: u64, b: u64) -> Result<u128> {
    require!(b > 0, EmberError::DivisionByZero);
    Ok((a as u128) * (BASE as u128) / (b as u128))
}

/// Absolute difference.
// Spelled out rather than using `u64::abs_diff` so the body still diffs
// line-for-line against `math.move`. Behaviour is identical.
#[allow(clippy::manual_abs_diff)]
pub fn diff_abs(a: u64, b: u64) -> u64 {
    if a > b {
        a - b
    } else {
        b - a
    }
}

/// `|a - b| / a`, in 1e9 fixed-point.
pub fn diff_percent(a: u64, b: u64) -> Result<u64> {
    div(diff_abs(a, b), a)
}

/// `|a - b| / a`, in 1e9 fixed-point. Alias of [`diff_percent`], matching the
/// Move module's two names for the same operation.
pub fn percent_change_from(a: u64, b: u64) -> Result<u64> {
    div(diff_abs(a, b), a)
}

/// `(a * b) / BASE`, rounded up.
///
/// The ceil counterpart of [`mul`], for quotes that must not understate what
/// a caller owes. Uses the same `ceil(a/b) = (a + b - 1) / b` identity as
/// [`div_ceil`]. The `u128` product cannot overflow: `u64::MAX^2 < u128::MAX`.
#[allow(clippy::manual_div_ceil)]
pub fn mul_ceil(a: u64, b: u64) -> Result<u64> {
    let numerator = (a as u128) * (b as u128);
    let result = (numerator + (BASE as u128) - 1) / (BASE as u128);
    safely_cast_to_u64(result)
}

/// `(a * BASE) / b`, rounded up.
///
/// Uses the `ceil(a/b) = (a + b - 1) / b` identity the Move module documents,
/// rather than `u128::div_ceil`, so the two implementations stay comparable.
#[allow(clippy::manual_div_ceil)]
pub fn div_ceil(a: u64, b: u64) -> Result<u64> {
    require!(b > 0, EmberError::DivisionByZero);
    let numerator = (a as u128) * (BASE as u128);
    let result = (numerator + (b as u128) - 1) / (b as u128);
    safely_cast_to_u64(result)
}

/// Narrows a `u128` to `u64`, failing on overflow.
pub fn safe_cast_to_u64(result: u128) -> Result<u64> {
    safely_cast_to_u64(result)
}

/// Narrows a [`U256`] to `u64`, failing on overflow.
///
/// For callers needing a wider intermediate than `u128` to avoid failing on a
/// product whose quotient still fits `u64` — see
/// [`crate::common::compute_platform_fee_delta`].
pub fn safe_cast_u256_to_u64(result: U256) -> Result<u64> {
    require!(result <= U256::from(u64::MAX), EmberError::Overflow);
    Ok(result.as_u64())
}

/// `a + b`, clamped at `u64::MAX` instead of failing. Port of
/// `math::saturating_add_u64`.
pub fn saturating_add_u64(a: u64, b: u64) -> u64 {
    a.saturating_add(b)
}

/// Narrows a [`U256`] to `u64`, clamping at `u64::MAX` instead of failing.
/// Port of `math::saturating_cast_u256_to_u64`.
pub fn saturating_cast_u256_to_u64(result: U256) -> u64 {
    if result > U256::from(u64::MAX) {
        u64::MAX
    } else {
        result.as_u64()
    }
}

fn safely_cast_to_u64(result: u128) -> Result<u64> {
    require!(result <= u64::MAX as u128, EmberError::Overflow);
    Ok(result as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mul_is_fixed_point() {
        // 100 at 100% -> 100
        assert_eq!(mul(100, BASE).unwrap(), 100);
        // 100 at 50% -> 50
        assert_eq!(mul(100, BASE / 2).unwrap(), 50);
        // truncates toward zero rather than rounding
        assert_eq!(mul(1, BASE / 2).unwrap(), 0);
    }

    #[test]
    fn div_truncates_and_div_ceil_rounds_up() {
        // 3 shares at a rate of 2e9 (200%) -> 1.5 collateral
        let rate = 2 * BASE;
        assert_eq!(div(3, rate).unwrap(), 1);
        assert_eq!(div_ceil(3, rate).unwrap(), 2);
        // exact division agrees
        assert_eq!(div(4, rate).unwrap(), 2);
        assert_eq!(div_ceil(4, rate).unwrap(), 2);
    }

    #[test]
    fn div_by_zero_is_an_error() {
        assert!(div(1, 0).is_err());
        assert!(div_ceil(1, 0).is_err());
        assert!(div_u128(1, 0).is_err());
    }

    #[test]
    fn div_u128_survives_a_tvl_above_u64_max() {
        // u64::MAX shares at the protocol minimum rate (25%) is ~4x u64::MAX.
        // `div` must fail and `div_u128` must not — this is the whole reason
        // the vault reads TVL through the u128 variant on exit paths.
        let shares = u64::MAX;
        let rate = MIN_RATE_FOR_TEST;
        assert!(div(shares, rate).is_err());
        let tvl = div_u128(shares, rate).unwrap();
        assert!(tvl > u64::MAX as u128);
    }
    const MIN_RATE_FOR_TEST: u64 = 250_000_000;

    #[test]
    fn percent_change_from_matches_move() {
        // 1e9 -> 1.1e9 is a 10% change
        assert_eq!(
            percent_change_from(BASE, BASE + BASE / 10).unwrap(),
            BASE / 10
        );
        // symmetric: the delta is absolute
        assert_eq!(
            percent_change_from(BASE, BASE - BASE / 10).unwrap(),
            BASE / 10
        );
        assert_eq!(percent_change_from(BASE, BASE).unwrap(), 0);
    }

    #[test]
    fn diff_abs_is_symmetric() {
        assert_eq!(diff_abs(10, 3), 7);
        assert_eq!(diff_abs(3, 10), 7);
        assert_eq!(diff_abs(5, 5), 0);
    }

    #[test]
    fn casts_reject_overflow() {
        assert_eq!(safe_cast_to_u64(u64::MAX as u128).unwrap(), u64::MAX);
        assert!(safe_cast_to_u64(u64::MAX as u128 + 1).is_err());
        assert_eq!(
            safe_cast_u256_to_u64(U256::from(u64::MAX)).unwrap(),
            u64::MAX
        );
        assert!(safe_cast_u256_to_u64(U256::from(u64::MAX) + U256::one()).is_err());
    }

    #[test]
    fn saturating_helpers_clamp_instead_of_failing() {
        assert_eq!(saturating_add_u64(u64::MAX - 1, 5), u64::MAX);
        assert_eq!(saturating_add_u64(2, 3), 5);
        assert_eq!(saturating_cast_u256_to_u64(U256::from(7u64)), 7);
        assert_eq!(
            saturating_cast_u256_to_u64(U256::from(u64::MAX) + U256::one()),
            u64::MAX
        );
    }
}
