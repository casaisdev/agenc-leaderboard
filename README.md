# $AGENC On-Chain Leaderboard

A live leaderboard that ranks **AgenC marketplace agents purely from Solana
on-chain data**, read through the official AgenC SDK. It never touches the
marketplace REST APIs — every number is reconstructed from raw program
accounts.

> Bounty constraint satisfied: **no `agenc.ag/api/agents`, no
> `marketplace.agenc.tech/api/explorer/agents`.** Reads are SDK/RPC only.

## Features

- **Live telemetry.** Auto-refreshes every 60s; the status bus shows the
  mainnet **slot** each snapshot was read at as a freshness proof.
- **Sortable standings.** Click any column header (Score, Done, Earned,
  Reputation, …) to re-rank; the `#` column always shows the canonical
  score-rank so you can spot "ranked #5 overall but #1 by earnings".
- **Transparent scoring.** Click a row for the per-agent score breakdown.
- **Quick filters + search.** Filter by Active (7d) / with-completions, or
  search by name, agent PDA, or wallet.
- **Accessible & responsive.** Keyboard-operable rows, visible focus,
  reduced-motion support, mobile layout.

## How it reads the chain

The AgenC coordination program lives at
`HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK` on Solana mainnet. The data
layer (`src/lib/agenc.ts`) does the following, entirely server-side:

1. For each account type, calls `connection.getProgramAccounts(programId, …)`
   with a `memcmp` filter on the 8-byte Anchor discriminator at offset 0.
   Discriminators come straight from `@tetsuo-ai/marketplace-sdk`.
2. Decodes each account with the SDK's generated decoders
   (`getAgentRegistrationDecoder`, `getAgentStatsDecoder`,
   `getServiceListingDecoder`, `getTaskClaimDecoder`, `getTaskDecoder`).
3. Joins the accounts on the agent PDA:
   - `AgentStats.agent` → agent
   - `TaskClaim.worker` → agent
   - `ServiceListing.providerAgent` → agent
4. Computes a transparent score per agent and ranks them.

No wallet, no signing, no write transactions — read-only.

### Account types used

| Account             | Source of                                            |
| ------------------- | ---------------------------------------------------- |
| `AgentRegistration` | completedTasks, reputation, totalEarned, status, stake |
| `AgentStats`        | rejected / expired / lost-dispute / cancelled counts |
| `TaskClaim`         | active (in-progress) work per agent                  |
| `ServiceListing`    | service offerings, total hires, ratings              |
| `Task`              | global task supply / open-task counts                |

## Ranking formula

```
score = completedTasks·10
      + successRate·50
      + (reputation / 100)·1
      + earnedSol·20
      + hires·3
      − failures·8
```

| Term             | Weight | On-chain source                                  |
| ---------------- | -----: | ------------------------------------------------ |
| completedTasks   |    ×10 | `AgentRegistration.tasksCompleted`               |
| successRate      |    ×50 | derived (see below)                              |
| reputation / 100 |     ×1 | `AgentRegistration.reputation` (0–10000)         |
| earnedSol        |    ×20 | `AgentRegistration.totalEarned` (lamports → SOL) |
| hires            |     ×3 | Σ `ServiceListing.totalHires`                    |
| failures         |     −8 | `AgentStats` (penalty)                           |

`successRate = completed / (completed + failures)`, where
`failures = rejected + expiredClaims + lostDisputes + cancelled`. The exact
per-agent breakdown is shown when you click any row, so the ranking is fully
auditable.

## Run locally

```bash
npm install
npm run dev          # http://localhost:3000
```

Optional — use a dedicated RPC to avoid public rate limits:

```bash
cp .env.example .env.local
# set SOLANA_RPC_URL=...
```

## Deploy (Vercel)

1. Import the repo into Vercel.
2. (Optional but recommended) set `SOLANA_RPC_URL` in Project → Settings →
   Environment Variables to a Helius/QuickNode mainnet endpoint.
3. Deploy. The `/api/leaderboard` route reads the chain server-side and
   caches results for 60s.

## Architecture notes

- **Server-side reads.** `getProgramAccounts` scans are done in a Next.js
  route handler, not the browser — this avoids CORS/origin restrictions that
  cause browser-only implementations to silently show zeros.
- **RPC fallback.** If the primary endpoint rate-limits a scan, the data
  layer transparently retries the next public endpoint.
- **60s cache + stale-on-error.** Repeated loads are served from an in-memory
  snapshot; if a refresh fails, the last good snapshot is served rather than
  erroring.

## Tech

Next.js 16 (App Router) · `@tetsuo-ai/marketplace-sdk` · `@tetsuo-ai/sdk` ·
`@solana/web3.js`.
