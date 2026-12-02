# Running a local Solana validator

How to run a local Solana chain and deploy `ember_vaults` to it. This is only
needed for deploying and testing against a real runtime. `cargo test` doesn't
use a validator.

## Prerequisites

The Solana CLI, which includes `solana-test-validator`:

```sh
solana --version
solana-test-validator --version
```

You also need a default keypair at `~/.config/solana/id.json`. This is the
`[provider] wallet` in [`Anchor.toml`](../Anchor.toml). If you don't have one,
create it:

```sh
solana-keygen new
```

## Start the validator

In its own terminal, leave this running:

```sh
solana-test-validator
```

It serves JSON-RPC on `http://127.0.0.1:8899`, which is the localnet URL
[`scripts/deploy.ts`](../scripts/deploy.ts) uses. Ledger data goes into
`./test-ledger/` in the directory you started it from. That directory is
gitignored.

To wipe the ledger and start from an empty chain:

```sh
solana-test-validator --reset
```

### With Metaplex Token Metadata

`yarn create-collateral-mint` gives tokens a name and symbol through the
Metaplex Token Metadata program, which a local validator doesn't include.
To get it, clone it from mainnet when you start the validator:

```sh
solana-test-validator --reset \
  --clone-upgradeable-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s \
  --url mainnet-beta
```

Programs can only be cloned into a new ledger, hence `--reset`. Redeploy and
re-initialize afterwards. Without it, pass `--no-metadata` to
`create-collateral-mint`.

## Deploy to it

From a second terminal, in `solana/`:

```sh
yarn deploy --cluster localnet
```

If the validator isn't running, the script fails right away and tells you to
start `solana-test-validator`.

Then create the protocol config, which every other instruction needs:

```sh
yarn initialize-protocol --cluster localnet
```

To get a vault running, create a test collateral token and then the vault.
Copy the example configs and fill them in first; the
[token and vault guide](deploying-a-token-and-vault.md) explains each field:

```sh
yarn create-collateral-mint --cluster localnet
yarn create-vault --cluster localnet
```

### Funding

The validator funds your default keypair (`~/.config/solana/id.json`) with a
large SOL balance when it creates a new ledger, so you normally don't need an
airdrop. If the deploy script warns that your balance is low, for example when
you deploy with a different `--wallet`:

```sh
solana airdrop 10 <PUBKEY> --url localhost
```

Leave out `<PUBKEY>` to fund the default keypair.

## Useful commands

| Command | What it does |
|---|---|
| `solana logs --url localhost` | Stream transaction logs, including `msg!` output from the program |
| `solana balance --url localhost` | Check the default keypair's balance |
| `solana program show <PROGRAM_ID> --url localhost` | Inspect the deployed program and its upgrade authority |
| `solana config set --url localhost` | Point plain `solana` commands at localnet by default. `deploy.ts` ignores this setting either way |
| `solana-test-validator --clone <ADDRESS> --url mainnet-beta` | Copy a mainnet account, such as a token mint, into the local chain at startup |

## Using it with `anchor test`

`anchor test` starts its own validator. If yours is already running, the two
will fight over port 8899. Either stop yours first, or run Anchor against the
one you started:

```sh
anchor test --skip-local-validator
```

## Troubleshooting

**`Address already in use` / port 8899 taken.** Another validator is already
running, often one left over from `anchor test`. Find and stop it:

```sh
lsof -i :8899
pkill solana-test-validator
```

**The program is gone after a restart.** You started with `--reset`, or from a
different directory, which means a different `test-ledger/`. Redeploy with
`yarn deploy --cluster localnet`.

**Instructions fail after deploying.** The program needs `initialize_protocol`
to run once on each new ledger before any other instruction works:

```sh
yarn initialize-protocol --cluster localnet
```

See *After deploying* in the [main README](../README.md#after-deploying).
