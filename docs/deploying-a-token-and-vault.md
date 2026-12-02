# Deploying a token and a vault

How to go from nothing to a working vault: deploy the program, initialize
the protocol, create a collateral token, and create a vault that accepts it.
Every step is a `yarn` script run from `solana/`.

You end up with:

- the `ember_vaults` program deployed, with its protocol config initialized
- a collateral token, an SPL token with a name, symbol and supply
- a vault that takes that token as deposits and issues its own share token

Steps 1 and 2 happen once per cluster. Steps 3 and 4 repeat for every token
and vault.

## Quick version (localnet)

For a throwaway local setup, once the [prerequisites](#prerequisites) are
done. Each step is explained below.

```sh
# Terminal 1: a local chain with Metaplex, for token names and symbols
solana-test-validator --reset \
  --clone-upgradeable-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s \
  --url mainnet-beta

# Terminal 2, in solana/
yarn deploy --cluster localnet
yarn initialize-protocol --cluster localnet

cp .env.example .env    # fill it in, see steps 3 and 4
yarn create-collateral-mint --cluster localnet

yarn create-vault --cluster localnet

# What you just created
yarn deployment --cluster localnet
```

## Prerequisites

| Tool | Check |
|---|---|
| Solana CLI | `solana --version` |
| Anchor CLI 1.2.1 | `anchor --version` |
| Node and Yarn | `yarn --version` |

Install the Anchor CLI the way CI does — anything from 1.0.2 to 1.1.2 pins
platform-tools v1.52, which lacks the target `cargo-build-sbf` now builds for
by default, so `yarn build` fails outright:

```sh
cargo install --git https://github.com/solana-foundation/anchor --tag v1.2.1 anchor-cli --locked
```

Then, from `solana/`:

```sh
yarn install
yarn build
```

You also need:

- **A wallet that pays for everything**, by default `~/.config/solana/id.json`
  (the `[provider] wallet` in `Anchor.toml`). Create one with
  `solana-keygen new` if you don't have one. Every script takes
  `--wallet <path>` to use a different one.
- **For a first deploy to a cluster only: the program keypair** at
  `target/deploy/ember_vaults-keypair.json`. Its address must be the program
  id in `declare_id!`. `target/` is gitignored, so get it from the team's key
  store. Upgrades don't need it; they need the upgrade authority's key. See
  [The program keypair](../README.md#the-program-keypair).
- **SOL on the target cluster.**
  - Localnet: the validator funds your default wallet automatically.
  - Devnet: `solana airdrop 2 --url devnet`, or <https://faucet.solana.com> if
    the airdrop is rate-limited. A first deploy needs about twice the
    program's rent, around 9 SOL at the current size;
    `yarn deploy --cluster devnet --dry-run` shows the exact figure. Tokens
    and vaults cost a few hundredths of a SOL each.

## Config: `.env`

`create-collateral-mint` and `create-vault` take no config file. Everything
comes from the environment, loaded from `solana/.env`:

```sh
cp .env.example .env     # then fill it in
```

`--env-file <path>` points at a different file. **Variables already set in the
real environment win over the file**, so CI overrides any single value without
editing it:

```sh
# one value overridden for this run
EMBER_VAULT_MAX_TVL=5000000 yarn create-vault --cluster devnet

# or the whole config from the environment, no file at all
EMBER_VAULT_NAME="USDC Vault" \
EMBER_VAULT_COLLATERAL_MINT=EPjFW... \
EMBER_VAULT_ADMIN=... EMBER_VAULT_OPERATOR=... EMBER_VAULT_RATE_MANAGER=... \
EMBER_VAULT_FEE_PERCENTAGE=1.5 EMBER_VAULT_MAX_RATE_CHANGE_PER_UPDATE=1 \
EMBER_VAULT_RATE_UPDATE_INTERVAL=1h EMBER_VAULT_MAX_TVL=1000000 \
EMBER_VAULT_MIN_WITHDRAWAL_SHARES=10 \
yarn create-vault --cluster devnet
```

### Signers

Keypairs come from the environment too, holding the key itself rather than a
path to a file. Either format works — the JSON byte array `solana-keygen`
writes, or the base58 string wallet UIs export:

```sh
EMBER_WALLET=$(cat ~/keys/upgrade.json)   # [12,34,...]
EMBER_ADMIN=4xKq...                       # base58
```

| Variable | Used for |
|---|---|
| `EMBER_WALLET` | Payer everywhere; the upgrade authority for `deploy` and `initialize-protocol` |
| `EMBER_ADMIN` | `initialize-protocol --admin`, `create-vault --protocol-admin`. Omit to reuse `EMBER_WALLET` |
| `EMBER_MINT_KEYPAIR` | Optional vanity mint |
| `EMBER_SHARE_MINT_KEYPAIR` | Optional vanity share mint |

An explicit `--wallet` / `--admin` flag **wins over the environment** — the
opposite of the config values above, because a flag is a deliberate choice for
one invocation. So a local developer keeps using files while CI injects keys.

On mainnet these are Fordefi-held — inject them from the secret
store at run time rather than writing them into a `.env` on a laptop.

`deploy` shells out to `anchor`, which insists on a path, so an environment
key is written to a private temp file for that one subprocess and removed
afterwards.

### Names

Names are the config key in SCREAMING_SNAKE behind a prefix: `EMBER_VAULT_`
for the vault, `EMBER_TOKEN_` for the mint. So `collateralMint` is
`EMBER_VAULT_COLLATERAL_MINT`, and `EMBER_VAULT_SUB_ACCOUNTS` takes a
comma-separated list. `.env.example` lists every one with a comment.

`.env` is gitignored; `.env.example` is not, so keep real addresses out of it.
A missing value names the variable that would supply it.

## Choose a cluster

Every script requires `--cluster`: `localnet`, `devnet`, `testnet` or
`mainnet`. None of them falls back to the Solana CLI's default, which is often
mainnet.

- **Localnet** is a validator on your machine. Start it as in the quick version
  above, in its own terminal, and leave it running. The `--clone-upgradeable-program`
  line loads Metaplex Token Metadata, which gives tokens their name and
  symbol. It only takes effect on a new ledger, hence `--reset`. More in
  [Running a local Solana validator](running-a-local-validator.md).
- **Devnet** already has everything. Use it for anything you want to share or
  keep.

Every script also takes `--dry-run`. It runs all the checks and simulates the
transaction without sending anything. Use it first on any cluster you care
about.

## 1. Deploy the program

```sh
yarn deploy --cluster devnet
```

This builds the program, checks the program id is consistent everywhere,
checks the upgrade authority, and deploys. If the program is already deployed
and unchanged, you can skip this step.

> **Upgrading to a larger binary fails** with `ProgramData account not large
> enough`. The script doesn't handle this yet. Extend the program first, then
> rerun the deploy:
>
> ```sh
> solana program extend <PROGRAM_ID> 100000 --url devnet
> ```

## 2. Initialize the protocol

Once per cluster, straight after the first deploy:

```sh
yarn initialize-protocol --cluster devnet
```

This creates the protocol config that every other instruction reads.

**Only the program's upgrade authority can run this**, so sign with
`--wallet` set to that key. The protocol admin defaults to the same wallet;
pass `--admin <keypair>` to make it a different key, which is the recommended
split. The admin also becomes the initial fee recipient. Only the protocol
admin can create vaults. The role can be handed over later with
`transfer_protocol_admin` and `accept_protocol_admin`.

If it has already been run, the script prints the existing config and exits
cleanly when your wallet is the admin. It fails if the admin is someone else.

## 3. Create the collateral token

**Skip this step if the vault should accept an existing token.** On mainnet
that's the normal case, for example USDC. On devnet, the USDC mint
`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` works (6 decimals, classic SPL
Token), and test USDC is available from <https://faucet.circle.com>. Note the
mint address and go to step 4.

Otherwise, copy the example config and fill it in:

```sh
cp .env.example .env
```

```json
{
  "name": "Ember Test USD",
  "symbol": "etUSD",
  "decimals": 6,
  "uri": "",
  "initialSupply": "1000000",
  "initialSupplyRecipient": "<RECIPIENT_PUBKEY>",
  "mintAuthority": "<MINT_AUTHORITY_PUBKEY>",
  "freezeAuthority": null,
  "updateAuthority": "<UPDATE_AUTHORITY_PUBKEY>",
  "isMutable": true
}
```

Only `name`, `symbol` and `decimals` are required. Leave out any other key to
use its default; most default to your wallet. For a test token, the simplest
version is to delete the four authority and recipient lines, so your wallet
gets the supply and keeps every authority.

| Key | What it does |
|---|---|
| `name`, `symbol` | Shown by wallets and explorers. Up to 32 and 10 bytes |
| `decimals` | Usually 6 (like USDC) or 9 (like SOL) |
| `uri` | Optional link to a JSON file with the logo and description |
| `initialSupply` | Whole tokens to mint now, e.g. `"1000000"` |
| `initialSupplyRecipient` | Who receives them. Default: your wallet |
| `mintAuthority` | Who can mint more later. Default: your wallet. `null` fixes the supply after the initial mint |
| `freezeAuthority` | **Keep `null`.** A freeze authority could freeze the vault's custody account and lock every deposit |
| `updateAuthority` | Who can edit the name, symbol and URI. Default: your wallet |
| `isMutable` | `false` locks the name, symbol and URI permanently |

Dry-run, then create:

```sh
yarn create-collateral-mint --cluster devnet --dry-run
yarn create-collateral-mint --cluster devnet
```

The script ends by printing the line for the vault config. Copy it:

```
  To create a vault with it, set this in the vault config:

    "collateralMint": "4id6uue9gYh3Z5kX4ucKjhW6W1yXWAsJCr7ttftt6DCE"
```

To check the token:

```sh
spl-token display <MINT> --url devnet
```

## 4. Create the vault

### Pick the vault's roles

A vault has two roles, and they must be different keys:

- **Admin**: changes vault settings and sets the rate manager.
- **Operator**: processes withdrawals and moves funds to and from
  sub-accounts.

For a test vault, your wallet can be the admin, with a generated key as the
operator:

```sh
solana-keygen pubkey                                  # your wallet, for "admin"
mkdir -p ~/keys
solana-keygen new --outfile ~/keys/vault-operator.json
solana-keygen pubkey ~/keys/vault-operator.json       # for "operator"
```

On a real cluster, use the keys the team holds for each role.

### Fill in the config

```sh
# the same .env, EMBER_VAULT_* section
```

```json
{
  "name": "Example USDC Vault",
  "collateralMint": "<the mint from step 3>",
  "admin": "<VAULT_ADMIN_PUBKEY>",
  "operator": "<OPERATOR_PUBKEY>",
  "subAccounts": [],
  "feePercentage": "1.5",
  "maxRateChangePerUpdate": "1",
  "rateUpdateInterval": "1h",
  "maxTvl": "1000000",
  "minWithdrawalShares": "10"
}
```

Every key except `subAccounts` is required:

| Key | What it does |
|---|---|
| `name` | Up to 64 bytes |
| `collateralMint` | The token the vault accepts. SPL Token or Token-2022, but not a Token-2022 mint with a transfer fee or a transfer hook |
| `rateManager` | Optional. The only key that can move the vault's rate. Set it here and the vault is usable immediately; omit it and the admin must call `update_vault_rate_manager` before the rate can ever change. Must differ from the admin, the operator and every sub-account |
| `admin`, `operator` | The two roles above |
| `subAccounts` | Addresses the operator may move funds to. At most 14 here; add more later |
| `feePercentage` | Annual platform fee, in %. At most 10% by default |
| `maxRateChangePerUpdate` | Most the share rate can move in one update, in %. Above 0, below 100 |
| `rateUpdateInterval` | Minimum time between rate updates: `"1h"`, `"30m"`, `"1d"`, or milliseconds. Between 1 hour and 1 day by default |
| `maxTvl` | Deposit cap, in whole collateral tokens |
| `minWithdrawalShares` | Smallest withdrawal, in whole share tokens. See below |

**Don't set `minWithdrawalShares` too low.** The withdrawal queue has no size
limit, but it is first in, first out. A tiny minimum lets someone queue many
dust requests ahead of everyone else and delay their withdrawals until the
operator settles the dust.

### Create it

The signer must be the protocol admin from step 2. If that isn't your wallet,
add `--protocol-admin <keypair>`.

```sh
yarn create-vault --cluster devnet --dry-run
yarn create-vault --cluster devnet
```

The script creates the vault's share token in the same transaction. It uses
the collateral's decimals, and the vault is its only mint authority. It ends
with both addresses:

```
  Created vault "Example USDC Vault" on devnet
  vault       B7nnrnKeLmj55o5Z2HZfK3SzbGV1wAfArymDiXBiaX1G
  share mint  DV4NsaHv8zhq1ZvothqEwmpTY8bzLPnLUG36yp8iTwd2
```

**Record both.** Clients need them to deposit and withdraw. To check them:

```sh
solana account <VAULT> --url devnet       # owned by the program id
spl-token display <SHARE_MINT> --url devnet  # mint authority is the vault
```

## After the vault exists

**Check the rate manager is set.** A vault starts at a 100% rate, and only the
rate manager can move it. Setting `rateManager` in the config wires it up at
creation; if you left it out, the vault admin has to call
`update_vault_rate_manager` before the rate can ever change.

**Check what you created.** Every step above records itself in
`deployments/<cluster>.json`:

```sh
yarn deployment --cluster devnet            # show it
yarn deployment --cluster devnet --verify   # read it back off the chain
```

That file is also where the chain-events listener gets its `START_SLOT` — the
slot the program was first deployed at, which is never rewritten by an
upgrade.

**Consider setting a guardian.** Optional, and unset by default. The guardian
is a break-glass role that can pause but can never move funds or change
configuration:

| Instruction | What it does |
|---|---|
| `guardian_pause_non_admin_operations` | Pauses the whole protocol |
| `guardian_set_vault_paused_status` | Pauses one of `deposits`, `withdrawals`, `privileged_operations` |
| `guardian_set_blacklisted_account` | Blacklists an account |

The protocol admin sets it with `set_guardian`, and unsets it by passing the
default pubkey. Per-operation pause is guardian-only on purpose — the vault
admin keeps the whole-vault `set_vault_paused_status`, and the two are
independent, so clearing one does not clear the other.

Worth knowing operationally: blacklisting is the escape hatch if a withdrawal
queue wedges. A queued request whose receiver token account gets frozen can
never settle, and because settlement is strict FIFO it blocks everyone behind
it. Blacklisting that receiver makes the next `process_withdrawal_requests`
skip it, return the shares and move on.

There are no scripts yet for that, for deposits, or for processing
withdrawals. They need a client that builds the instructions; the IDL is in
`target/idl/ember_vaults.json` after `yarn build`. The read-only
[quote instructions](../README.md#quotes) give previews of deposits and
redemptions.

## Mainnet

The steps are the same, with these differences:

- **Use `--dry-run` first, every time.** It's safe against mainnet: it reads
  and simulates but never sends.
- **Every script asks you to type a confirmation phrase.** `--yes` doesn't skip
  it on mainnet.
- **Sign with the real keys.** In step 2, `--wallet` is the upgrade authority
  and `--admin` the protocol admin. In step 4, `--protocol-admin` is the
  protocol admin if it isn't the payer.
- **Collateral is usually an existing token**, so step 3 is normally skipped.
  If you do create a token, keep `freezeAuthority` null and decide on
  `mintAuthority` and `isMutable` deliberately. Both can only be given up,
  never restored.
- **The public RPC is rate-limited.** `initialize-protocol`,
  `create-collateral-mint` and `create-vault` take `--url <rpc-url>` for a
  private endpoint; `deploy` doesn't yet.
- **Commit the manifest.** `deployments/mainnet.json` is the record of what
  exists; review it in the PR the way the EVM
  `deployments/<network>-deployment.json` files are reviewed. Finish with
  `yarn deployment --cluster mainnet --verify` and confirm it is clean.

## Troubleshooting

| Error | Fix |
|---|---|
| `no local validator responding` | Start `solana-test-validator` in another terminal |
| `program ... is not deployed` | Run step 1 against that cluster |
| `the protocol is not initialized` | Run step 2 |
| `create_vault must be signed by the protocol admin` | Pass `--protocol-admin <keypair>` with the step 2 admin key |
| `the Metaplex Token Metadata program is not on this cluster` | On localnet, restart the validator with Metaplex cloned (see [Choose a cluster](#choose-a-cluster)), or pass `--no-metadata` |
| `UnsupportedMintExtension` (8108) | The collateral mint has a transfer fee or a transfer hook, which the vault can't support. Use a different token |
| `admin and operator must be different` | Use two different keys, see [Pick the vault's roles](#pick-the-vaults-roles) |
| `rateUpdateInterval ... is outside the protocol bounds` | Use a value between 1 hour and 1 day, or whatever the protocol config allows |
| `the transaction is too large` | Fewer sub-accounts; add the rest later with `set_sub_account` |
| `ProgramData account not large enough` | See the note in step 1 |
| `the wallet has no SOL` / insufficient funds | `solana airdrop 2 --url devnet`, or <https://faucet.solana.com> |
