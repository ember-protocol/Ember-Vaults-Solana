# Upgrade rules

What may and may not change in an upgrade of a deployed program, and why.
`yarn check-upgrade` enforces most of this; CI runs it on every pull request
that touches `solana/`, against the tip of the base branch. The rest is here
because no tool can check it.

The short version: **upgrade the program, never the meaning of what it has
already written or emitted.**

## Why a new program id is not the answer

A deployment's accounts are PDAs derived from the program id. Redeploying
under a new id to escape a compatibility problem abandons every one of them —
the `ProtocolConfig`, every `Vault`, every queue, escrow and allow-list entry —
and every integration that has the old id. The program id is meant to be
stable for the life of the deployment; the upgrade authority is the mechanism
for change.

Upgrading needs only that authority. The program keypair creates the program
once and is never needed again.

## Accounts

An account is bytes that older code wrote and newer code must read.

- **Never rename an account struct.** Anchor derives the 8-byte discriminator
  from the struct's name, so a rename orphans every account already written:
  the new code looks for a discriminator that nothing on chain carries.
- **Never reorder, retype or remove a field.** Borsh reads positionally. The
  first changed field makes every byte after it mean something else.
- **Add fields only by carving from a reserve**, shrinking the reserve by the
  same width. [`Vault`](../programs/ember-vaults/src/state.rs) ends with
  `_reserved: [u8; VAULT_RESERVED_LEN]` for this. A field taken from the front
  of that array sits where every save so far has written zeros, so its zero
  value is what old accounts read — which means **a new field's zero value
  must be a safe default**.
- **Appending after the struct is not the same thing** and is why the reserve
  exists. A vault is allocated at its maximum size and every save rewrites it
  from the start, so when a list shrinks the old bytes stay behind past the new
  end. A field appended there lands on those stale bytes, whose contents an
  operator chose.
- **Growing `INIT_SPACE` strands existing accounts.** They were allocated for
  the old maximum. They survive only while their `Vec`s are below maximum
  length, and fail the day those fill. Slack is luck, not a guarantee. Growing
  it anyway needs a migration that reallocs every existing account first.

Give every new account struct a reserve when it is introduced. One cannot be
added later without the migration it exists to avoid.

## Events

**An emitted event's fields never change.** This is the rule with the least
room for judgement, because a broken event cannot be repaired after the fact.

Anchor derives an event's discriminator from its **name**. Change the fields
and one discriminator describes two layouts, with nothing in the log to say
which — and the events already on chain cannot be rewritten. An indexer that
holds both IDLs cannot decode either safely; one that holds a single catalogue,
as `solana-chain-events-listener` does, refuses to start.

So:

- Adding a field to an existing event is **breaking**, not additive.
- Removing or retyping one is breaking.
- The only safe change is a **new event**: `VaultCreatedEventV2`, with its own
  discriminator. The old event keeps its shape and keeps decoding.
- Deploy the indexer's new IDL **before** the upgrade that first emits a new
  event, so the event is never seen by an indexer that lacks it.

## Instructions

- **Changing an instruction's arguments keeps its discriminator**, which comes
  from the name. Every existing caller keeps sending the old bytes to code that
  reads them as the new shape. No account is corrupted, but every client breaks
  at once, so the change has to land in lockstep with all of them. Where that
  cannot be coordinated, add `<name>_v2` instead.
- **Removing an instruction** breaks callers the same way.
- **Adding one is free.**
- Account order in a `#[derive(Accounts)]` struct is part of the wire format.
  Reordering is breaking even when the types are identical.

## Errors

Error codes are numbers in logs and in client branches. Keep existing variants
at their existing numbers; add new ones at the end. Anchor assigns sequentially
from the first variant, so inserting one in the middle renumbers everything
after it.

## The IDL

The IDL is generated, not authored: it is the shape of the program at a commit.
Treat the published files as **append-only history** — one per release, named
by the commit it was built from, never edited or deleted. An old event decodes
with the file that has it.

One consequence worth planning around: the IDL carries the program's
`address`, so a deployment under a different id produces a different IDL even
when the code is identical. A consumer that keys its catalogue on one id cannot
hold both. Prefer one program id across clusters.

## What CI checks

`yarn check-upgrade --base <ref>` builds the IDL at a base commit and compares
it with the current one, grouped by severity:

| Group                       | Meaning                                                      | Blocks |
| --------------------------- | ------------------------------------------------------------ | ------ |
| Breaks existing accounts    | data already on chain can no longer be read                  | yes    |
| Breaks clients and indexers | callers and decoders break, including any event field change | yes    |
| Check                       | worth a look, not a break                                    | no     |

A deliberate break is acknowledged explicitly, per finding, by adding the id
`check-upgrade` prints — `event VaultCreatedEvent`, `account Vault` — to
[`upgrade-accept.txt`](../upgrade-accept.txt) in the same pull request, with a
comment saying why. Acknowledging one finding never hides another, the
acknowledgement is reviewed alongside the change that needs it, and removing
the line is what closes it out. The job is never skipped to get a break
through.

Everything in the _Accounts_ and _Events_ sections above is enforced; the
"deploy the indexer first" rule is not, because no tool here can see the
indexer.
