/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Builds instructions from the generated IDL.
 *
 * The program has seventy instructions and the account lists are long, so
 * hand-writing a `keys` array per test is how a suite ends up asserting
 * against its own copy of the layout rather than the program's. Account ORDER
 * and the `writable`/`signer` flags come from `target/idl/ember_vaults.json`;
 * the test only says which pubkey fills each NAME. A layout change then
 * surfaces as a missing name, not as a silently mis-ordered transaction.
 */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, WORKSPACE_DIR, eventCpiAccounts, instructionDiscriminator } from "../scripts/common";

interface IdlAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
}
interface IdlInstruction {
  name: string;
  accounts: IdlAccount[];
  args: { name: string }[];
}

const IDL_PATH = join(WORKSPACE_DIR, "target/idl/ember_vaults.json");

let cache: Map<string, IdlInstruction> | null = null;
function instructions(): Map<string, IdlInstruction> {
  if (cache === null) {
    const raw = JSON.parse(readFileSync(IDL_PATH, "utf8")) as { instructions: IdlInstruction[] };
    cache = new Map(raw.instructions.map((i) => [i.name, i]));
  }
  return cache;
}

/**
 * A `#[constant]`'s value, as the IDL carries it (always a string).
 *
 * The program is the only place these numbers are decided. Anything else that
 * needs one - the scripts, the SDK, these tests - should read it from here
 * rather than keep a copy that nothing checks.
 */
export function idlConstant(name: string): string {
  const raw = JSON.parse(readFileSync(IDL_PATH, "utf8")) as {
    constants?: { name: string; value: string }[];
  };
  const found = (raw.constants ?? []).find((c) => c.name === name);
  if (found === undefined) {
    throw new Error(`the IDL has no constant ${name}; is it marked #[constant]?`);
  }
  return found.value;
}

/** Accounts every instruction can fill without being told. */
export function defaultAccounts(programId: PublicKey): Record<string, PublicKey> {
  const [eventAuthority] = eventCpiAccounts(programId).map((a) => a.pubkey) as [PublicKey, PublicKey];
  return {
    system_program: SystemProgram.programId,
    token_program: TOKEN_PROGRAM_ID,
    event_authority: eventAuthority,
    program: programId,
  };
}

export interface BuildOptions {
  programId: PublicKey;
  /** Pubkey per account NAME. Missing names are an error, not a silent skip. */
  accounts: Record<string, PublicKey>;
  /** Borsh-encoded args, without the discriminator. */
  args?: Buffer;
  /** Appended after the fixed accounts, for the batched settlement paths. */
  remaining?: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[];
}

export function buildIx(name: string, options: BuildOptions): TransactionInstruction {
  const definition = instructions().get(name);
  if (definition === undefined) throw new Error(`no instruction '${name}' in the IDL`);

  const supplied = { ...defaultAccounts(options.programId), ...options.accounts };
  const keys = definition.accounts.map((account) => {
    const pubkey = supplied[account.name];
    if (pubkey === undefined) {
      throw new Error(
        `${name}: no pubkey given for account '${account.name}'. ` +
          `It wants: ${definition.accounts.map((a) => a.name).join(", ")}`,
      );
    }
    return { pubkey, isSigner: account.signer === true, isWritable: account.writable === true };
  });

  return new TransactionInstruction({
    programId: options.programId,
    keys: [...keys, ...(options.remaining ?? [])],
    data: Buffer.concat([instructionDiscriminator(name), options.args ?? Buffer.alloc(0)]),
  });
}

/** The account names an instruction wants, for writing a new test against it. */
export const accountNames = (name: string): string[] => {
  const definition = instructions().get(name);
  if (definition === undefined) throw new Error(`no instruction '${name}' in the IDL`);
  return definition.accounts.map((a) => a.name);
};

// --- borsh arg encoding ------------------------------------------------------

export const bool = (v: boolean): Buffer => Buffer.from([v ? 1 : 0]);
export const u64 = (v: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
export const u128 = (v: bigint): Buffer => {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(v & 0xffffffffffffffffn, 0);
  b.writeBigUInt64LE(v >> 64n, 8);
  return b;
};
export const pubkey = (v: PublicKey): Buffer => v.toBuffer();
export const str = (v: string): Buffer => {
  const body = Buffer.from(v, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
};
export const vecPubkey = (v: PublicKey[]): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(v.length);
  return Buffer.concat([len, ...v.map((p) => p.toBuffer())]);
};
export const args = (...parts: Buffer[]): Buffer => Buffer.concat(parts);

export const TOKEN_PROGRAMS = { classic: TOKEN_PROGRAM_ID, token2022: TOKEN_2022_PROGRAM_ID };
