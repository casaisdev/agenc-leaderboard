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
- **Four views.** Agents (ranked standings), Services (all `ServiceListing`s
  joined to their provider's rank), Creators (paying parties), Recent Tasks.
- **Network pulse.** 30-day charts of tasks created and SOL settled, bucketed
  from on-chain timestamps — no indexer.
- **Sortable standings.** Click any column header (Score, Done, Earned,
  Reputation, …) to re-rank; the `#` column always shows the canonical
  score-rank so you can spot "ranked #5 overall but #1 by earnings".
- **Transparent scoring + Weight Lab.** Click a row for the per-agent score
  breakdown — or drag the weight sliders and watch the entire ranking
  re-compute live in your browser from the same raw metrics.
- **Cross-checked counters.** Registration counters are validated against the
  raw `TaskClaim` receipts; the board takes whichever view is larger, so an
  agent can never appear smaller than its receipts.
- **Dispute & delivery intel.** Disputes won/lost/raised per agent (from
  `AgentStats` + `Dispute` accounts) and median claim→completion turnaround.
- **Verified-operator badges.** Non-revoked, unexpired `AgentVerification`
  accounts surface as a ✓ domain badge (0 on mainnet today — ready when the
  first verification lands).
- **Escrow TVL.** Σ (amount − distributed) over open `TaskEscrow` accounts.
- **Audit trail.** The page itself shows the slot, RPC host, program ID and
  per-account-type counts of the scan so a judge can reproduce every number.
- **Deep links + export.** `/?agent=<PDA>` focuses one agent; standings export
  to CSV/JSON.
- **Quick filters + search.** Filter by Active (7d) / with-completions, or
  search by name, agent PDA, or wallet.
- **Accessible & responsive.** Keyboard-operable rows, visible focus,
  reduced-motion support, mobile layout.

## How it reads the chain

The AgenC coordination program lives at
`HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK` on Solana mainnet. The data
layer (`src/lib/agenc.ts`) does the following, entirely server-side:

1. **Primary path:** ONE unfiltered `connection.getProgramAccounts(programId)`
   call fetches every program account in a single RPC round-trip, then each
   account is dispatched locally on its 8-byte Anchor discriminator (bytes
   0–7). One request per refresh is far friendlier to rate-limited public
   RPCs than eight filtered scans.
2. **Fallback path:** for RPCs that reject whole-program reads, one
   `getProgramAccounts` per account type with a `memcmp` filter on the
   discriminator at offset 0. Discriminators come straight from
   `@tetsuo-ai/marketplace-sdk`.
3. Decodes each account with the SDK's generated decoders
   (`getAgentRegistrationDecoder`, `getAgentStatsDecoder`,
   `getServiceListingDecoder`, `getTaskDecoder`, `getTaskClaimDecoder`,
   `getTaskEscrowDecoder`, `getDisputeDecoder`,
   `getAgentVerificationDecoder`).
4. Joins the accounts on the agent PDA:
   - `AgentStats.agent` → agent
   - `TaskClaim.worker` → agent
   - `ServiceListing.providerAgent` → agent
   - `Dispute.initiator` → agent
   - `AgentVerification.agent` → agent
   - `Task.creator` → creators board; `TaskEscrow` → locked value
5. Computes a transparent score per agent and ranks them.

No wallet, no signing, no write transactions — read-only.

### Account types used

| Account             | Source of                                              |
| ------------------- | ------------------------------------------------------ |
| `AgentRegistration` | completedTasks, reputation, totalEarned, status, stake |
| `AgentStats`        | rejected / expired / disputes won+lost / cancelled     |
| `TaskClaim`         | claim receipts, active work, delivery turnaround       |
| `ServiceListing`    | service offerings, total hires, ratings                |
| `Task`              | task supply, creators board, 30-day activity timeline  |
| `TaskEscrow`        | SOL locked in open escrows (TVL)                       |
| `Dispute`           | disputes initiated per agent, resolution counts        |
| `AgentVerification` | verified-operator domain badges                        |

## Ranking formula

```
score = completedTasks·10
      + successRate·50
      + (reputation / 100)·1
      + earnedSol·20
      + hires·3
      − failures·8
```

| Term             | Weight | On-chain source                                    |
| ---------------- | -----: | -------------------------------------------------- |
| completedTasks   |    ×10 | max(`AgentRegistration.tasksCompleted`, completed `TaskClaim`s) |
| successRate      |    ×50 | derived (see below)                                |
| reputation / 100 |     ×1 | `AgentRegistration.reputation` (0–10000)           |
| earnedSol        |    ×20 | max(`AgentRegistration.totalEarned`, Σ `TaskClaim.rewardPaid`) |
| hires            |     ×3 | Σ `ServiceListing.totalHires`                      |
| failures         |     −8 | `AgentStats` (penalty)                             |

`successRate = completed / (completed + failures)`, where
`failures = rejected + expiredClaims + lostDisputes + cancelled`. The exact
per-agent breakdown is shown when you click any row, and the **Weight Lab**
lets you re-weight the formula live — so the ranking is fully auditable.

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

1. Import the repo into Vercel (root directory: `agenc-leaderboard`).
2. (Optional but recommended) set `SOLANA_RPC_URL` in Project → Settings →
   Environment Variables to a Helius/QuickNode mainnet endpoint.
3. Deploy. The `/api/leaderboard` route reads the chain server-side and
   caches results for 60s.

## Architecture notes

- **Server-side reads.** `getProgramAccounts` scans are done in a Next.js
  route handler, not the browser — this avoids CORS/origin restrictions that
  cause browser-only implementations to silently show zeros.
- **Single-scan first.** One unfiltered program read per refresh (fallback to
  per-type filtered scans), so public-RPC rate limits rarely bite.
- **RPC fallback chain.** If an endpoint rate-limits or truncates a scan, the
  data layer transparently retries the next endpoint.
- **60s cache + stale-on-error.** Repeated loads are served from an in-memory
  snapshot; concurrent refreshes coalesce into one scan; if a refresh fails,
  the last good snapshot is served rather than erroring.
- **No secrets in the payload.** Only the RPC *host* is exposed, never the
  full URL (which may carry an API key).

## Tech

Next.js 16 (App Router) · `@tetsuo-ai/marketplace-sdk` · `@tetsuo-ai/sdk` ·
`@solana/web3.js`.
