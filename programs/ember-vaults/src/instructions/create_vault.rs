/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Port of `vault::create_vault` (and `vault::share_vault`).

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::extension::{
    BaseStateWithExtensions, ExtensionType, StateWithExtensions,
};
use anchor_spl::token_2022::spl_token_2022::state::Mint as SplMint;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::common;
use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{PlatformFee, ProtocolConfig, Rate, Vault, WithdrawalQueue};

/// Token-2022 extensions that may not appear on the receipt mint.
///
/// Each would hand someone other than the vault the power to move, freeze or
/// destroy shares the vault must be able to burn at settlement, or to break
/// the one-share-equals-one-share accounting the rate depends on. Move's
/// `TreasuryCap` carries none of them, so accepting any would make this port
/// strictly weaker than the original.
///
/// `InterestBearingConfig` is the exception to that framing: it moves no
/// shares and freezes nothing, and the raw balances this program accounts in
/// are untouched. It is forbidden because a share token would then carry TWO
/// yield mechanisms - the vault's managed rate and the mint's own accrual -
/// and a holder reading the UI amount would see a number the vault never
/// priced and will not pay out.
const FORBIDDEN_SHARE_EXTENSIONS: &[ExtensionType] = &[
    ExtensionType::TransferFeeConfig,
    ExtensionType::InterestBearingConfig,
    ExtensionType::PermanentDelegate,
    ExtensionType::MintCloseAuthority,
    ExtensionType::TransferHook,
    ExtensionType::DefaultAccountState,
    ExtensionType::NonTransferable,
    ExtensionType::ConfidentialTransferMint,
    // A pause authority can halt minting, burning AND transferring for the
    // mint, which would stop deposits, redemptions and settlement alike. It is
    // set at mint initialisation and is independent of the mint authority this
    // instruction pins to the vault, so nothing else here would catch it.
    ExtensionType::Pausable,
];

/// [`FORBIDDEN_SHARE_EXTENSIONS`] for a permissioned vault.
///
/// `PermanentDelegate` is the one difference, and only because the vault PDA
/// must BE that delegate — checked separately below, since the extension
/// being present says nothing about who holds it. Everything else stays
/// forbidden for the same reasons as on an ordinary vault.
///
/// `DefaultAccountState` stays out deliberately. Accounts born frozen would
/// make every `mint_to` fail until thawed, so deposits, the parked-deposit
/// forward and the share escrow would each need a thaw first. That is a
/// larger change than freeze and seizure, and nothing here implements it.
const FORBIDDEN_SHARE_EXTENSIONS_PERMISSIONED: &[ExtensionType] = &[
    ExtensionType::TransferFeeConfig,
    ExtensionType::InterestBearingConfig,
    ExtensionType::MintCloseAuthority,
    ExtensionType::TransferHook,
    ExtensionType::DefaultAccountState,
    ExtensionType::NonTransferable,
    ExtensionType::ConfidentialTransferMint,
    ExtensionType::Pausable,
];

/// Token-2022 extensions that may not appear on the collateral mint.
///
/// - `TransferFeeConfig` deducts a fee from every transfer, so the custody
///   account would receive less than the shares are minted against and the
///   last withdrawals out would fail.
/// - `TransferHook` makes every transfer CPI into a hook program, which needs
///   the hook's extra accounts passed alongside. No collateral transfer here
///   passes them (deposits, operator moves, fee collection, settlement
///   payouts), so once a hook program is set, all of them fail and funds
///   already in the vault are stuck. Rejected even when no hook program is
///   set yet, because the hook authority can set one at any time.
/// - `MintCloseAuthority` is the one that makes the rest of this list
///   enforceable. The holder can close the mint once its supply is zero, and
///   anyone can then create a NEW mint at the same address carrying whatever
///   extensions they like. Every check here runs at vault creation, so a
///   collateral mint that can be closed and rebuilt is a collateral mint whose
///   extensions are not fixed: a transfer fee or a transfer hook can be added
///   after the vault admitted it. Forbidding it keeps the mint this vault
///   vetted the mint it goes on using. Share mints have never allowed it.
/// - `NonTransferable` makes every transfer fail, so no deposit could ever
///   reach custody and nothing already in the vault could leave. The vault
///   would be born unusable; refusing at creation says so, instead of leaving
///   the first depositor to discover it.
/// - `InterestBearingConfig` changes only the UI amount, never the raw
///   balance this program accounts in, so it cannot break custody. It is
///   forbidden because it misreports value: anything reading the token's UI
///   amount sees a balance growing at a rate the vault does not know about and
///   does not price, while the custody balance and the share rate stay flat.
///
/// Extensions that merely let a trusted issuer move or freeze tokens, chiefly
/// `PermanentDelegate`, which every Midas mToken carries, are an issuer-trust
/// decision this program cannot make, so they stay the protocol admin's to
/// vet.
/// `DefaultAccountState` stays allowed deliberately. Freezing new accounts by
/// default is how permissioned RWA collateral enforces its allow list, and
/// rejecting it would rule that collateral out. It used to be a queue hazard —
/// a receiver whose account could not be thawed stalled settlement at the FIFO
/// head — but settlement now treats an undeliverable payout as a skip rather
/// than an abort (`process.rs`), so an unthawed holder blocks only themselves.
const FORBIDDEN_COLLATERAL_EXTENSIONS: &[ExtensionType] = &[
    ExtensionType::TransferFeeConfig,
    ExtensionType::TransferHook,
    ExtensionType::MintCloseAuthority,
    ExtensionType::NonTransferable,
    ExtensionType::InterestBearingConfig,
    // Same mechanism as `TransferHook` above: a pause authority nobody here
    // controls can stop every collateral transfer, and funds already in the
    // vault are stuck until it relents.
    //
    // It also defeats settlement's deliverability skip, which is why this is
    // not merely an issuer-trust call like `PermanentDelegate`.
    // `can_receive_transfer` inspects the TOKEN ACCOUNT's extensions;
    // `Pausable` lives on the MINT, so a paused mint reads as deliverable,
    // the transfer is attempted, and the batch aborts at the FIFO head -
    // exactly the wedge that skip exists to prevent.
    ExtensionType::Pausable,
];

/// The Token-2022 extensions present on `mint`, or an empty list for a classic
/// SPL Token mint (which has no extension area at all).
fn mint_extensions(mint: &InterfaceAccount<Mint>) -> Result<Vec<ExtensionType>> {
    let info = mint.to_account_info();
    let data = info.try_borrow_data()?;
    extensions_of(info.owner, &data)
}

/// [`mint_extensions`] over raw account data, so it can be unit-tested.
fn extensions_of(owner: &Pubkey, data: &[u8]) -> Result<Vec<ExtensionType>> {
    if owner != &anchor_spl::token_2022::ID {
        return Ok(Vec::new());
    }
    let state = StateWithExtensions::<SplMint>::unpack(data)
        .map_err(|_| error!(EmberError::InvalidAccount))?;
    state
        .get_extension_types()
        .map_err(|_| error!(EmberError::InvalidAccount))
}

/// Fails with [`EmberError::UnsupportedMintExtension`] if any of `extensions`
/// is in `forbidden`.
fn reject_extensions(extensions: &[ExtensionType], forbidden: &[ExtensionType]) -> Result<()> {
    for extension in extensions {
        require!(
            !forbidden.contains(extension),
            EmberError::UnsupportedMintExtension
        );
    }
    Ok(())
}

/// Port of `vault::create_vault`.
///
/// Move's `share_vault` has no counterpart: a PDA is reachable by anyone who
/// derives it, so the vault is "shared" from the moment it exists.
///
/// Move consumes a `TreasuryCap<R>` to prove exclusive mint rights over the
/// receipt token. The equivalent here is a pre-created mint whose authority is
/// already the vault PDA — checked below, along with two conditions Move gets
/// for free from the capability model:
///
/// - supply must be zero (Move: `EReceiptTokenTreasuryCapNotEmpty`), and
/// - the freeze authority must match `permissioned`. On an ORDINARY vault it
///   must be unset, since a third party holding it could freeze the share
///   accounts the vault must burn from at settlement; Move's `TreasuryCap`
///   carries no such power, so leaving it with someone else would be strictly
///   weaker than the original. On a PERMISSIONED vault it must be the vault
///   PDA itself, which is the whole point: the power exists, and it belongs to
///   the program rather than to an issuer. There is no third option, and none
///   of it can be changed afterwards.
///
/// Errors:
/// - [`EmberError::InvalidAccount`] — a role address is default, admin equals
///   operator, or a role appears in `sub_accounts` (also duplicates and the
///   default pubkey within `sub_accounts`)
/// - [`EmberError::InvalidInterval`] — `rate_update_interval` outside the
///   protocol bounds
/// - [`EmberError::InvalidAmount`] — `min_withdrawal_shares`, `max_tvl` or
///   `max_rate_change_per_update` is zero, or the latter is >= 100%
/// - [`EmberError::InvalidFeePercentage`] — above the protocol maximum
/// - [`EmberError::ReceiptTokenSupplyNotEmpty`] — receipt mint already minted
/// - [`EmberError::NameTooLong`], [`EmberError::CapacityExceeded`] —
///   Solana-only, see [`crate::constants`]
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
    let config = &ctx.accounts.config;
    config.verify_admin(&ctx.accounts.protocol_admin.key())?;

    // Fixed-capacity guards with no Move counterpart.
    require!(name.len() <= MAX_NAME_LEN, EmberError::NameTooLong);
    require!(
        sub_accounts.len() <= MAX_SUB_ACCOUNTS,
        EmberError::CapacityExceeded
    );

    require!(
        rate_update_interval >= config.min_rate_interval
            && rate_update_interval <= config.max_rate_interval,
        EmberError::InvalidInterval
    );
    require!(min_withdrawal_shares > 0, EmberError::InvalidAmount);
    require!(
        ctx.accounts.share_mint.supply == 0,
        EmberError::ReceiptTokenSupplyNotEmpty
    );

    reject_extensions(
        &mint_extensions(&ctx.accounts.collateral_mint)?,
        FORBIDDEN_COLLATERAL_EXTENSIONS,
    )?;
    reject_extensions(
        &mint_extensions(&ctx.accounts.share_mint)?,
        if permissioned {
            FORBIDDEN_SHARE_EXTENSIONS_PERMISSIONED
        } else {
            FORBIDDEN_SHARE_EXTENSIONS
        },
    )?;
    // The share mint's authorities decide what this vault can ever do, and
    // none of it can be arranged later: a mint with no freeze authority can
    // never be given one, and an extension cannot be added to a live mint.
    // So both are settled here, against the mint as it already exists.
    let vault_key = ctx.accounts.vault.key();
    if permissioned {
        // The vault must hold the freeze authority itself. An issuer holding
        // it off-chain could freeze the vault's own share escrow and stop
        // every redemption and every settlement burn.
        require!(
            ctx.accounts.share_mint.freeze_authority
                == anchor_lang::solana_program::program_option::COption::Some(vault_key),
            EmberError::InvalidAccount
        );
        // Optional, and the difference between a vault that can only freeze
        // and one that can also seize. Present but held by anyone else is
        // rejected outright: that party could drain the share escrow.
        if let Some(delegate) = super::permissioned::permanent_delegate(&ctx.accounts.share_mint)? {
            require_keys_eq!(delegate, vault_key, EmberError::InvalidAccount);
        }
    } else {
        require!(
            ctx.accounts.share_mint.freeze_authority.is_none(),
            EmberError::InvalidAccount
        );
    }
    require!(
        admin != Pubkey::default()
            && operator != Pubkey::default()
            && admin != operator
            && !sub_accounts.contains(&admin)
            && !sub_accounts.contains(&operator),
        EmberError::InvalidAccount
    );
    require!(
        fee_percentage <= config.max_fee_percentage,
        EmberError::InvalidFeePercentage
    );

    // Move I-04 follow-up, carried over: `create_vault` must not accept states
    // its own setters reject and no later call can repair.
    //
    //   * `max_tvl == 0` — every deposit fails, the vault is born dead.
    //   * `max_rate_change_per_update == 0` — the rate can never move again,
    //     since each update is bounded by it.
    //   * default pubkey in `sub_accounts` — an allowlisted burn address that
    //     can receive and permanently orphan vault assets.
    //   * duplicates in `sub_accounts` — one removal leaves the address still
    //     allowlisted, so de-listing silently fails.
    require!(max_tvl > 0, EmberError::InvalidAmount);
    // Bounded on both sides, matching `update_vault_max_rate_change_per_update`.
    // `>= 1e9` means a cap of 100% or more, which is no cap at all — a single
    // update could move the rate anywhere the min/max rate bounds allow.
    require!(
        max_rate_change_per_update > 0 && max_rate_change_per_update < PERCENT_MAX,
        EmberError::InvalidAmount
    );
    // Solana-only. Move's `create_vault` leaves the rate manager unset and the
    // admin wires it up afterwards, which leaves a window where the vault
    // exists but its rate can never move. Taking it here closes that window.
    // `Pubkey::default` keeps Move's behaviour: unset, to be set later with
    // `update_vault_rate_manager`.
    if rate_manager != Pubkey::default() {
        common::assert_role_candidate_valid(
            rate_manager,
            admin,
            operator,
            // No previous rate manager at creation, so nothing to collide with.
            Pubkey::default(),
            &sub_accounts,
            &[],
        )?;
    }

    for (i, a) in sub_accounts.iter().enumerate() {
        require!(*a != Pubkey::default(), EmberError::InvalidAccount);
        require!(
            !sub_accounts[i + 1..].contains(a),
            EmberError::InvalidAccount
        );
    }

    let rate = Rate {
        value: config.default_rate,
        max_rate_change_per_update,
        rate_update_interval,
        last_updated_at: 0,
    };

    let vault = &mut ctx.accounts.vault;
    vault.bump = ctx.bumps.vault;
    vault.name = name.clone();
    vault.admin = admin;
    vault.operator = operator;
    vault.rate_manager = rate_manager;
    vault.collateral_mint = ctx.accounts.collateral_mint.key();
    vault.share_mint = ctx.accounts.share_mint.key();
    vault.blacklisted = Vec::new();
    vault.paused = false;
    vault.sub_accounts = sub_accounts.clone();
    vault.rate = rate;
    vault.fee_percentage = fee_percentage;
    vault.pending_shares_to_burn = 0;
    vault.fee = PlatformFee {
        accrued: 0,
        // Not zero: the accrual window runs from here, and a zero would make
        // the first one reach back to the epoch.
        last_charged_at: crate::state::now_ms()?,
    };
    vault.min_withdrawal_shares = min_withdrawal_shares;
    vault.max_tvl = max_tvl;
    vault.sequence_number = 0;
    vault.parking_lot = Pubkey::default();
    vault.deposit_user_count = 0;
    vault.withdrawal_user_count = 0;
    vault.withdrawal_fee = Default::default();
    vault.permissioned = permissioned;

    let vault_key = vault.key();
    ctx.accounts
        .withdrawal_queue
        .initialize(vault_key, ctx.bumps.withdrawal_queue);

    emit_cpi!(events::VaultCreatedEvent {
        vault_id: vault_key,
        name,
        admin,
        operator,
        sub_accounts,
        min_withdrawal_shares,
        fee_percentage,
        max_rate_change_per_update,
        rate_update_interval,
        rate: rate.value,
        rate_manager,
        max_tvl,
        collateral_mint: ctx.accounts.collateral_mint.key(),
        share_mint: ctx.accounts.share_mint.key(),
        permissioned,
    });

    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct CreateVault<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    /// Stands in for Move's `_: &AdminCap`.
    pub protocol_admin: Signer<'info>,

    #[account(
        init,
        payer = payer,
        space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, share_mint.key().as_ref()],
        bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    /// Move's phantom `T`.
    ///
    /// A transfer-fee mint is rejected in the handler: the fee is taken out of
    /// every transfer, so the custody account would receive less than the
    /// shares are minted against and the last withdrawals would fail. Other
    /// Token-2022 extensions that can move the vault's tokens behind its back
    /// — `PermanentDelegate` above all — are an issuer-trust decision the
    /// program cannot make, so they are the protocol admin's to vet here.
    #[account(mint::token_program = collateral_token_program)]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>,

    /// Move's phantom `R`, standing in for the consumed `TreasuryCap<R>`:
    /// the vault PDA must already be the sole mint authority.
    ///
    /// The freeze authority is checked in the handler instead, because what
    /// it must be depends on `permissioned`: unset for an ordinary vault, the
    /// vault PDA for a permissioned one.
    #[account(
        mut,
        constraint = share_mint.mint_authority == anchor_lang::solana_program::program_option::COption::Some(vault.key())
            @ EmberError::InvalidAccount,
        mint::token_program = share_token_program,
    )]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    /// Custody for `Vault.balance: Balance<T>`. This account's `amount` IS
    /// the vault's liquidity; nothing mirrors it.
    #[account(
        init,
        payer = payer,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        token::mint = collateral_mint,
        token::authority = vault,
        token::token_program = collateral_token_program,
    )]
    pub vault_collateral: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Escrow for `Vault.pending_shares_to_burn: Balance<R>`.
    #[account(
        init,
        payer = payer,
        seeds = [VAULT_PENDING_SHARES_SEED, vault.key().as_ref()],
        bump,
        token::mint = share_mint,
        token::authority = vault,
        token::token_program = share_token_program,
    )]
    pub vault_pending_shares: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Backing store for `Vault.pending_withdrawals: Queue<WithdrawalRequest>`.
    #[account(
        init,
        payer = payer,
        space = 8 + WithdrawalQueue::INIT_SPACE,
        seeds = [WITHDRAWAL_QUEUE_SEED, vault.key().as_ref()],
        bump,
    )]
    pub withdrawal_queue: Box<Account<'info, WithdrawalQueue>>,

    #[account(mut)]
    pub payer: Signer<'info>,

    /// SPL Token or Token-2022, whichever owns `collateral_mint`.
    pub collateral_token_program: Interface<'info, TokenInterface>,
    /// SPL Token or Token-2022, whichever owns `share_mint`. The two mints do
    /// not have to live under the same program.
    pub share_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::solana_program::program_pack::Pack;
    use anchor_spl::token_2022::spl_token_2022::extension::{
        interest_bearing_mint::InterestBearingConfig, mint_close_authority::MintCloseAuthority,
        non_transferable::NonTransferable, pausable::PausableConfig,
        permanent_delegate::PermanentDelegate, transfer_fee::TransferFeeConfig,
        transfer_hook::TransferHook, BaseStateWithExtensionsMut, StateWithExtensionsMut,
    };

    /// Account data for an initialized Token-2022 mint carrying `extensions`,
    /// each left at its default (for `TransferHook`: no hook program set).
    fn token_2022_mint(extensions: &[ExtensionType]) -> Vec<u8> {
        let len = ExtensionType::try_calculate_account_len::<SplMint>(extensions).unwrap();
        let mut data = vec![0u8; len];
        let mut state = StateWithExtensionsMut::<SplMint>::unpack_uninitialized(&mut data).unwrap();
        for extension in extensions {
            match extension {
                ExtensionType::TransferHook => {
                    state.init_extension::<TransferHook>(true).unwrap();
                }
                ExtensionType::TransferFeeConfig => {
                    state.init_extension::<TransferFeeConfig>(true).unwrap();
                }
                ExtensionType::PermanentDelegate => {
                    state.init_extension::<PermanentDelegate>(true).unwrap();
                }
                ExtensionType::Pausable => {
                    state.init_extension::<PausableConfig>(true).unwrap();
                }
                ExtensionType::MintCloseAuthority => {
                    state.init_extension::<MintCloseAuthority>(true).unwrap();
                }
                ExtensionType::NonTransferable => {
                    state.init_extension::<NonTransferable>(true).unwrap();
                }
                ExtensionType::InterestBearingConfig => {
                    state.init_extension::<InterestBearingConfig>(true).unwrap();
                }
                other => panic!("test helper does not build {other:?}"),
            }
        }
        state.base.decimals = 6;
        state.base.is_initialized = true;
        state.pack_base();
        state.init_account_type().unwrap();
        data
    }

    fn collateral_check(extensions: &[ExtensionType]) -> Result<()> {
        let data = token_2022_mint(extensions);
        let found = extensions_of(&anchor_spl::token_2022::ID, &data)?;
        reject_extensions(&found, FORBIDDEN_COLLATERAL_EXTENSIONS)
    }

    #[test]
    fn collateral_with_a_transfer_hook_is_rejected_even_with_no_program_set() {
        // The extension alone is enough: its authority can set a hook program
        // after the vault exists, at which point every collateral transfer
        // would fail.
        assert!(collateral_check(&[ExtensionType::TransferHook]).is_err());
    }

    #[test]
    fn collateral_with_a_transfer_fee_is_rejected() {
        assert!(collateral_check(&[ExtensionType::TransferFeeConfig]).is_err());
    }

    /// The hole the other collateral checks sit on: the close authority can
    /// close the mint once its supply is zero, and anyone can then build a new
    /// mint at the same address carrying a transfer fee or a transfer hook.
    /// Every check here runs once, at vault creation.
    #[test]
    fn collateral_with_a_mint_close_authority_is_rejected() {
        assert!(collateral_check(&[ExtensionType::MintCloseAuthority]).is_err());
    }

    /// No deposit could reach custody and nothing in the vault could leave.
    #[test]
    fn non_transferable_collateral_is_rejected() {
        assert!(collateral_check(&[ExtensionType::NonTransferable]).is_err());
    }

    /// Raw balances are untouched, so custody is safe; the UI amount grows at
    /// a rate the vault neither knows nor prices.
    #[test]
    fn interest_bearing_collateral_is_rejected() {
        assert!(collateral_check(&[ExtensionType::InterestBearingConfig]).is_err());
    }

    /// A share token would carry two yield mechanisms: the managed rate and
    /// the mint's own accrual.
    #[test]
    fn interest_bearing_shares_are_rejected_on_both_vault_kinds() {
        assert!(share_check(&[ExtensionType::InterestBearingConfig]).is_err());
        assert!(permissioned_share_check(&[ExtensionType::InterestBearingConfig]).is_err());
    }

    #[test]
    fn issuer_trust_extensions_are_left_to_the_protocol_admin() {
        assert!(collateral_check(&[ExtensionType::PermanentDelegate]).is_ok());
        assert!(collateral_check(&[]).is_ok());
    }

    #[test]
    fn a_pausable_collateral_mint_is_rejected() {
        // Not an issuer-trust call like PermanentDelegate: a paused mint is
        // invisible to settlement's deliverability check, which reads the
        // token ACCOUNT's extensions, so the payout would be attempted and
        // abort the batch at the FIFO head.
        assert!(collateral_check(&[ExtensionType::Pausable]).is_err());
    }

    fn share_check(extensions: &[ExtensionType]) -> Result<()> {
        let data = token_2022_mint(extensions);
        let found = extensions_of(&anchor_spl::token_2022::ID, &data)?;
        reject_extensions(&found, FORBIDDEN_SHARE_EXTENSIONS)
    }

    #[test]
    fn a_pausable_share_mint_is_rejected() {
        // A pause authority halts minting, burning and transferring for the
        // mint. Accepting one would let a third party stop deposits,
        // redemptions and settlement at will, which Move's `TreasuryCap`
        // cannot do — the whole point of this list.
        assert!(share_check(&[ExtensionType::Pausable]).is_err());
        // Still rejected for the share mint even though collateral tolerates
        // issuer-trust extensions.
        assert!(share_check(&[ExtensionType::PermanentDelegate]).is_err());
        assert!(share_check(&[]).is_ok());
    }

    fn permissioned_share_check(extensions: &[ExtensionType]) -> Result<()> {
        let data = token_2022_mint(extensions);
        let found = extensions_of(&anchor_spl::token_2022::ID, &data)?;
        reject_extensions(&found, FORBIDDEN_SHARE_EXTENSIONS_PERMISSIONED)
    }

    #[test]
    fn a_permissioned_share_mint_may_carry_a_permanent_delegate() {
        // The one extension the permissioned list allows, because the vault
        // must BE that delegate to seize. Who holds it is checked separately,
        // against the mint, since the extension being present says nothing
        // about whose key is in it.
        assert!(permissioned_share_check(&[ExtensionType::PermanentDelegate]).is_ok());
        // And it stays rejected on an ordinary vault.
        assert!(share_check(&[ExtensionType::PermanentDelegate]).is_err());
    }

    #[test]
    fn a_permissioned_share_mint_still_rejects_everything_else() {
        // Permissioning widens the list by exactly one entry. In particular
        // `DefaultAccountState` stays out: accounts born frozen would make
        // every mint_to fail until thawed, which is a larger change than
        // freeze and seizure and is not implemented.
        for extension in [
            ExtensionType::TransferFeeConfig,
            ExtensionType::TransferHook,
            ExtensionType::Pausable,
        ] {
            assert!(
                permissioned_share_check(&[extension]).is_err(),
                "{extension:?} should stay rejected on a permissioned share mint"
            );
        }
        assert!(
            FORBIDDEN_SHARE_EXTENSIONS_PERMISSIONED.contains(&ExtensionType::DefaultAccountState)
        );
        // Exactly one entry apart, so the two lists cannot drift.
        assert_eq!(
            FORBIDDEN_SHARE_EXTENSIONS.len(),
            FORBIDDEN_SHARE_EXTENSIONS_PERMISSIONED.len() + 1
        );
        for extension in FORBIDDEN_SHARE_EXTENSIONS_PERMISSIONED {
            assert!(FORBIDDEN_SHARE_EXTENSIONS.contains(extension));
        }
    }

    #[test]
    fn a_classic_spl_token_mint_has_no_extensions() {
        let mut data = vec![0u8; SplMint::LEN];
        SplMint {
            decimals: 6,
            is_initialized: true,
            ..Default::default()
        }
        .pack_into_slice(&mut data);
        let found = extensions_of(&anchor_spl::token::ID, &data).unwrap();
        assert!(found.is_empty());
    }
}
