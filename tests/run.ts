/*
  Copyright (c) 2026 Ember Protocol Inc.
  Proprietary Smart Contract License – All Rights Reserved.

  This source code is provided for transparency and verification only.
  Use, modification, reproduction, or redeployment of this code
  requires prior written permission from the Ember Protocol Inc.
*/

/**
 * Runs the localnet suite end to end: validator up, program built and
 * deployed, tests run, everything torn down.
 *
 *   yarn test:localnet
 *   yarn test:localnet --use-running   # reuse a validator already listening
 *   yarn test:localnet --keep          # leave it up afterwards, to poke at
 *
 * # The program id
 *
 * Anchor refuses to run a program deployed at an address other than its
 * `declare_id!`, so the suite needs the keypair for whatever that constant
 * says. When `target/deploy/ember_vaults-keypair.json` does not match - which
 * is the normal state of a repo whose real deployments live elsewhere - this
 * generates one and points `declare_id!` and `Anchor.toml [programs.localnet]`
 * at it FOR THE DURATION OF THE RUN, restoring both before it exits, including
 * on failure and on ctrl-c. Nothing is left modified.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection } from "@solana/web3.js";
import { ANCHOR_TOML, WORKSPACE_DIR, bold, cyan, die, dim, green, info, red, runMain, step, yellow } from "../scripts/common";

const LIB_RS = join(WORKSPACE_DIR, "programs/ember-vaults/src/lib.rs");
const PROGRAM_KEYPAIR = join(WORKSPACE_DIR, "target/deploy/ember_vaults-keypair.json");
const RPC = "http://127.0.0.1:8899";
const ROLES = ["wallet", "operator", "guardian", "rate-manager", "holder", "outsider"] as const;

const sh = (cmd: string, args: string[], cwd = WORKSPACE_DIR) =>
  spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const pubkeyOf = (path: string): string => {
  const r = sh("solana-keygen", ["pubkey", path]);
  if (r.status !== 0) die(`solana-keygen pubkey failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

const declaredId = (): string => {
  const m = readFileSync(LIB_RS, "utf8").match(/declare_id!\("([^"]+)"\)/);
  if (m === null) die(`no declare_id! in ${LIB_RS}`);
  return m[1]!;
};

async function waitForValidator(timeoutMs = 60_000): Promise<void> {
  const connection = new Connection(RPC, "confirmed");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await connection.getVersion();
      return;
    } catch {
      if (Date.now() > deadline) die("the validator did not come up within 60s");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function main(): Promise<void> {
  const useRunning = process.argv.includes("--use-running");
  const keep = process.argv.includes("--keep");

  for (const tool of ["solana", "solana-keygen", "anchor"]) {
    if (sh("which", [tool]).status !== 0) die(`${tool} is not on PATH`);
  }
  if (!useRunning && sh("which", ["solana-test-validator"]).status !== 0) {
    die("solana-test-validator is not on PATH; pass --use-running to reuse your own");
  }

  const restore: (() => void)[] = [];
  const cleanUp = () => { while (restore.length > 0) restore.pop()!(); };
  process.on("SIGINT", () => { cleanUp(); process.exit(130); });

  // Reusing a validator means reusing its KEYS, not just its ledger. The
  // program on a kept validator was deployed under that run's wallet, which
  // is its upgrade authority, and the global ProtocolConfig names that wallet
  // as protocol admin. Generating fresh roles here would redeploy under a key
  // the program has never heard of - "Program's authority ... does not match
  // authority provided" - and leave every admin instruction signed by the
  // wrong account. So `--keep` records where its keys are and `--use-running`
  // picks them up.
  const reusable = join(tmpdir(), "ember-localnet-last");
  const previous = useRunning && existsSync(reusable)
    ? readFileSync(reusable, "utf8").trim()
    : null;
  const reusingKeys = previous !== null && existsSync(join(previous, "wallet.json"));
  const scratch = reusingKeys ? previous! : mkdtempSync(join(tmpdir(), "ember-localnet-"));
  restore.push(() => {
    if (!keep && !reusingKeys) rmSync(scratch, { recursive: true, force: true });
  });
  if (keep) writeFileSync(reusable, scratch);

  try {
    // --- program id ---
    step("Program id");
    if (!existsSync(PROGRAM_KEYPAIR)) {
      sh("mkdir", ["-p", join(WORKSPACE_DIR, "target/deploy")]);
      if (sh("solana-keygen", ["new", "--no-bip39-passphrase", "-s", "-o", PROGRAM_KEYPAIR]).status !== 0) {
        die("could not generate a program keypair");
      }
    }
    const programId = pubkeyOf(PROGRAM_KEYPAIR);
    if (programId !== declaredId()) {
      info(`  ${yellow("declare_id! does not match the program keypair; repointing it for this run only")}`);
      for (const [path, from] of [[LIB_RS, declaredId()], [ANCHOR_TOML, declaredId()]] as const) {
        const original = readFileSync(path, "utf8");
        restore.push(() => writeFileSync(path, original));
        writeFileSync(path, original.split(from).join(programId));
      }
    }
    info(`  ${programId}`);

    // --- validator ---
    let validator: ReturnType<typeof spawn> | null = null;
    if (useRunning) {
      step("Using the validator already on 8899");
    } else {
      step("Starting solana-test-validator");
      validator = spawn("solana-test-validator", ["--ledger", join(scratch, "ledger"), "--reset", "--quiet"], {
        cwd: scratch, stdio: "ignore", detached: true,
      });
      validator.unref();
      restore.push(() => { if (!keep && validator?.pid !== undefined) { try { process.kill(-validator.pid, "SIGTERM"); } catch { /* already gone */ } } });
    }
    await waitForValidator();
    info(`  ${green("up")} ${RPC}`);

    // --- keys ---
    step(reusingKeys ? "Reusing roles" : "Funding roles");
    for (const role of ROLES) {
      const path = join(scratch, `${role}.json`);
      // Never regenerate over a reused key: the wallet IS the deployed
      // program's upgrade authority and the protocol admin.
      if (!existsSync(path)) {
        sh("solana-keygen", ["new", "--no-bip39-passphrase", "-s", "-o", path]);
      }
      // Topped up either way; a reused wallet has been paying for deploys.
      const r = sh("solana", ["airdrop", "50", pubkeyOf(path), "--url", RPC]);
      if (r.status !== 0) die(`airdrop to ${role} failed: ${r.stderr.trim()}`);
    }
    info(`  ${ROLES.length} keypairs in ${scratch}${reusingKeys ? dim(" (reused)") : ""}`);

    // --- build and deploy ---
    step("anchor build --ignore-keys");
    const build = sh("anchor", ["build", "--ignore-keys"]);
    if (build.status !== 0) die(`build failed:\n${build.stdout}\n${build.stderr}`);

    step("Deploying");
    const deploy = sh("solana", [
      "program", "deploy", join(WORKSPACE_DIR, "target/deploy/ember_vaults.so"),
      "--program-id", PROGRAM_KEYPAIR, "--keypair", join(scratch, "wallet.json"), "--url", RPC,
    ]);
    if (deploy.status !== 0) die(`deploy failed:\n${deploy.stdout}\n${deploy.stderr}`);
    info(`  ${green("deployed")}`);

    // --- tests ---
    step("Running tests");
    info("");
    const code = await new Promise<number>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--import", "tsx", "--test", "--test-reporter", "spec",
          // One validator and ONE global ProtocolConfig serve every file, so a
          // pause set in one would surface as a failure in another. Files run
          // one at a time; each still gets its own vault from the fixture.
          "--test-concurrency=1",
          join(WORKSPACE_DIR, "tests/*.test.ts"),
        ],
        {
          cwd: WORKSPACE_DIR,
          stdio: "inherit",
          env: {
            ...process.env,
            EMBER_TEST_RPC: RPC,
            EMBER_TEST_PROGRAM_ID: programId,
            EMBER_TEST_KEYS: scratch,
          },
        },
      );
      child.on("exit", (c) => resolve(c ?? 1));
    });

    info("");
    if (code === 0) info(`${green(bold("PASS"))} the localnet suite is green`);
    else info(`${red(bold("FAIL"))} the localnet suite reported failures`);
    if (keep) {
      info(`${cyan("--keep")}: validator still up, keys in ${scratch}`);
      info(`${dim("         --use-running will reuse those keys")}`);
    }
    cleanUp();
    process.exit(code);
  } catch (e) {
    cleanUp();
    throw e;
  }
}

runMain(main);
