/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Check that the program in the working tree can safely upgrade a deployed
 * version, by comparing the two IDLs. See `upgrade-compat.ts` for the rules.
 *
 *   yarn check-upgrade --cluster mainnet       # against the commit deployed there
 *   yarn check-upgrade --base <git-ref>        # against any commit
 *   yarn check-upgrade --base-idl old.json     # against an IDL you already have
 *
 * `yarn deploy` runs the same check before every upgrade.
 *
 * Exit code 1 if anything would break existing accounts or clients and has
 * not been acknowledged with --accept.
 */

import { type Cluster, bold, die, dim, green, info, ok, parseCluster, runMain, step } from "./common";
import {
  type Idl,
  compareIdls,
  deployedCommit,
  idlAtRef,
  printFindings,
  readIdl,
  workingTreeIdl,
} from "./upgrade-compat";

// --- CLI -----------------------------------------------------------------------------------

const USAGE = `Check that the working tree's program can safely upgrade an older version.

Usage
  yarn check-upgrade --cluster <name> [options]
  yarn check-upgrade --base <git-ref> [options]
  yarn check-upgrade --base-idl <file> [options]

Base (exactly one)
  -c, --cluster <name>     The commit deployed to this cluster, as recorded in
                           deployments/<cluster>.json by yarn deploy.
  -b, --base <git-ref>     Build the IDL of this commit, branch or tag.
      --base-idl <file>    Use this IDL, e.g. from \`anchor idl fetch\`.

Options
      --new-idl <file>     Compare against this IDL instead of building the
                           working tree's.
      --accept <id>        Acknowledge a finding so it no longer fails the
                           check. Repeatable. Ids are printed with each finding.
  -h, --help               Show this help.

Exit codes
  0 compatible, or only acknowledged findings
  1 something would break existing accounts or clients`;

interface Options {
  cluster?: Cluster;
  base?: string;
  baseIdl?: string;
  newIdl?: string;
  accept: string[];
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { accept: [] };
  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) die(`${flag} requires a value`);
    return v as string;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "-c": case "--cluster": opts.cluster = parseCluster(next(i, arg)); i++; break;
      case "-b": case "--base": opts.base = next(i, arg); i++; break;
      case "--base-idl": opts.baseIdl = next(i, arg); i++; break;
      case "--new-idl": opts.newIdl = next(i, arg); i++; break;
      case "--accept": opts.accept.push(next(i, arg)); i++; break;
      case "-h": case "--help": info(USAGE); process.exit(0); break;
      default: info(USAGE); info(""); die(`unknown argument: ${arg}`);
    }
  }
  if ([opts.cluster, opts.base, opts.baseIdl].filter((x) => x !== undefined).length !== 1) {
    info(USAGE);
    info("");
    die("pass exactly one of --cluster, --base or --base-idl");
  }
  return opts;
}

// --- main ----------------------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  const baseRef = opts.cluster ? deployedCommit(opts.cluster) : opts.base;
  step(`Base IDL: ${baseRef ? `git ${baseRef}${opts.cluster ? ` (deployed to ${opts.cluster})` : ""}` : opts.baseIdl}`);
  const base: Idl | null = baseRef ? idlAtRef(baseRef) : readIdl(opts.baseIdl as string);
  // The first publish: the base branch has no program, so there is nothing
  // this change could be incompatible with. Failing here would block the very
  // commit that introduces the program.
  if (base === null) {
    ok(`${baseRef} carries no program - nothing to be compatible with`);
    return;
  }
  ok(`${base.instructions.length} instructions, ${(base.accounts ?? []).length} account types`);

  step(`New IDL: ${opts.newIdl ?? "working tree"}`);
  const next = opts.newIdl ? readIdl(opts.newIdl) : workingTreeIdl();
  ok(`${next.instructions.length} instructions, ${(next.accounts ?? []).length} account types`);

  const findings = compareIdls(base, next);
  const failing = printFindings(findings, opts.accept);
  info("");
  if (failing) {
    die(`${failing} finding(s) would break an upgrade. Fix them, or acknowledge deliberate ones with --accept <id>.`);
  }
  info(`${green(bold("  Upgrade compatible"))}${findings.length ? dim("  (see checks above)") : ""}`);
}

runMain(main);
