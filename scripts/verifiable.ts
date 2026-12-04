/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/** What a reproducible build of this program is defined by. */

/**
 * The container a deployed binary is built in, and the SBPF version it targets.
 *
 * Both are inputs to the bytecode, so `yarn deploy` and `yarn verify` have to
 * agree on them: given different values `solana-verify` reproduces a different
 * binary and reports a mismatch against a program that is perfectly fine. It
 * defaults to `--arch v0` where anchor defaults to v3, which is the usual way
 * to get one.
 */
export const VERIFIABLE_IMAGE = "solanafoundation/solana-verifiable-build:4.3.0";
export const VERIFIABLE_ARCH = "v3";

/** The public mirror the remote builder clones; it has its own commit hashes. */
export const PUBLIC_MIRROR = "https://github.com/ember-protocol/Ember-Vaults-Solana";

/** Where a submitted build is reported. */
export const VERIFY_STATUS_URL = "https://verify.osec.io/status";

/**
 * The smallest growth `solana program extend` accepts.
 *
 * It refuses anything less with "requires a minimum of 10240 additional
 * bytes", so asking for exactly what a binary overruns by fails whenever that
 * is a smaller number - which is the common case, since a rebuild of the same
 * source grows by a page or two.
 */
export const MIN_EXTEND_BYTES = 10_240;
