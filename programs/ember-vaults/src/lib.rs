/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Solana port of the Ember Protocol Move vault.
//!
//! This mirrors `sources/vault.move` (plus the slice of `admin.move`,
//! `math.move`, `common.move`, `queue.move` and `events.move` it depends on)
//! as closely as the two execution models allow. Struct fields, function
//! names, validation order, event payloads and error numbering are carried
//! over deliberately; every place they could not be is marked at the point it
//! happens.
//!
//! See `solana/README.md` for the full mapping table and the list of what the
//! core-vault scope leaves out.

pub mod common;
pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

use instructions::*;

declare_id!("9PrSpUnEBhM5XdZcSTwXNeY7BNpR4CfmrWTSW8SGg4Fd");

// The on-chain half of `solana/SECURITY.md`: a researcher who has only a
// program id can read this straight off the deployed binary with
// `query-security-txt <program id>`, without first having to work out who
// owns it. See https://github.com/neodyme-labs/solana-security-txt.
//
// Gated on `no-entrypoint` because the macro emits a `#[no_mangle] static`:
// two crates in one binary that both define it fail to link, so a program
// that CPIs into this one must not pull a second copy in. `cpi` implies
// `no-entrypoint`, so the usual dependents are already covered.
//
// Keep this in step with SECURITY.md. The fields are not validated at build
// time - `query-security-txt` on the built `.so` is the check, and CI runs it.
#[cfg(not(feature = "no-entrypoint"))]
use solana_security_txt::security_txt;

#[cfg(not(feature = "no-entrypoint"))]
security_txt! {
    // === Required ===
    name: "Ember Vaults",
    project_url: "https://ember.so",
    // Ordered by preference. The address is a role, not a person, so it
    // outlives whoever currently reads it.
    contacts: "email:security@seed.im",
    // The public form of SECURITY.md. A link to the file in-tree would 404 for
    // exactly the researcher this field is for: this repository is private,
    // and the published mirror below does not carry it. Live and serving 200.
    policy: "https://ember.so/reporting-security-vulnerability",

    // === Optional ===
    preferred_languages: "en",
    // The public mirror, not this repository, which is private.
    source_code: "https://github.com/ember-protocol/Ember-Vaults-Solana",
    auditors: "OtterSec"
}

#[program]
pub mod ember_vaults {
    use super::*;

    // === admin.move: ProtocolConfig ===

    /// Port of `admin::init`.
    pub fn initialize_protocol(ctx: Context<InitializeProtocol>) -> Result<()> {
        protocol::initialize_protocol(ctx)
    }

    /// Solana-only. Step 1 of 2 of the protocol-admin handover: nominate.
    pub fn transfer_protocol_admin(
        ctx: Context<UpdateProtocolConfig>,
        new_admin: Pubkey,
    ) -> Result<()> {
        protocol::transfer_protocol_admin(ctx, new_admin)
    }

    /// Solana-only. Step 2 of 2: the nominee claims the role.
    pub fn accept_protocol_admin(ctx: Context<AcceptProtocolAdmin>) -> Result<()> {
        protocol::accept_protocol_admin(ctx)
    }

    /// Solana-only. Withdraw a pending nomination.
    pub fn cancel_protocol_admin_transfer(ctx: Context<UpdateProtocolConfig>) -> Result<()> {
        protocol::cancel_protocol_admin_transfer(ctx)
    }

    /// Port of `admin::set_guardian`. Protocol-admin gated.
    pub fn set_guardian(ctx: Context<UpdateProtocolConfig>, new_guardian: Pubkey) -> Result<()> {
        protocol::set_guardian(ctx, new_guardian)
    }

    /// Port of `admin::guardian_pause_non_admin_operations`. The ONLY way to
    /// pause or unpause the protocol; the admin path is gone.
    pub fn guardian_pause_non_admin_operations(
        ctx: Context<UpdateProtocolConfig>,
        pause: bool,
    ) -> Result<()> {
        protocol::guardian_pause_non_admin_operations(ctx, pause)
    }

    /// Port of `admin::update_platform_fee_recipient`.
    pub fn update_platform_fee_recipient(
        ctx: Context<UpdateProtocolConfig>,
        recipient: Pubkey,
    ) -> Result<()> {
        protocol::update_platform_fee_recipient(ctx, recipient)
    }

    /// Port of `admin::update_min_rate`.
    pub fn update_min_rate(ctx: Context<UpdateProtocolConfig>, min_rate: u64) -> Result<()> {
        protocol::update_min_rate(ctx, min_rate)
    }

    /// Port of `admin::update_max_rate`.
    pub fn update_max_rate(ctx: Context<UpdateProtocolConfig>, max_rate: u64) -> Result<()> {
        protocol::update_max_rate(ctx, max_rate)
    }

    /// Port of `admin::update_default_rate`.
    pub fn update_default_rate(
        ctx: Context<UpdateProtocolConfig>,
        default_rate: u64,
    ) -> Result<()> {
        protocol::update_default_rate(ctx, default_rate)
    }

    /// Port of `admin::update_max_fee_percentage`.
    pub fn update_max_fee_percentage(
        ctx: Context<UpdateProtocolConfig>,
        max_fee_percentage: u64,
    ) -> Result<()> {
        protocol::update_max_fee_percentage(ctx, max_fee_percentage)
    }

    /// Port of `admin::update_min_rate_interval`.
    pub fn update_min_rate_interval(
        ctx: Context<UpdateProtocolConfig>,
        min_rate_interval: u64,
    ) -> Result<()> {
        protocol::update_min_rate_interval(ctx, min_rate_interval)
    }

    /// Port of `admin::update_max_rate_interval`.
    pub fn update_max_rate_interval(
        ctx: Context<UpdateProtocolConfig>,
        max_rate_interval: u64,
    ) -> Result<()> {
        protocol::update_max_rate_interval(ctx, max_rate_interval)
    }

    // === vault.move: lifecycle ===

    /// Port of `vault::create_vault`.
    #[allow(clippy::too_many_arguments)]
    pub fn create_vault(
        ctx: Context<CreateVault>,
        name: String,
        admin: Pubkey,
        operator: Pubkey,
        max_rate_change_per_update: u64,
        fee_percentage: u64,
        min_withdrawal_shares: u64,
        rate_update_interval: u64,
        max_tvl: u64,
        sub_accounts: Vec<Pubkey>,
        rate_manager: Pubkey,
        permissioned: bool,
    ) -> Result<()> {
        create_vault::create_vault(
            ctx,
            name,
            admin,
            operator,
            max_rate_change_per_update,
            fee_percentage,
            min_withdrawal_shares,
            rate_update_interval,
            max_tvl,
            sub_accounts,
            rate_manager,
            permissioned,
        )
    }

    // === Solana-only: permissioned share assets ===

    /// Freezes or thaws one share account on a permissioned vault. Signed by
    /// the vault admin or the protocol guardian. See
    /// `instructions::permissioned`.
    pub fn set_share_account_frozen(ctx: Context<ShareAccountOp>, frozen: bool) -> Result<()> {
        permissioned::set_share_account_frozen(ctx, frozen)
    }

    /// Takes shares from a holder, burning them or moving them to a
    /// destination. Vault-admin gated, and needs the share mint to carry a
    /// permanent delegate that is this vault.
    pub fn seize_shares(ctx: Context<SeizeShares>, amount: u64, burn: bool) -> Result<()> {
        permissioned::seize_shares(ctx, amount, burn)
    }

    // === vault.move: roles, allow-lists, pause ===

    /// Port of `vault::update_vault_rate_manager`.
    pub fn update_vault_rate_manager(
        ctx: Context<VaultAdminOp>,
        rate_manager: Pubkey,
    ) -> Result<()> {
        vault_admin::update_vault_rate_manager(ctx, rate_manager)
    }

    /// Port of `vault::update_vault_max_tvl`.
    pub fn update_vault_max_tvl(ctx: Context<VaultAdminOpWithMint>, max_tvl: u64) -> Result<()> {
        vault_admin::update_vault_max_tvl(ctx, max_tvl)
    }

    /// Port of `vault::change_vault_admin`. Protocol-admin gated.
    pub fn change_vault_admin(ctx: Context<ProtocolAdminVaultOp>, admin: Pubkey) -> Result<()> {
        vault_admin::change_vault_admin(ctx, admin)
    }

    /// Port of `vault::change_vault_operator`.
    pub fn change_vault_operator(ctx: Context<VaultAdminOp>, operator: Pubkey) -> Result<()> {
        vault_admin::change_vault_operator(ctx, operator)
    }

    /// Port of `vault::set_vault_paused_status`, re-gated to the GUARDIAN.
    /// The whole-vault bit, alongside the per-operation ones.
    pub fn set_vault_paused_status(ctx: Context<VaultAdminOp>, status: bool) -> Result<()> {
        vault_admin::set_vault_paused_status(ctx, status)
    }

    /// Port of `vault::set_sub_account`.
    pub fn set_sub_account(
        ctx: Context<VaultAdminOp>,
        account: Pubkey,
        status: bool,
    ) -> Result<()> {
        vault_admin::set_sub_account(ctx, account, status)
    }

    /// Port of `vault::set_deposit_user_list`. Operator-gated.
    pub fn set_deposit_user_list(
        ctx: Context<SetDepositUserList>,
        account: Pubkey,
        status: bool,
    ) -> Result<()> {
        vault_admin::set_deposit_user_list(ctx, account, status)
    }

    /// Port of `vault::set_fee_exemption_list`. Operator-gated.
    pub fn set_fee_exemption_list(
        ctx: Context<VaultAdminOp>,
        account: Pubkey,
        status: bool,
    ) -> Result<()> {
        vault_admin::set_fee_exemption_list(ctx, account, status)
    }

    /// Port of `vault::set_permanent_fee_percentage`. Vault-admin gated.
    pub fn set_permanent_fee_percentage(
        ctx: Context<VaultAdminOp>,
        permanent_fee_percentage: u64,
    ) -> Result<()> {
        vault_admin::set_permanent_fee_percentage(ctx, permanent_fee_percentage)
    }

    /// Port of `vault::set_time_based_fee_percentage`. Vault-admin gated.
    pub fn set_time_based_fee_percentage(
        ctx: Context<VaultAdminOp>,
        time_based_fee_percentage: u64,
    ) -> Result<()> {
        vault_admin::set_time_based_fee_percentage(ctx, time_based_fee_percentage)
    }

    /// Port of `vault::set_time_based_fee_threshold`. Vault-admin gated.
    pub fn set_time_based_fee_threshold(
        ctx: Context<VaultAdminOp>,
        time_based_fee_threshold: u64,
    ) -> Result<()> {
        vault_admin::set_time_based_fee_threshold(ctx, time_based_fee_threshold)
    }

    /// Port of `vault::set_withdrawal_user_list`. Operator-gated.
    pub fn set_withdrawal_user_list(
        ctx: Context<SetWithdrawalUserList>,
        account: Pubkey,
        status: bool,
    ) -> Result<()> {
        vault_admin::set_withdrawal_user_list(ctx, account, status)
    }

    /// Port of `vault::guardian_set_vault_paused_status`. Guardian-gated.
    pub fn guardian_set_vault_paused_status(
        ctx: Context<VaultAdminOp>,
        operation: String,
        paused: bool,
    ) -> Result<()> {
        vault_admin::guardian_set_vault_paused_status(ctx, operation, paused)
    }

    /// Port of `vault::guardian_set_blacklisted_account`. Guardian-gated.
    pub fn guardian_set_blacklisted_account(
        ctx: Context<VaultAdminOp>,
        account: Pubkey,
        status: bool,
    ) -> Result<()> {
        vault_admin::guardian_set_blacklisted_account(ctx, account, status)
    }

    /// Port of `vault::update_vault_name`.
    pub fn update_vault_name(ctx: Context<VaultAdminOp>, name: String) -> Result<()> {
        vault_admin::update_vault_name(ctx, name)
    }

    /// Port of `vault::set_min_withdrawal_shares`.
    pub fn set_min_withdrawal_shares(
        ctx: Context<VaultAdminOp>,
        min_withdrawal_shares: u64,
    ) -> Result<()> {
        vault_admin::set_min_withdrawal_shares(ctx, min_withdrawal_shares)
    }

    // === vault.move: rate ===

    /// Port of `vault::update_vault_rate`. Rate-manager gated.
    pub fn update_vault_rate(ctx: Context<UpdateVaultRate>, rate: u64) -> Result<()> {
        rate::update_vault_rate(ctx, rate)
    }

    /// Port of `vault::change_vault_rate_update_interval`.
    pub fn change_vault_rate_update_interval(
        ctx: Context<UpdateVaultRate>,
        interval: u64,
    ) -> Result<()> {
        rate::change_vault_rate_update_interval(ctx, interval)
    }

    /// Port of `vault::update_vault_max_rate_change_per_update`.
    pub fn update_vault_max_rate_change_per_update(
        ctx: Context<UpdateVaultRate>,
        max_rate_change_percentage: u64,
    ) -> Result<()> {
        rate::update_vault_max_rate_change_per_update(ctx, max_rate_change_percentage)
    }

    // === vault.move: deposits ===

    /// Port of `vault::deposit_asset_v2`.
    pub fn deposit_asset(ctx: Context<DepositAsset>, amount: u64, min_shares: u64) -> Result<()> {
        deposit::deposit_asset(ctx, amount, min_shares)
    }

    /// Port of `vault::mint_shares_v2`.
    pub fn mint_shares(ctx: Context<DepositAsset>, shares: u64, max_amount: u64) -> Result<()> {
        deposit::mint_shares(ctx, shares, max_amount)
    }

    // === vault.move: withdrawals ===

    /// Port of `vault::redeem_shares`.
    pub fn redeem_shares(ctx: Context<RedeemShares>, shares: u64, receiver: Pubkey) -> Result<()> {
        withdraw::redeem_shares(ctx, shares, receiver)
    }

    /// Port of `vault::cancel_pending_withdrawal_request`.
    pub fn cancel_pending_withdrawal_request(
        ctx: Context<CancelWithdrawalRequest>,
        sequence_number: u128,
    ) -> Result<()> {
        withdraw::cancel_pending_withdrawal_request(ctx, sequence_number)
    }

    /// Port of `vault::withdraw_from_vault_without_redeeming_shares`.
    pub fn withdraw_from_vault_without_redeeming_shares(
        ctx: Context<WithdrawWithoutRedeemingShares>,
        sub_account: Pubkey,
        amount: u64,
    ) -> Result<()> {
        withdraw::withdraw_from_vault_without_redeeming_shares(ctx, sub_account, amount)
    }

    /// Port of `vault::process_withdrawal_requests`.
    pub fn process_withdrawal_requests<'info>(
        ctx: Context<'info, ProcessWithdrawalRequests<'info>>,
        num_requests: u64,
    ) -> Result<()> {
        process::process_withdrawal_requests(ctx, num_requests)
    }

    /// Port of `vault::process_withdrawal_requests_up_to_timestamp`.
    pub fn process_withdrawal_requests_up_to_timestamp<'info>(
        ctx: Context<'info, ProcessWithdrawalRequests<'info>>,
        timestamp: u64,
    ) -> Result<()> {
        process::process_withdrawal_requests_up_to_timestamp(ctx, timestamp)
    }

    // === Read-only quotes (Solana-only, ERC-4626 views) ===
    //
    // Call these with `simulateTransaction`; each returns its answer as
    // return data and writes nothing.

    /// ERC-4626 `totalAssets`. Port of `vault::get_vault_tvl`.
    pub fn total_assets(ctx: Context<Quote>) -> Result<u64> {
        quote::total_assets(ctx)
    }

    /// ERC-4626 `convertToShares`.
    pub fn convert_to_shares(ctx: Context<Quote>, assets: u64) -> Result<u64> {
        quote::convert_to_shares(ctx, assets)
    }

    /// ERC-4626 `convertToAssets`.
    pub fn convert_to_assets(ctx: Context<Quote>, shares: u64) -> Result<u64> {
        quote::convert_to_assets(ctx, shares)
    }

    /// ERC-4626 `previewDeposit`.
    pub fn preview_deposit(ctx: Context<Quote>, assets: u64) -> Result<u64> {
        quote::preview_deposit(ctx, assets)
    }

    /// ERC-4626 `previewMint`.
    pub fn preview_mint(ctx: Context<Quote>, shares: u64) -> Result<u64> {
        quote::preview_mint(ctx, shares)
    }

    /// ERC-4626 `previewRedeem`. An estimate: settlement uses the rate at
    /// processing time.
    pub fn preview_redeem(ctx: Context<Quote>, shares: u64) -> Result<u64> {
        quote::preview_redeem(ctx, shares)
    }

    /// ERC-4626 `previewWithdraw`. Informational: redemption is
    /// share-denominated, so no instruction takes an asset amount.
    pub fn preview_withdraw(ctx: Context<Quote>, assets: u64) -> Result<u64> {
        quote::preview_withdraw(ctx, assets)
    }

    /// ERC-4626 `maxRedeem`.
    pub fn max_redeem(ctx: Context<QuoteOwner>) -> Result<u64> {
        quote::max_redeem(ctx)
    }

    /// ERC-4626 `maxWithdraw`. An estimate: settlement uses the rate at
    /// processing time.
    pub fn max_withdraw(ctx: Context<QuoteOwner>) -> Result<u64> {
        quote::max_withdraw(ctx)
    }

    /// ERC-4626 `maxDeposit`.
    pub fn max_deposit(ctx: Context<QuoteDepositor>, owner: Pubkey) -> Result<u64> {
        quote::max_deposit(ctx, owner)
    }

    /// ERC-4626 `maxMint`.
    pub fn max_mint(ctx: Context<QuoteDepositor>, owner: Pubkey) -> Result<u64> {
        quote::max_mint(ctx, owner)
    }

    // === vault.move: parking lot binding ===

    /// Port of `vault::set_parking_lot`. Vault-admin gated.
    pub fn set_parking_lot(ctx: Context<VaultAdminOp>, new_parking_lot: Pubkey) -> Result<()> {
        vault_admin::set_parking_lot(ctx, new_parking_lot)
    }

    // === deposit_parking_lot.move ===

    /// Solana-only: closes a finished lot so a fresh one can be created at
    /// the same address. Protocol-admin gated, like creation.
    pub fn close_parking_lot(ctx: Context<CloseParkingLot>) -> Result<()> {
        parking_lot::close_parking_lot(ctx)
    }

    /// Port of `deposit_parking_lot::create_parking_lot`. Protocol-admin gated.
    pub fn create_parking_lot(ctx: Context<CreateParkingLot>, operator: Pubkey) -> Result<()> {
        parking_lot::create_parking_lot(ctx, operator)
    }

    /// Port of `deposit_parking_lot::set_operator`. Vault-admin gated.
    pub fn parking_lot_set_operator(
        ctx: Context<ParkingLotVaultOp>,
        new_operator: Pubkey,
    ) -> Result<()> {
        parking_lot::set_operator(ctx, new_operator)
    }

    /// Port of `deposit_parking_lot::set_deposits_paused`. Guardian gated.
    pub fn parking_lot_set_deposits_paused(
        ctx: Context<ParkingLotVaultOp>,
        paused: bool,
    ) -> Result<()> {
        parking_lot::set_deposits_paused(ctx, paused)
    }

    /// Port of `deposit_parking_lot::set_cancellations_paused`. Guardian gated.
    pub fn parking_lot_set_cancellations_paused(
        ctx: Context<ParkingLotVaultOp>,
        paused: bool,
    ) -> Result<()> {
        parking_lot::set_cancellations_paused(ctx, paused)
    }

    /// Port of `deposit_parking_lot::set_deposit_allow_list`. Operator gated.
    pub fn parking_lot_set_deposit_allow_list(
        ctx: Context<ParkingLotSetAllowList>,
        account: Pubkey,
        status: bool,
    ) -> Result<()> {
        parking_lot::set_deposit_allow_list(ctx, account, status)
    }

    /// Port of `deposit_parking_lot::deposit`. Returns the sequence number.
    pub fn parking_lot_deposit(
        ctx: Context<ParkDeposit>,
        assets: u64,
        receiver: Pubkey,
    ) -> Result<u128> {
        parking_lot::deposit(ctx, assets, receiver)
    }

    /// Port of `deposit_parking_lot::cancel_deposit`.
    pub fn parking_lot_cancel_deposit<'info>(
        ctx: Context<'info, CancelParkedDeposit<'info>>,
        seq: u128,
    ) -> Result<()> {
        parking_lot::cancel_deposit(ctx, seq)
    }

    /// Solana-only, after EVM `EmberDepositParkingLot.claim`.
    pub fn parking_lot_claim_refund(ctx: Context<ClaimParkedRefund>, seq: u128) -> Result<()> {
        parking_lot::claim_refund(ctx, seq)
    }

    /// Port of `deposit_parking_lot::process_deposits`. Operator gated.
    pub fn parking_lot_process_deposits<'info>(
        ctx: Context<'info, ProcessParkedDeposits<'info>>,
        num_requests: u64,
    ) -> Result<()> {
        parking_lot::process_deposits(ctx, num_requests)
    }

    /// Port of `deposit_parking_lot::process_deposits_up_to`. Operator gated.
    pub fn parking_lot_process_deposits_up_to<'info>(
        ctx: Context<'info, ProcessParkedDeposits<'info>>,
        up_to_sequence_number: u128,
    ) -> Result<()> {
        parking_lot::process_deposits_up_to(ctx, up_to_sequence_number)
    }

    // === vault.move: platform fee ===

    /// Port of `vault::update_vault_fee_percentage_v2`.
    pub fn update_vault_fee_percentage(
        ctx: Context<UpdateVaultFeePercentage>,
        fee_percentage: u64,
    ) -> Result<()> {
        fee::update_vault_fee_percentage(ctx, fee_percentage)
    }

    /// Port of `vault::charge_accrued_platform_fees_by_operator`.
    /// Operator-gated.
    pub fn charge_accrued_platform_fees_by_operator(
        ctx: Context<ChargeAccruedPlatformFees>,
    ) -> Result<()> {
        fee::charge_accrued_platform_fees_by_operator(ctx)
    }

    /// Port of `vault::collect_platform_fee_v2`.
    pub fn collect_platform_fee(ctx: Context<CollectPlatformFee>) -> Result<()> {
        fee::collect_platform_fee(ctx)
    }
}
