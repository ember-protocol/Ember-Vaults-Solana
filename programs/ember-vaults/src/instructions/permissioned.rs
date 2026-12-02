/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

//! Freezing, thawing and seizing shares on a permissioned vault.
//!
//! Solana-only. Move's `Coin<R>` has neither capability, and EVM's vaults
//! expose a blacklist rather than token-level control, so nothing here has a
//! counterpart on the other two chains.
//!
//! # What a permissioned vault is
//!
//! [`Vault::permissioned`] is true when the share mint named the vault PDA as
//! its freeze authority at MINT creation. Everything here follows from that
//! one fact, and from the fact that it cannot be arranged afterwards: a mint
//! with no freeze authority can never be given one, and an extension cannot be
//! added to a live mint. So the capability is chosen when the mint is made,
//! `create_vault` checks it, and no instruction can turn it on or off later.
//!
//! # Freeze is not a lock the vault can work around
//!
//! A frozen account is immobile to EVERYONE, the permanent delegate included.
//! Measured on a validator: a delegate burn against a frozen account fails
//! with `AccountFrozen`, and the same burn succeeds once the account is
//! thawed. So [`seize_shares`] thaws, acts, and restores the previous state
//! in one instruction rather than assuming its authority overrides the freeze.
//!
//! # The escrow is not freezable
//!
//! `vault_pending_shares` holds shares already committed to the withdrawal
//! queue. Freezing it would stop every redemption transferring in AND every
//! settlement burning out, with no instruction able to undo it, so the
//! handler rejects it by address.
//!
//! # Freezing and the withdrawal queue
//!
//! A queued withdrawal that PAYS OUT is unaffected. The shares moved into
//! escrow when the request was made, so settlement never touches the holder's
//! own account and the collateral leaves as usual.
//!
//! A queued withdrawal that is SKIPPED is the opposite case, and the one this
//! module originally got wrong. Settlement returns the escrowed shares to the
//! owner's own account, and a frozen account cannot RECEIVE either, so the
//! transfer would abort the whole batch with the request still at the head.
//! Both skip triggers are reachable: the holder can still call
//! `cancel_pending_withdrawal_request`, which touches no token account, and
//! the operator blacklisting them is the natural pairing with a freeze. So
//! `process::settle` thaws, returns and refreezes through
//! [`set_token_account_frozen`], exactly as [`seize_shares`] does, and a
//! frozen holder ends the batch frozen with their shares back.
//!
//! # Pauses
//!
//! Freezing and thawing take NO pause gate. A pause is
//! a containment tool and so is a freeze; letting the first disable the second
//! means the usual incident reflex - pause first - silently disarms the
//! response, and it would leave the guardian locked out by a bit they set
//! themselves. Thawing must stay reachable for the same reason: a mistaken
//! freeze has to be undoable without waiting for an unpause. This matches
//! `guardian_set_blacklisted_account`, which takes no pause gate either.
//!
//! [`seize_shares`] keeps both gates, because it is the one instruction here
//! that MOVES VALUE. A protocol pause and the guardian-only `paused_privileged`
//! bit are the only brakes on a compromised vault admin, and seizure is
//! exactly what they would be used to stop. The rule the three gates encode:
//! a pause means no value moves, and freezing moves none.

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::extension::{
    permanent_delegate::PermanentDelegate, BaseStateWithExtensions, StateWithExtensions,
};
use anchor_spl::token_2022::spl_token_2022::state::Mint as SplMint;
use anchor_spl::token_interface::{
    self, Burn, FreezeAccount, Mint, ThawAccount, TokenAccount, TokenInterface, TransferChecked,
};

use crate::constants::*;
use crate::errors::EmberError;
use crate::events;
use crate::state::{now_ms, ProtocolConfig, Vault};

/// A mint's permanent delegate, or `None` for a classic SPL mint or a
/// Token-2022 mint without the extension.
///
/// `pub(crate)` because `create_vault` asks the same question of the share
/// mint when it decides whether to admit one.
///
/// A delegate set to the zero key reads as `None` through
/// `OptionalNonZeroPubkey`, which is why `create_vault` admits such a mint and
/// [`seize_shares`] then refuses it with `PermanentDelegateMissing`.
pub(crate) fn permanent_delegate(mint: &InterfaceAccount<Mint>) -> Result<Option<Pubkey>> {
    let info = mint.to_account_info();
    if info.owner != &anchor_spl::token_2022::ID {
        return Ok(None);
    }
    let data = info.try_borrow_data()?;
    let state = StateWithExtensions::<SplMint>::unpack(&data)
        .map_err(|_| error!(EmberError::InvalidAccount))?;
    match state.get_extension::<PermanentDelegate>() {
        Ok(extension) => Ok(Option::<Pubkey>::from(extension.delegate)),
        Err(_) => Ok(None),
    }
}

/// Rejects the vault's own share escrow.
///
/// Derived rather than passed, so there is no account for a caller to
/// substitute. See this module's docs for what freezing it would cost.
fn reject_share_escrow(vault: &Pubkey, account: &Pubkey, program_id: &Pubkey) -> Result<()> {
    let (escrow, _) =
        Pubkey::find_program_address(&[VAULT_PENDING_SHARES_SEED, vault.as_ref()], program_id);
    require_keys_neq!(*account, escrow, EmberError::InvalidAccount);
    Ok(())
}

/// Freezes or thaws one token account, with the vault PDA signing as the
/// mint's freeze authority.
///
/// `pub(crate)` because withdrawal settlement needs the same two CPIs around
/// its return leg; see the module docs on the skip branch.
pub(crate) fn set_token_account_frozen<'info>(
    token_program: Pubkey,
    account: AccountInfo<'info>,
    mint: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    signer_seeds: &[&[&[u8]]],
    frozen: bool,
) -> Result<()> {
    if frozen {
        token_interface::freeze_account(CpiContext::new_with_signer(
            token_program,
            FreezeAccount {
                account,
                mint,
                authority,
            },
            signer_seeds,
        ))
    } else {
        token_interface::thaw_account(CpiContext::new_with_signer(
            token_program,
            ThawAccount {
                account,
                mint,
                authority,
            },
            signer_seeds,
        ))
    }
}

/// Freezes or thaws one share account. Signed by the vault admin OR the
/// protocol guardian.
///
/// One instruction for both, because the accounts are identical either way
/// and Anchor gates on the account struct: a second entry point would differ
/// only in which key it compares against. The guardian is on it for the same
/// reason as `guardian_set_blacklisted_account` — containment has to be
/// reachable when a response cannot wait for the vault admin.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is neither the vault admin nor
///   the protocol guardian
/// - [`EmberError::NotPermissioned`] — the vault's shares are not permissioned
/// - [`EmberError::InvalidAccount`] — the account is the vault's share escrow
/// - [`EmberError::InvalidStatus`] — the account is already in that state
///
/// Deliberately ungated by any pause; see the module docs.
pub fn set_share_account_frozen(ctx: Context<ShareAccountOp>, frozen: bool) -> Result<()> {
    let signer = ctx.accounts.signer.key();
    // `verify_guardian` refuses a default-Pubkey guardian, so an unset
    // guardian slot cannot be signed for by the default key.
    require!(
        signer == ctx.accounts.vault.admin || ctx.accounts.config.verify_guardian(&signer).is_ok(),
        EmberError::InvalidPermission
    );

    ctx.accounts.vault.verify_permissioned()?;

    let vault_key = ctx.accounts.vault.key();
    reject_share_escrow(
        &vault_key,
        &ctx.accounts.share_account.key(),
        ctx.program_id,
    )?;

    // Idempotence is an error rather than a no-op, as elsewhere in the
    // program: a second freeze usually means the operator is working from a
    // stale view. `InvalidStatus` rather than `SameValue` because this is a
    // boolean status flip, which is what `guardian_set_vault_paused_status`
    // uses; `SameValue` is the program's scalar-setter code.
    require!(
        ctx.accounts.share_account.is_frozen() != frozen,
        EmberError::InvalidStatus
    );

    let share_mint_key = ctx.accounts.vault.share_mint;
    let bump = [ctx.accounts.vault.bump];
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&seeds];

    set_token_account_frozen(
        ctx.accounts.share_token_program.key(),
        ctx.accounts.share_account.to_account_info(),
        ctx.accounts.share_mint.to_account_info(),
        ctx.accounts.vault.to_account_info(),
        signer_seeds,
        frozen,
    )?;

    let account_key = ctx.accounts.share_account.key();
    let vault = &mut ctx.accounts.vault;
    vault.sequence_number += 1;
    emit_cpi!(events::VaultShareAccountFrozenEvent {
        vault_id: vault_key,
        account: account_key,
        frozen,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

/// Takes `amount` shares from a holder, burning them or moving them to
/// `destination`. Vault-admin gated.
///
/// Thaws the source if it is frozen, acts, then restores the freeze, because
/// a permanent delegate cannot touch a frozen account (module docs). A
/// sanctioned holder therefore ends the instruction frozen again.
///
/// `burn` picks between two different outcomes, and the choice is a policy
/// one. Burning drops the share supply and leaves the collateral that backed
/// those shares in the vault; because redemption is priced by the managed
/// `rate` rather than pro rata against the pool, that surplus does NOT reach
/// the remaining holders on its own — the rate manager has to LOWER the rate
/// to distribute it. Redemption pays `shares / rate`, so a lower rate is more
/// collateral per share; raising it would take value away from the holders
/// the surplus is meant for. Transferring instead keeps the supply intact and
/// hands the shares, and the claim they carry, to `destination`.
///
/// Errors:
/// - [`EmberError::InvalidPermission`] — caller is not the vault admin
/// - [`EmberError::NotPermissioned`] — the vault's shares are not permissioned
/// - [`EmberError::PermanentDelegateMissing`] — the mint has no permanent
///   delegate, or it is not this vault
/// - [`EmberError::InvalidAccount`] — the source or the destination is the
///   vault's share escrow, the destination is the source, or `burn` is false
///   and no destination was passed
/// - [`EmberError::InvalidAmount`] — `amount` is zero
///
/// Unlike the freeze pair this keeps BOTH pause gates, because it is the one
/// instruction in this module that moves value. See the module docs.
pub fn seize_shares(ctx: Context<SeizeShares>, amount: u64, burn: bool) -> Result<()> {
    ctx.accounts.config.verify_protocol_not_paused()?;
    require_keys_eq!(
        ctx.accounts.signer.key(),
        ctx.accounts.vault.admin,
        EmberError::InvalidPermission
    );
    ctx.accounts.vault.verify_permissioned()?;
    ctx.accounts
        .vault
        .verify_privileged_operations_not_paused()?;
    require!(amount > 0, EmberError::InvalidAmount);

    let vault_key = ctx.accounts.vault.key();
    reject_share_escrow(
        &vault_key,
        &ctx.accounts.share_account.key(),
        ctx.program_id,
    )?;

    // The vault must be the delegate itself. `create_vault` already refuses a
    // permanent delegate that is anyone else, so this is the mint having none.
    require!(
        permanent_delegate(&ctx.accounts.share_mint)? == Some(vault_key),
        EmberError::PermanentDelegateMissing
    );

    // Settle fee accrual BEFORE the supply can move, as every other path that
    // changes the share supply does. `charge_accrued_platform_fees` prices the
    // whole window since `last_charged_at` against the supply it is handed and
    // advances `last_charged_at` unconditionally, so a burn that ran first
    // would have that window priced at the reduced supply, with the difference
    // given up for good. Only the burn branch moves the supply; settling on
    // both keeps the two branches on one timeline.
    let total_shares = ctx.accounts.share_mint.supply;
    let current_time = now_ms()?;
    if let Some(event) =
        ctx.accounts
            .vault
            .charge_accrued_platform_fees(vault_key, total_shares, current_time)?
    {
        emit_cpi!(event);
    }

    let share_mint_key = ctx.accounts.vault.share_mint;
    let bump = [ctx.accounts.vault.bump];
    let seeds = Vault::signer_seeds(&share_mint_key, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&seeds];

    // Thaw first: a permanent delegate cannot move a frozen account.
    let was_frozen = ctx.accounts.share_account.is_frozen();
    if was_frozen {
        set_token_account_frozen(
            ctx.accounts.share_token_program.key(),
            ctx.accounts.share_account.to_account_info(),
            ctx.accounts.share_mint.to_account_info(),
            ctx.accounts.vault.to_account_info(),
            signer_seeds,
            false,
        )?;
    }

    let destination_key = if burn {
        token_interface::burn(
            CpiContext::new_with_signer(
                ctx.accounts.share_token_program.key(),
                Burn {
                    mint: ctx.accounts.share_mint.to_account_info(),
                    from: ctx.accounts.share_account.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                signer_seeds,
            ),
            amount,
        )?;
        Pubkey::default()
    } else {
        let destination = ctx
            .accounts
            .destination
            .as_ref()
            .ok_or(EmberError::InvalidAccount)?;
        // Shares moved into the escrow could never leave it: settlement burns
        // exactly `request.shares` against `pending_shares_to_burn`, never the
        // account balance. They would sit in `supply` for good, inflating the
        // TVL that prices the platform fee and eating `max_tvl` headroom.
        reject_share_escrow(&vault_key, &destination.key(), ctx.program_id)?;
        // Both token programs treat a self-transfer as a validated no-op, so
        // this would otherwise emit a seizure event for shares that never
        // moved, and thaw and refreeze the account around nothing.
        require_keys_neq!(
            destination.key(),
            ctx.accounts.share_account.key(),
            EmberError::InvalidAccount
        );
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.share_token_program.key(),
                TransferChecked {
                    from: ctx.accounts.share_account.to_account_info(),
                    mint: ctx.accounts.share_mint.to_account_info(),
                    to: destination.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                signer_seeds,
            ),
            amount,
            ctx.accounts.share_mint.decimals,
        )?;
        destination.key()
    };

    // Leave the account as it was found: a sanctioned holder stays sanctioned.
    if was_frozen {
        set_token_account_frozen(
            ctx.accounts.share_token_program.key(),
            ctx.accounts.share_account.to_account_info(),
            ctx.accounts.share_mint.to_account_info(),
            ctx.accounts.vault.to_account_info(),
            signer_seeds,
            true,
        )?;
    }

    let from = ctx.accounts.share_account.key();
    let vault = &mut ctx.accounts.vault;
    vault.sequence_number += 1;
    emit_cpi!(events::VaultSharesSeizedEvent {
        vault_id: vault_key,
        from,
        amount,
        burned: burn,
        destination: destination_key,
        sequence_number: vault.sequence_number,
    });
    Ok(())
}

// === Accounts ===

/// Accounts for [`set_share_account_frozen`]. `signer` is the vault admin or
/// the protocol guardian; the handler accepts either.
#[event_cpi]
#[derive(Accounts)]
pub struct ShareAccountOp<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    /// Pinned to the vault, and tying the token program to it so the two
    /// `Interface` slots cannot be swapped.
    #[account(
        address = vault.share_mint @ EmberError::InvalidAccount,
        mint::token_program = share_token_program,
    )]
    pub share_mint: InterfaceAccount<'info, Mint>,

    /// The holder's share account. Checked against the vault's own escrow in
    /// the handler, by derived address rather than by a passed account.
    #[account(
        mut,
        token::mint = share_mint,
        token::token_program = share_token_program,
    )]
    pub share_account: InterfaceAccount<'info, TokenAccount>,

    pub signer: Signer<'info>,
    pub share_token_program: Interface<'info, TokenInterface>,
}

/// Accounts for [`seize_shares`]. `destination` is required when `burn` is
/// false and ignored otherwise.
#[event_cpi]
#[derive(Accounts)]
pub struct SeizeShares<'info> {
    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [VAULT_SEED, vault.share_mint.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        address = vault.share_mint @ EmberError::InvalidAccount,
        mint::token_program = share_token_program,
    )]
    pub share_mint: InterfaceAccount<'info, Mint>,

    /// The holder being seized from.
    #[account(
        mut,
        token::mint = share_mint,
        token::token_program = share_token_program,
    )]
    pub share_account: InterfaceAccount<'info, TokenAccount>,

    /// Where the shares go when they are not burned. Must be able to receive
    /// them: an account frozen by this same vault would fail the transfer and
    /// fail the whole instruction, which is the safe direction.
    #[account(
        mut,
        token::mint = share_mint,
        token::token_program = share_token_program,
    )]
    pub destination: Option<InterfaceAccount<'info, TokenAccount>>,

    /// The vault admin.
    pub signer: Signer<'info>,
    pub share_token_program: Interface<'info, TokenInterface>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::tests::vault;

    const BASE: u64 = 1_000_000_000;

    #[test]
    fn an_ordinary_vault_refuses_every_permissioned_operation() {
        let v = vault(BASE, 0);
        assert!(!v.permissioned);
        assert!(v.verify_permissioned().is_err());
    }

    #[test]
    fn a_permissioned_vault_allows_them() {
        let mut v = vault(BASE, 0);
        v.permissioned = true;
        assert!(v.verify_permissioned().is_ok());
    }

    #[test]
    fn the_three_gates_differ_on_purpose() {
        // Freezing and thawing ask only whether the vault is permissioned, so
        // no pause can disarm containment or trap a holder in a freeze that
        // was a mistake. Seizing additionally asks both pause gates, because
        // it is the one operation here that moves value, and those gates are
        // the only brakes on a compromised vault admin.
        let mut v = vault(BASE, 0);
        v.permissioned = true;
        v.paused = true;
        v.paused_privileged = true;

        assert!(v.verify_permissioned().is_ok());
        assert!(v.verify_privileged_operations_not_paused().is_err());
    }

    #[test]
    fn seizing_settles_the_fee_window_before_the_burn_moves_supply() {
        // `charge_accrued_platform_fees` prices the whole window since
        // `last_charged_at` against the supply it is handed, then advances the
        // clock whether or not anything was charged. Burning before settling
        // therefore prices the window that PRECEDED the burn at the reduced
        // supply, and the shortfall can never be recovered. `seize_shares`
        // settles first for exactly this reason.
        let vault_key = Pubkey::new_unique();
        let supply: u64 = 1_000_000_000;
        let seized: u64 = supply / 2;
        let window: u64 = 86_400_000;
        let fee_percentage: u64 = 100_000_000; // 10%

        let mut settled_first = vault(BASE, fee_percentage);
        settled_first
            .charge_accrued_platform_fees(vault_key, supply, window)
            .unwrap();

        let mut burned_first = vault(BASE, fee_percentage);
        burned_first
            .charge_accrued_platform_fees(vault_key, supply - seized, window)
            .unwrap();

        assert!(settled_first.fee.accrued > burned_first.fee.accrued);
        // And the clock moved identically in both, so the difference is lost
        // rather than rolled into the next window.
        assert_eq!(
            settled_first.fee.last_charged_at,
            burned_first.fee.last_charged_at
        );
    }

    #[test]
    fn the_share_escrow_is_rejected_at_both_ends_of_a_seizure() {
        // Freezing it would stop every redemption transferring in and every
        // settlement burning out, with no instruction able to undo it. The
        // address is derived here rather than passed, so there is nothing for
        // a caller to substitute.
        let program_id = crate::ID;
        let vault_key = Pubkey::new_unique();
        let (escrow, _) = Pubkey::find_program_address(
            &[VAULT_PENDING_SHARES_SEED, vault_key.as_ref()],
            &program_id,
        );

        // Applied to the SOURCE, where freezing would stop every redemption
        // transferring in, and to the DESTINATION of a seizure, where shares
        // would be stranded: settlement burns exactly `request.shares` against
        // `pending_shares_to_burn`, never the escrow balance.
        assert!(reject_share_escrow(&vault_key, &escrow, &program_id).is_err());
        // Any other share account is fine.
        assert!(reject_share_escrow(&vault_key, &Pubkey::new_unique(), &program_id).is_ok());
        // And the guard is per-vault: another vault's escrow is not this
        // vault's, so it must not be rejected here by accident.
        let other_vault = Pubkey::new_unique();
        let (other_escrow, _) = Pubkey::find_program_address(
            &[VAULT_PENDING_SHARES_SEED, other_vault.as_ref()],
            &program_id,
        );
        assert!(reject_share_escrow(&vault_key, &other_escrow, &program_id).is_ok());
    }
}
