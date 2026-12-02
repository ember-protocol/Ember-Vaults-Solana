/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Metaplex Token Metadata, shared by create-collateral-mint and create-vault.
 *
 * A classic SPL Token mint is 82 bytes of authorities, supply and decimals,
 * with nowhere to put a name or a symbol. Wallets and explorers read those
 * from a Token Metadata account at a PDA of the metadata program, which is
 * what this module writes.
 *
 * Token-2022 can carry the same fields inline via `MetadataPointer` and
 * `TokenMetadata`, but support for them across wallets, explorers and venues
 * is still thinner than for Metaplex, so both mints stay classic SPL.
 */

import {
  type Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";

import { type Cluster, die, u32le } from "./common";

export const TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/** Metaplex Token Metadata field limits, in bytes. */
export const MAX_NAME_LEN = 32;
export const MAX_SYMBOL_LEN = 10;
export const MAX_URI_LEN = 200;

/** The name, symbol and URI of a token, plus who may later change them. */
export interface MetadataArgs {
  name: string;
  symbol: string;
  uri: string;
  updateAuthority: PublicKey;
  isMutable: boolean;
}

export const metadataAddress = (mint: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("metadata"), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    TOKEN_METADATA_PROGRAM_ID,
  )[0];

const borshString = (s: string): Buffer => {
  const b = Buffer.from(s, "utf8");
  return Buffer.concat([u32le(b.length), b]);
};

/** Fails with a Metaplex limit message if `value` is too long to store. */
export function checkLength(value: string, max: number, what: string): void {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > max) die(`${what} is ${bytes} bytes; the Metaplex limit is ${max}`);
}

/** Checks name, symbol and URI against the Metaplex limits. */
export function checkMetadata(name: string, symbol: string, uri: string): void {
  checkLength(name, MAX_NAME_LEN, "name");
  checkLength(symbol, MAX_SYMBOL_LEN, "symbol");
  checkLength(uri, MAX_URI_LEN, "uri");
  if (!name.trim()) die("name must not be empty");
  if (!symbol.trim()) die("symbol must not be empty");
}

/**
 * Token Metadata `CreateMetadataAccountV3` (instruction 33). Borsh args:
 *
 *   DataV2 { name, symbol, uri: String, seller_fee_basis_points: u16,
 *            creators, collection, uses: Option<_> = None }
 *   is_mutable: bool, collection_details: Option<_> = None
 *
 * Royalties, creators, collections and uses are NFT features with no meaning
 * for a fungible token, so they are always zero / None.
 *
 * `mintAuthority` must sign. For a vault share mint that means writing the
 * metadata while the payer still holds the mint authority, before handing it
 * to the vault PDA, which can only sign from inside the program.
 */
export function createMetadataAccountV3(
  p: MetadataArgs,
  mint: PublicKey,
  mintAuthority: PublicKey,
  payer: PublicKey,
): TransactionInstruction {
  const sellerFeeBasisPoints = Buffer.alloc(2);
  return new TransactionInstruction({
    programId: TOKEN_METADATA_PROGRAM_ID,
    keys: [
      { pubkey: metadataAddress(mint), isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: mintAuthority, isSigner: true, isWritable: false },
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: p.updateAuthority, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from([33]),
      borshString(p.name),
      borshString(p.symbol),
      borshString(p.uri),
      sellerFeeBasisPoints,
      Buffer.from([0, 0, 0]), // creators, collection, uses: None
      Buffer.from([p.isMutable ? 1 : 0]),
      Buffer.from([0]), // collection_details: None
    ]),
  });
}

/**
 * Prefix of a Metaplex `Metadata` account: key u8 | update_authority | mint |
 * name | symbol | uri (Strings, NUL-padded to their maximum length).
 */
export function decodeMetadata(
  data: Buffer,
): { updateAuthority: PublicKey; name: string; symbol: string; uri: string } {
  let o = 65;
  const str = () => {
    const len = data.readUInt32LE(o);
    const s = data.subarray(o + 4, o + 4 + len).toString("utf8").replace(/\0+$/, "");
    o += 4 + len;
    return s;
  };
  return {
    updateAuthority: new PublicKey(data.subarray(1, 33)),
    name: str(),
    symbol: str(),
    uri: str(),
  };
}

/**
 * Fails unless the Token Metadata program is on this cluster. A stock local
 * validator does not include it.
 */
export async function assertMetadataProgram(connection: Connection, cluster: Cluster): Promise<void> {
  const program = await connection.getAccountInfo(TOKEN_METADATA_PROGRAM_ID);
  if (program?.executable) return;
  die(
    `the Metaplex Token Metadata program is not on this cluster.\n` +
      (cluster === "localnet"
        ? `       A local validator does not include it. Restart yours with it cloned from mainnet:\n` +
          `         solana-test-validator --reset \\\n` +
          `           --clone-upgradeable-program ${TOKEN_METADATA_PROGRAM_ID.toBase58()} --url mainnet-beta\n` +
          `       or pass --no-metadata to create the mint without a name and symbol.`
        : `       Pass --no-metadata to create the mint without a name and symbol.`),
  );
}
