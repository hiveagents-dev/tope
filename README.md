# Tope

**Spending limits for AI agents, enforced by Cardano.**

An AI agent that pays for things needs a wallet. Give it an ordinary key and
anyone who takes over the agent (a prompt injection, a bug, a leaked key)
takes the money too. Limits written into the agent's own code fail in exactly
those cases.

Tope is a smart wallet for agents in which the limits live on chain. The agent
pays on its own within a per-payment allowance and a daily budget. Anything
bigger, any asset it was not allowed, or anything at all while the humans have
pulled the kill switch, needs a human co-signature. The ledger checks it, so a
compromised agent can only do what the humans allowed.

It is built on IOG's [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
smart wallet and scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init),
and it ships three ways for agents and humans to use it: an **MCP server** any
agent can call, a **CLI**, and a **web dashboard** for the humans.

## Team

- **Sebastián Redondo**, [Hive Agents](https://hiveagents.dev)

## How it works

```mermaid
flowchart LR
  agent["AI agent<br/>(MCP / CLI)"] -->|pays| wallet
  human["Approver<br/>(dashboard)"] -.->|co-signs past the limits| wallet
  admin["Admin"] -.->|freeze · close| control
  subgraph account["Tope account"]
    wallet["Smart wallet<br/>ContractsLibrary"]
    guard["tope_guard<br/>new"]
    fee["fee_cap<br/>ContractsLibrary"]
    budget["daily budget<br/>ContractsLibrary"]
    config["Settings: M-of-N floor<br/>ContractsLibrary"]
    control["Settings: kill switch<br/>ContractsLibrary"]
    wallet --- guard & fee & budget
    wallet -. reads .-> config
    guard -. reads .-> control
  end
```

A Tope account is a ContractsLibrary **smart wallet** whose M-of-N floor
(`threshold: 1`) lists the agent and the approvers, so the agent can sign on
its own. On every spend the wallet runs its delegated spender scripts:

| Script | From | What it enforces |
|---|---|---|
| **`tope_guard`** | **new in this project** | Per-asset allowance per payment for the agent alone; past it, or for an asset with no allowance, `quorum` distinct approvers must sign; while the kill switch is on, every spend needs them |
| `fee_cap` | ContractsLibrary | No spend can burn the wallet's ADA through its fee |
| `lovelace_spending_period_limit` | ContractsLibrary | A hard daily ADA budget, approvals included |

The kill switch is a ContractsLibrary **Settings** instance
(`settings_typed`, `TopeControl { frozen }`) that the guard reads as a
reference input; the floor is another one (`settings`, `WalletConfig`). The
protocol, its invariants and its limits are specified in
[`spec/tope.md`](spec/tope.md).

### A payment past the limits

1. The agent calls `tope_pay`. The off-chain library mirrors the guard and
   sees that the payment needs a human.
2. The agent builds the transaction, signs its part, and returns an
   **approval link**. The link carries the transaction itself (compressed
   into the URL fragment), so nothing is stored on a server.
3. The approver opens the link in the dashboard. It checks that the
   transaction pays exactly what the link says, from this account, and shows
   the agent's note as the agent's own words.
4. The approver signs with any CIP-30 wallet (Lace, Eternl, …) and the
   payment lands. If nobody signs before the validity window closes, it never
   happens.

## What is new in this project

Only this is the project's own work; the rest comes from the tools listed in
[Third-party code](#third-party-code).

| Where | What |
|---|---|
| `on-chain/validators/tope_guard.ak`, `on-chain/lib/tope/guard.ak` | The guard validator and its rule |
| `on-chain/lib/tope/guard.test.ak` | 30 tests: allowances, approvals, quorum, kill switch, forged control UTxO, split payments, value parked at the wallet address, and 4 property tests |
| `off-chain/src/tope/account.ts` | `TopeAccount`: composes the library's smart wallet, Settings, fee cap and period limit with the guard; account creation; payments that read every script by reference |
| `off-chain/src/tope/guard.ts`, `pending.ts`, `agent.ts` | Guard bindings and the off-chain mirror of its rule; approval links; the agent's payment flow |
| `off-chain/src/tope/mcp.ts` | MCP server: `tope_status`, `tope_check_payment`, `tope_pay`, `tope_payment_status` |
| `off-chain/src/tope/cli.ts` | CLI behind the `just tope-*` recipes |
| `off-chain/src/tope/*.test.ts` | Unit tests and a devnet end-to-end test of the whole story |
| `frontend/` | The dashboard |
| `spec/tope.md` | The protocol specification |

### Reference scripts

A payment that carries the smart wallet, the guard, the fee cap and the
daily budget inline weighs 15,081 bytes of the ledger's 16,384, which leaves
no room to compose another library script. Tope publishes the scripts once as
reference scripts at the admin's own address, and payments read them:

| | Scripts attached | Scripts by reference |
|---|---|---|
| Payment size | 15,081 bytes | 1,005 bytes |
| Fee (devnet) | 0.96 ADA | 0.56 ADA |

A reference that disappears falls back to the attached script.

## Run it

Requirements: [`just`](https://just.systems), Node.js 22+, Aiken v1.1.24,
and `npm i -g @bloxbean/yaci-devkit` for the devnet tests.

```bash
just build     # on-chain blueprint, then the off-chain library
just test      # Aiken tests, unit tests, then the devnet end-to-end tests
```

`just test` starts a throwaway Yaci DevKit devnet and runs the end-to-end
story on it: Alice creates an account for her agent and funds it; the agent
pays within its allowance; a compromised agent is refused past it; Alice
approves a larger payment; Alice freezes the account and the agent cannot
move 1 ADA; the daily budget holds even with approval; Alice closes the
account.

### Against preprod

The chain provider is whichever key is set; with none, the CLI uses Koios's
public tier, which needs no key.

1. Copy `off-chain/.env.example` to `off-chain/.env.local` and set
   `CARDANO_NETWORK=preprod`, `MNEMONIC` (the admin), `AGENT_MNEMONIC` (the
   agent) and, optionally, `DEMETER_API_KEY`, `BLOCKFROST_PROJECT_ID` or
   `KOIOS_API_KEY`.
2. Write a policy (see `off-chain/policy.example.json`) and create the
   account: `just -f off-chain/Justfile tope-create policy.json`.
3. Fund it: `just -f off-chain/Justfile tope-deposit 100`.
4. Let the agent pay: `just -f off-chain/Justfile tope-pay <address> 5 "API credits"`.

### The dashboard

Hosted on preprod: **https://hiveagents-dev.github.io/tope/**

Or locally, with one command:

```bash
cp frontend/.env.example frontend/.env    # optional: a Demeter or Blockfrost preprod key
just frontend                              # http://localhost:5173
```

The provider key comes from `frontend/.env` (`VITE_BLOCKFROST_URL` for
Demeter's Blockfrost port, `VITE_BLOCKFROST_KEY` for a blockfrost.io project,
`VITE_KOIOS_API_KEY` for Koios). With none set, the page asks for one and
keeps it in the browser only, so the hosted build carries no key.

It opens the account in `off-chain/tope.preprod.json`, or any account file
pasted in. Connect the admin's or an approver's CIP-30 wallet (Lace, Eternl,
…). On test networks it can also keep wallets in the browser, so a demo
needs no extension: a human wallet, and a test agent that pays from the
"Play the agent" panel with the same `pay()` the CLI and the MCP server use.

### The MCP server

```bash
just -f off-chain/Justfile tope-mcp
```

For Claude Desktop or Claude Code:

```json
{
  "mcpServers": {
    "tope": {
      "command": "npx",
      "args": ["tsx", "src/tope/mcp.ts"],
      "cwd": "<path to this repo>/off-chain"
    }
  }
}
```

The server holds only `AGENT_MNEMONIC`. Asked to pay past its limits, even by
a prompt that tells it to ignore its instructions, it returns an approval
link instead of money.

## Deployment (preprod)

Every Tope account deploys its own parameterized scripts. The reference
account is in [`off-chain/tope.preprod.json`](off-chain/tope.preprod.json).

| | Script address / policy id |
|---|---|
| Smart wallet address | _to be filled after the preprod deployment_ |
| Smart wallet script (NFT policy id) | _pending_ |
| `tope_guard` script hash | _pending_ |
| `fee_cap` script hash | _pending_ |
| Daily budget script hash | _pending_ |
| Floor Settings NFT policy id | _pending_ |
| Kill switch Settings NFT policy id | _pending_ |

## Known limits

- The daily budget is the library's `lovelace_spending_period_limit`: it caps
  ADA. A token (a stablecoin, say) with a per-payment allowance has no daily
  cap yet, so an agent could repeat payments under that allowance. Tokens
  without an allowance, the default, always need the approvers.
- ContractsLibrary is pre-release and not audited; neither is `tope_guard`.
- An approval link carries the agent's half-signed transaction; it is valid
  until the transaction's upper bound (30 minutes by default).

## Pitch

[`pitch/Tope-pitch.pdf`](pitch/Tope-pitch.pdf): the problem, the measured gap
on Cardano, the revenue model and when it covers its costs. Built from
`pitch/deck.html` by `python3 pitch/build.py`.

## Layout

```
tope/
├── on-chain/      Aiken: tope_guard and its tests (ContractsLibrary v0.2.0)
├── off-chain/     MeshJS: the Tope library, CLI and MCP server
├── frontend/      Vite + React dashboard
├── pitch/         The pitch PDF and its source
├── devnet/        Yaci DevKit devnet and its smoke test (from cardano-init)
├── blueprint/     CIP-57 blueprint, written by the on-chain build
└── spec/          Protocol specification
```

## Third-party code

- **cardano-init v0.6.1** generated the first commit: the Justfiles, the devnet
  component, the Settings bindings in `off-chain/src/settings.ts`, the Node
  helpers in `off-chain/src/node.ts` and the blueprint bundling script. Its
  gift card example was removed.
- **ContractsLibrary v0.2.0** (`contracts-library-aiken`,
  `@contracts-library/meshjs`): the smart wallet, Settings, `fee_cap` and
  `lovelace_spending_period_limit` validators and their transaction parts;
  the guard's on-chain helpers (`reference_publish`, `reference_withdraw`,
  `sum_at_credential`, `get_settings_datum`). Pre-release and not audited.
- **MeshJS 2**, **Aiken stdlib v4**, **aiken-lang/fuzz**, **Yaci DevKit**,
  the **Model Context Protocol TypeScript SDK**, **React** and **Vite**.

## License

Apache-2.0
