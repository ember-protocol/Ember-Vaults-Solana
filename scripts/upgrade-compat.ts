/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Upgrade compatibility: compares the IDL of a deployed version with the IDL
 * of the code about to replace it, and reports what an upgrade would break.
 * Used by `yarn check-upgrade` and, before every upgrade, by `yarn deploy`.
 *
 * The Solana runtime checks none of this. An upgrade swaps the bytecode and
 * leaves every account untouched, so the new code reads old bytes with its own
 * layout. Findings are grouped by who they break:
 *
 *   accounts  existing on-chain data becomes unreadable or misread
 *   clients   callers or indexers built against the old IDL stop working
 *   check     probably fine, but look
 *
 * Also the git helpers that tie a deployment to the commit it was built from.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { type Cluster, PROGRAM_NAME, WORKSPACE_DIR, bold, die, dim, info, red, warn, yellow } from "./common";
import { manifestPath, readManifest } from "./deployments";

// --- IDL types (the subset of Anchor's IDL spec this needs) -------------------

export type IdlType =
  | string
  | { vec: IdlType }
  | { option: IdlType }
  | { array: [IdlType, number] }
  | { defined: { name: string } };

interface IdlField {
  name: string;
  type: IdlType;
}

interface IdlTypeDef {
  name: string;
  type:
    | { kind: "struct"; fields?: IdlField[] | IdlType[] }
    | { kind: "enum"; variants: { name: string; fields?: IdlField[] | IdlType[] }[] };
}

interface IdlInstructionAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  pda?: unknown;
  accounts?: IdlInstructionAccount[];
}

export interface Idl {
  address: string;
  instructions: {
    name: string;
    discriminator: number[];
    accounts: IdlInstructionAccount[];
    args: IdlField[];
  }[];
  accounts?: { name: string; discriminator: number[] }[];
  events?: { name: string; discriminator: number[] }[];
  errors?: { code: number; name: string }[];
  types?: IdlTypeDef[];
  constants?: { name: string; type: IdlType; value: string }[];
}

// --- findings ------------------------------------------------------------------

export type Severity = "accounts" | "clients" | "check";

export interface Finding {
  severity: Severity;
  /** Stable id, e.g. `account VaultAccount`, used by --accept. */
  id: string;
  message: string;
}

/** Collects findings for the comparison in progress; reset by [`compareIdls`]. */
let findings: Finding[] = [];
const report = (severity: Severity, id: string, message: string) => findings.push({ severity, id, message });

// --- type compatibility ----------------------------------------------------------

const typeDefs = (idl: Idl) => new Map((idl.types ?? []).map((t) => [t.name, t]));

/** Human-readable form of a type, with defined types left as names. */
function show(t: IdlType): string {
  if (typeof t === "string") return t;
  if ("vec" in t) return `Vec<${show(t.vec)}>`;
  if ("option" in t) return `Option<${show(t.option)}>`;
  if ("array" in t) return `[${show(t.array[0])}; ${t.array[1]}]`;
  return t.defined.name;
}

/** Struct and enum-variant fields are either named or tuple-style. */
const fieldTypes = (fields: IdlField[] | IdlType[] | undefined): IdlType[] =>
  (fields ?? []).map((f) => (typeof f === "object" && f !== null && "name" in f && "type" in f ? (f as IdlField).type : (f as IdlType)));

/**
 * Whether bytes written with `base` decode correctly as `next`, under Borsh.
 * Structural, so a renamed type with an identical layout is compatible. Enums
 * may gain variants at the end: existing data only uses the old indices.
 * Returns the reason when they are not compatible.
 */
function incompatibility(
  base: IdlType,
  next: IdlType,
  baseDefs: Map<string, IdlTypeDef>,
  nextDefs: Map<string, IdlTypeDef>,
  seen = new Set<string>(),
): string | null {
  if (typeof base === "string" || typeof next === "string") {
    return base === next ? null : `${show(base)} became ${show(next)}`;
  }
  if ("vec" in base && "vec" in next) return incompatibility(base.vec, next.vec, baseDefs, nextDefs, seen);
  if ("option" in base && "option" in next) return incompatibility(base.option, next.option, baseDefs, nextDefs, seen);
  if ("array" in base && "array" in next) {
    if (base.array[1] !== next.array[1]) return `${show(base)} became ${show(next)}`;
    return incompatibility(base.array[0], next.array[0], baseDefs, nextDefs, seen);
  }
  if ("defined" in base && "defined" in next) {
    const key = `${base.defined.name}->${next.defined.name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const b = baseDefs.get(base.defined.name);
    const n = nextDefs.get(next.defined.name);
    if (!b || !n) return `definition of ${base.defined.name} missing`;
    if (b.type.kind !== n.type.kind) return `${b.name} changed from ${b.type.kind} to ${n.type.kind}`;
    if (b.type.kind === "struct" && n.type.kind === "struct") {
      const bf = fieldTypes(b.type.fields);
      const nf = fieldTypes(n.type.fields);
      // Inside another type, any length change shifts everything after it.
      if (bf.length !== nf.length) return `${b.name} went from ${bf.length} to ${nf.length} fields`;
      for (let i = 0; i < bf.length; i++) {
        const why = incompatibility(bf[i] as IdlType, nf[i] as IdlType, baseDefs, nextDefs, seen);
        if (why) return `${b.name} field ${i}: ${why}`;
      }
      return null;
    }
    if (b.type.kind === "enum" && n.type.kind === "enum") {
      const bv = b.type.variants;
      const nv = n.type.variants;
      if (nv.length < bv.length) return `${b.name} lost variants`;
      for (let i = 0; i < bv.length; i++) {
        const bvf = fieldTypes(bv[i]?.fields);
        const nvf = fieldTypes(nv[i]?.fields);
        if (bvf.length !== nvf.length) return `${b.name}::${bv[i]?.name} changed shape`;
        for (let j = 0; j < bvf.length; j++) {
          const why = incompatibility(bvf[j] as IdlType, nvf[j] as IdlType, baseDefs, nextDefs, seen);
          if (why) return `${b.name}::${bv[i]?.name}: ${why}`;
        }
      }
      return null;
    }
  }
  return `${show(base)} became ${show(next)}`;
}

/** Whether a type's Borsh encoding varies in length (so accounts were sized at its maximum). */
function variableLength(t: IdlType, defs: Map<string, IdlTypeDef>, seen = new Set<string>()): boolean {
  if (typeof t === "string") return t === "string" || t === "bytes";
  if ("vec" in t || "option" in t) return true;
  if ("array" in t) return variableLength(t.array[0], defs, seen);
  if (seen.has(t.defined.name)) return false;
  seen.add(t.defined.name);
  const d = defs.get(t.defined.name);
  if (!d) return false;
  if (d.type.kind === "enum") return true;
  return fieldTypes(d.type.fields).some((f) => variableLength(f, defs, seen));
}

const sameBytes = (a: number[] | undefined, b: number[] | undefined) =>
  JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

// --- the checks ---------------------------------------------------------------------

function checkAccounts(base: Idl, next: Idl): void {
  const baseDefs = typeDefs(base);
  const nextDefs = typeDefs(next);
  const nextAccounts = new Map((next.accounts ?? []).map((a) => [a.name, a]));

  for (const acct of base.accounts ?? []) {
    const id = `account ${acct.name}`;
    const n = nextAccounts.get(acct.name);
    if (!n) {
      report("accounts", id, `${acct.name} is gone. Existing ${acct.name} accounts can no longer be read or closed by the program.`);
      continue;
    }
    if (!sameBytes(acct.discriminator, n.discriminator)) {
      report("accounts", id, `${acct.name}'s discriminator changed, so existing accounts no longer match their type.`);
      continue;
    }
    const b = baseDefs.get(acct.name);
    const nd = nextDefs.get(acct.name);
    if (!b || !nd || b.type.kind !== "struct" || nd.type.kind !== "struct") continue;
    const bf = (b.type.fields ?? []) as IdlField[];
    const nf = (nd.type.fields ?? []) as IdlField[];

    const common = Math.min(bf.length, nf.length);
    for (let i = 0; i < common; i++) {
      const bfi = bf[i] as IdlField;
      const nfi = nf[i] as IdlField;
      const why = incompatibility(bfi.type, nfi.type, baseDefs, nextDefs);
      if (why) {
        report("accounts", `${id}.${bfi.name}`,
          `${acct.name}.${bfi.name} (field ${i}) changed layout: ${why}. Every field from here on is misread in existing accounts.`);
        break;
      }
      if (bfi.name !== nfi.name) {
        report("check", `${id}.${bfi.name}`, `${acct.name} field ${i} renamed ${bfi.name} -> ${nfi.name}. Harmless on chain; clients decoding by name need updating.`);
      }
    }

    if (nf.length > bf.length) {
      const added = nf.slice(bf.length).map((f) => f.name).join(", ");
      const variable = bf.some((f) => variableLength(f.type, baseDefs));
      report("accounts", `${id}+`,
        `${acct.name} gained fields at the end (${added}). Existing accounts were allocated for the old layout, so ` +
          (variable
            ? "they have room only while their Vec/String/Option fields are below maximum; reads or writes fail once those are full. "
            : "they are too short to hold the new fields and fail to deserialize. ") +
          "Needs a migration that reallocs existing accounts first.");
    }
    if (bf.length > nf.length) {
      const removed = bf.slice(nf.length).map((f) => f.name).join(", ");
      report("accounts", `${id}-`,
        `${acct.name} lost fields at the end (${removed}). Existing accounts still decode, but whatever was stored in ` +
          `those fields is silently abandoned. Safe only if they hold nothing live on every cluster you upgrade.`);
    }
  }

  for (const acct of next.accounts ?? []) {
    if (!(base.accounts ?? []).some((a) => a.name === acct.name)) {
      report("check", `account ${acct.name}`, `${acct.name} is a new account type. Additive, so fine for existing data.`);
    }
  }
}

/** `writable`/`signer` flags and seeds for every account of an instruction, flattening composites. */
function flattenAccounts(accounts: IdlInstructionAccount[], prefix = ""): IdlInstructionAccount[] {
  return accounts.flatMap((a) =>
    a.accounts ? flattenAccounts(a.accounts, `${prefix}${a.name}.`) : [{ ...a, name: `${prefix}${a.name}` }],
  );
}

function checkInstructions(base: Idl, next: Idl): void {
  const baseDefs = typeDefs(base);
  const nextDefs = typeDefs(next);
  const nextIxs = new Map(next.instructions.map((i) => [i.name, i]));

  for (const ix of base.instructions) {
    const id = `instruction ${ix.name}`;
    const n = nextIxs.get(ix.name);
    if (!n) {
      report("clients", id, `${ix.name} was removed. Callers of it fail.`);
      continue;
    }
    if (!sameBytes(ix.discriminator, n.discriminator)) {
      report("clients", id, `${ix.name}'s discriminator changed. Old clients' calls are no longer recognised.`);
    }

    // Arguments: Borsh-encoded in order, so any change in count or type breaks old callers.
    if (ix.args.length !== n.args.length) {
      report("clients", `${id} args`, `${ix.name} args went from (${ix.args.map((a) => a.name).join(", ")}) to (${n.args.map((a) => a.name).join(", ")}).`);
    } else {
      ix.args.forEach((a, i) => {
        const na = n.args[i] as IdlField;
        const why = incompatibility(a.type, na.type, baseDefs, nextDefs);
        if (why) report("clients", `${id} args`, `${ix.name} arg ${a.name}: ${why}.`);
        else if (a.name !== na.name) report("check", `${id} args`, `${ix.name} arg ${i} renamed ${a.name} -> ${na.name}.`);
      });
    }

    // Accounts: positional, so the old list must be unchanged.
    const ba = flattenAccounts(ix.accounts);
    const na = flattenAccounts(n.accounts);
    const names = (l: IdlInstructionAccount[]) => l.map((a) => a.name).join(", ");
    if (names(ba) !== names(na)) {
      report("clients", `${id} accounts`, `${ix.name} accounts changed.\n          was: ${names(ba)}\n          now: ${names(na)}`);
    } else {
      ba.forEach((a, i) => {
        const nb = na[i] as IdlInstructionAccount;
        if (!a.writable && nb.writable) report("clients", `${id} accounts`, `${ix.name}.${a.name} must now be writable; old clients pass it read-only.`);
        if (!a.signer && nb.signer) report("clients", `${id} accounts`, `${ix.name}.${a.name} must now sign; old clients don't sign for it.`);
      });
    }

    // PDA seeds: a changed seed derives a different address, orphaning every
    // account created under the old seeds.
    const nextByName = new Map(na.map((a) => [a.name, a]));
    for (const a of ba) {
      const nb = nextByName.get(a.name);
      if (a.pda && nb?.pda && JSON.stringify(a.pda) !== JSON.stringify(nb.pda)) {
        report("accounts", `${id} seeds ${a.name}`,
          `${ix.name}.${a.name} is derived from different seeds. Accounts created under the old seeds are at addresses the program no longer derives.`);
      }
    }
  }
  for (const ix of next.instructions) {
    if (base.instructions.some((b) => b.name === ix.name)) continue;
    report("check", `instruction ${ix.name}`, `${ix.name} is new.`);
  }
}

function checkEvents(base: Idl, next: Idl): void {
  const baseDefs = typeDefs(base);
  const nextDefs = typeDefs(next);
  const nextEvents = new Map((next.events ?? []).map((e) => [e.name, e]));
  for (const ev of base.events ?? []) {
    const id = `event ${ev.name}`;
    const n = nextEvents.get(ev.name);
    if (!n) {
      report("clients", id, `${ev.name} is no longer emitted. Indexers waiting for it see nothing.`);
      continue;
    }
    if (!sameBytes(ev.discriminator, n.discriminator)) {
      report("clients", id, `${ev.name}'s discriminator changed. Indexers won't recognise it.`);
    }
    const bf = fieldTypes((baseDefs.get(ev.name)?.type as { fields?: IdlField[] })?.fields);
    const nf = fieldTypes((nextDefs.get(ev.name)?.type as { fields?: IdlField[] })?.fields);
    for (let i = 0; i < Math.min(bf.length, nf.length); i++) {
      const why = incompatibility(bf[i] as IdlType, nf[i] as IdlType, baseDefs, nextDefs);
      if (why) {
        report("clients", id, `${ev.name} field ${i}: ${why}. Indexers decoding the old layout misread it.`);
        break;
      }
    }
    if (nf.length < bf.length) report("clients", id, `${ev.name} lost fields at the end. Indexers expecting them fail to decode.`);
    if (nf.length > bf.length) {
      // Blocking, not advisory. An event's discriminator comes from its NAME,
      // so appending a field leaves one discriminator describing two layouts,
      // and nothing in the log says which. An indexer holding both IDLs cannot
      // decide, and the events already on chain cannot be rewritten. Emit a
      // new event instead - `${ev.name}V2` - and keep this one as it was.
      report(
        "clients",
        id,
        `${ev.name} gained fields at the end. Its discriminator is unchanged, so one ` +
          `discriminator now describes two layouts and an indexer cannot tell them apart. ` +
          `Add ${ev.name}V2 instead and leave this one alone.`,
      );
    }
  }
}

function checkErrors(base: Idl, next: Idl): void {
  const byName = new Map((next.errors ?? []).map((e) => [e.name, e.code]));
  const byCode = new Map((next.errors ?? []).map((e) => [e.code, e.name]));
  for (const e of base.errors ?? []) {
    const code = byName.get(e.name);
    if (code === undefined) {
      const reused = byCode.get(e.code);
      if (reused) report("clients", `error ${e.code}`, `code ${e.code} meant ${e.name} and now means ${reused}.`);
      else report("check", `error ${e.name}`, `${e.name} (${e.code}) was removed.`);
    } else if (code !== e.code) {
      report("clients", `error ${e.name}`, `${e.name} moved from ${e.code} to ${code}. Clients matching on codes misreport it.`);
    }
  }
}

function checkConstants(base: Idl, next: Idl): void {
  const nextConst = new Map((next.constants ?? []).map((c) => [c.name, c]));
  for (const c of base.constants ?? []) {
    const n = nextConst.get(c.name);
    if (n && n.value !== c.value) {
      const seed = /SEED$/.test(c.name);
      report(seed ? "accounts" : "check", `constant ${c.name}`,
        `${c.name} changed from ${c.value} to ${n.value}.` +
          (seed ? " It is a PDA seed: accounts derived with the old value are orphaned." : ""));
    }
  }
}

// --- building IDLs -------------------------------------------------------------------

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  // `spawnSync` reports a missing `cwd` as ENOENT against the COMMAND, so a
  // directory that is not there reads as a tool that is not installed and
  // sends you looking in the wrong place entirely.
  if (!existsSync(cwd)) die(`cannot run ${cmd}: no such directory ${cwd}`);
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  if (r.error) die(`failed to run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) die(`${cmd} ${args.join(" ")} failed in ${cwd}:\n${(r.stderr || r.stdout).trim().split("\n").slice(-15).join("\n")}`);
  return r.stdout.trim();
}

export function readIdl(path: string): Idl {
  if (!existsSync(path)) die(`IDL not found: ${path}`);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Idl;
  } catch (e) {
    return die(`could not parse ${path}: ${(e as Error).message}`);
  }
}

/** `anchor idl build` in `workspace`, which compiles host-side only (no SBF build). */
function buildIdl(workspace: string, out: string, targetDir: string): Idl {
  sh("anchor", ["idl", "build", "-p", PROGRAM_NAME, "-o", out], workspace, { ...process.env, CARGO_TARGET_DIR: targetDir });
  return readIdl(out);
}

/**
 * The IDL of `ref`, built from a temporary git worktree that is always
 * removed.
 *
 * `null` when `ref` carries no program at all. That is the first publish: the
 * base branch predates the workspace, so there is no previous version to be
 * compatible with, and refusing would block the very change that introduces
 * it.
 */
export function idlAtRef(ref: string): Idl | null {
  const repoRoot = gitRoot();
  const commit = sh("git", ["rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
  const scratch = mkdtempSync(join(tmpdir(), "ember-upgrade-check-"));
  const tree = join(scratch, "base");
  sh("git", ["worktree", "add", "--detach", tree, commit], repoRoot);
  try {
    const workspace = join(tree, relative(repoRoot, WORKSPACE_DIR));
    if (!existsSync(join(workspace, "Anchor.toml"))) return null;
    // A gitignored cache so repeat runs don't recompile from scratch. It must
    // never be shared with the working tree's build: both trees are the same
    // package, and Cargo, judging freshness by file times, would reuse one
    // side's output for the other. A fresh worktree's files are always newer
    // than this cache, so switching refs still rebuilds.
    return buildIdl(workspace, join(scratch, "base.json"), join(WORKSPACE_DIR, "target", "upgrade-check-base"));
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", tree], { cwd: repoRoot });
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The IDL of the working tree, built into the normal `target/`. */
export function workingTreeIdl(): Idl {
  const scratch = mkdtempSync(join(tmpdir(), "ember-upgrade-check-"));
  try {
    return buildIdl(WORKSPACE_DIR, join(scratch, "new.json"), join(WORKSPACE_DIR, "target"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Everything upgrading `base` to `next` would break or change. */
export function compareIdls(base: Idl, next: Idl): Finding[] {
  findings = [];
  if (base.address !== next.address) {
    report("accounts", "address", `program id changed from ${base.address} to ${next.address}. That is a new program, not an upgrade.`);
  }
  checkAccounts(base, next);
  checkInstructions(base, next);
  checkEvents(base, next);
  checkErrors(base, next);
  checkConstants(base, next);
  return findings;
}

/**
 * Whether `--accept <id>` covers this finding: the id itself, or anything
 * under it. `account VaultAccount` covers `account VaultAccount+`,
 * `account VaultAccount.rate` and so on, but not `account VaultAccountX`.
 */
const isAccepted = (f: Finding, accept: string[]) =>
  accept.some((a) => f.id === a || (f.id.startsWith(a) && /[^A-Za-z0-9_]/.test(f.id.charAt(a.length))));

/**
 * Prints findings grouped by severity. Returns how many would break an
 * upgrade and are not acknowledged by `accept`.
 */
export function printFindings(list: Finding[], accept: string[]): number {
  const sections: [Severity, string, (s: string) => string][] = [
    ["accounts", "Breaks existing accounts", red],
    ["clients", "Breaks clients and indexers", red],
    ["check", "Check", yellow],
  ];
  let failing = 0;
  for (const [severity, title, colour] of sections) {
    const group = list.filter((f) => f.severity === severity);
    if (!group.length) continue;
    info("");
    info(colour(bold(`  ${title} (${group.length})`)));
    for (const f of group) {
      const ack = severity !== "check" && isAccepted(f, accept);
      if (severity !== "check" && !ack) failing++;
      info(`  ${ack ? dim("accepted") : "-"} ${f.message}`);
      info(dim(`      id: ${f.id}`));
    }
  }
  return failing;
}

// --- git -----------------------------------------------------------------------------------

/**
 * Paths whose contents determine the program binary and IDL. Changes
 * elsewhere (docs, scripts) do not affect what gets deployed.
 */
const PROGRAM_SOURCES = ["programs", "Cargo.toml", "Cargo.lock", "Anchor.toml", "rust-toolchain.toml"];

const gitRoot = (): string => sh("git", ["rev-parse", "--show-toplevel"], WORKSPACE_DIR);

/** The commit checked out in the working tree. */
export const headCommit = (): string => sh("git", ["rev-parse", "HEAD"], WORKSPACE_DIR);

/**
 * Program source files with uncommitted changes, including untracked ones.
 * Empty means the build is exactly what `headCommit()` contains.
 */
export function dirtyProgramSources(): string[] {
  const out = sh("git", ["status", "--porcelain", "--", ...PROGRAM_SOURCES], WORKSPACE_DIR);
  // `sh` trims, which eats the leading status space of the FIRST porcelain
  // line but not the rest, so a fixed `slice(3)` cuts a real character off
  // that one path. Strip the status token per line instead.
  return out ? out.split("\n").map((l) => l.trim().replace(/^\S{1,2}\s+/, "")) : [];
}

/** The full hash `ref` resolves to. */
export const resolveCommit = (ref: string): string =>
  sh("git", ["rev-parse", "--verify", `${ref}^{commit}`], WORKSPACE_DIR);

/** The commit recorded as deployed to `cluster`. */
export function deployedCommit(cluster: Cluster): string {
  const program = readManifest(cluster).program;
  if (!program) die(`${manifestPath(cluster)} records no program deployment`);
  const record = program as NonNullable<typeof program>;
  if (!record.gitCommit) {
    die(
      `${manifestPath(cluster)} doesn't record which commit is deployed.\n` +
        `       It was deployed before yarn deploy recorded commits. Pass the commit\n` +
        `       with --base; the next deploy or upgrade records it.`,
    );
  }
  if (record.gitDirty) {
    warn(
      `the ${cluster} build had uncommitted changes, so commit ${record.gitCommit?.slice(0, 7)} is only\n` +
        `         approximately what is deployed.`,
    );
  }
  return record.gitCommit as string;
}
