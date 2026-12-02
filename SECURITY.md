# Security Policy

Ember welcomes private reports of vulnerabilities affecting its Solana vault program in `solana/programs/ember-vaults`. If you are unsure whether a finding is in scope, please report it privately so the team can assess it.

## Report a vulnerability

Until the Ember Solana bug bounty launches, email [security@seed.im](mailto:security@seed.im). Once the program is live, submit findings within its published scope through the bug bounty's reporting channel. Use the security email for other security concerns. Please do not disclose a suspected vulnerability in a public issue, pull request, or discussion before coordinating with the Ember security team.

Include as much of the following as you can:

- The affected program, program ID and cluster, if known, plus the relevant commit or deployed version.
- The affected instruction, account, or code location and the potential impact.
- Steps to reproduce the issue, with a minimal proof of concept or transaction signatures where useful.
- Any conditions needed to trigger the issue and any mitigation you have identified.

Please report a potential vulnerability even if you cannot provide every detail above.

## Responsible research

Report potential issues promptly. Limit testing to what is needed to demonstrate a finding, and avoid disrupting production systems, modifying data, or putting user funds at risk. Stop testing and notify the security team if you encounter sensitive data. Please avoid DoS or DDoS testing, physical testing, and social engineering. Keep the details private while coordinating disclosure with the Ember security team.

## On-chain contact details

The deployed program carries a [`security.txt`](https://github.com/neodyme-labs/solana-security-txt) block, so a researcher holding only a program id can reach us without first working out who owns it:

```
cargo install query-security-txt
query-security-txt <program id> --url <cluster rpc>
```

It reports this policy's address, the security contact and the source repository. The program ids currently deployed per cluster, and the commit each was built from, are recorded in `solana/deployments/`.

The block is generated from `solana/programs/ember-vaults/src/lib.rs`; it and this file are meant to agree, and CI checks that the block is present and parses.

## Audit status

OtterSec has completed its audit of the Ember Solana vault program. The report is not published in this repository; request it through [security@seed.im](mailto:security@seed.im), and a public link will be added here if one is released.

An audit covers the code as it stood at the commit reviewed, not whatever is deployed today. `solana/deployments/` records the commit and binary hash behind each cluster's program, so what is running can be checked against what was reviewed. Please keep reporting findings through the private channel above.

## Bug bounty

**Placeholder:** A bug bounty program for the Ember Solana vault program has not yet been published. The program link, scope, eligibility, rewards, rules, and reporting channel will be added when available. Until then, send findings to [security@seed.im](mailto:security@seed.im).
