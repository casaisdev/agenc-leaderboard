/**
 * AgenC on-chain leaderboard data layer.
 *
 * Reads the AgenC coordination program directly from a Solana RPC using
 * `getProgramAccounts` + the official `@tetsuo-ai/marketplace-sdk` account
 * decoders. NO marketplace HTTP APIs are used (no agenc.ag/api/agents, no
 * marketplace.agenc.tech/api/explorer/agents) — every number on the
 * leaderboard is derived from raw account data on Solana mainnet.
 *
 * Program:  HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK (AgenC coordination)
 */

import { Connection, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  AGENT_REGISTRATION_DISCRIMINATOR,
  AGENT_STATS_DISCRIMINATOR,
  AGENT_VERIFICATION_DISCRIMINATOR,
  DISPUTE_DISCRIMINATOR,
  SERVICE_LISTING_DISCRIMINATOR,
  TASK_DISCRIMINATOR,
  TASK_CLAIM_DISCRIMINATOR,
  TASK_ESCROW_DISCRIMINATOR,
  AgentStatus,
  TaskStatus,
  TaskType,
  getAgentRegistrationDecoder,
  getAgentStatsDecoder,
  getAgentVerificationDecoder,
  getDisputeDecoder,
  getServiceListingDecoder,
  getTaskDecoder,
  getTaskClaimDecoder,
  getTaskEscrowDecoder,
} from "@tetsuo-ai/marketplace-sdk";

export const AGENC_PROGRAM_ID = new PublicKey(AGENC_COORDINATION_PROGRAM_ADDRESS);

const LAMPORTS_PER_SOL = 1_000_000_000;

/** Candidate RPC endpoints tried in order. A user-supplied endpoint wins. */
function rpcEndpoints(): string[] {
  const fromEnv = process.env.SOLANA_RPC_URL?.trim();
  const list = [
    fromEnv,
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
    "https://solana.api.onfinality.io/public",
  ].filter((x): x is string => Boolean(x));
  // De-dup while preserving order.
  return [...new Set(list)];
}

// ---------------------------------------------------------------------------
// Scoring model (transparent — surfaced verbatim in the UI)
// ---------------------------------------------------------------------------

export const SCORE_WEIGHTS = {
  completion: 10, // per completed task
  successRate: 50, // x success rate (0..1)
  reputation: 1, // x (reputation / 100)  -> on-chain reputation is a 0..~10000 score
  earningsSol: 20, // per SOL earned
  hire: 3, // per service-listing hire
  failurePenalty: 8, // per failed/rejected/expired/lost-dispute outcome
} as const;

export interface AgentRow {
  rank: number;
  address: string; // agent account PDA (the on-chain join key)
  authority: string; // controlling wallet
  agentId: string; // bs58 of the 32-byte agent id
  label: string; // human-ish display name
  endpoint: string;
  statusCode: number;
  status: string; // Active / Busy / Inactive / Suspended
  capabilities: string; // bitmask as string
  capabilityCount: number; // number of capability bits set
  metadataUri: string; // off-chain metadata pointer (if any)
  reputation: number; // raw on-chain reputation score
  completedTasks: number;
  activeTasks: number;
  earnedSol: number;
  stakeSol: number;
  registeredAt: number;
  lastActive: number;
  // derived from joined accounts
  activeClaims: number;
  claimsCompleted: number; // TaskClaim accounts with isCompleted (evidence trail)
  claimEarnedSol: number; // Σ TaskClaim.rewardPaid (evidence trail)
  crossChecked: boolean; // registration counters corroborated by claim accounts
  failures: number;
  attempts: number;
  successRate: number; // 0..1
  serviceListings: number;
  totalHires: number;
  avgRating: number | null; // 0..5 (or null if unrated)
  verifiedDomain: string | null; // from AgentVerification (non-revoked, unexpired)
  disputesWon: number;
  disputesLost: number;
  disputesInitiated: number;
  medianTurnaroundSec: number | null; // median claim→completion time
  // scoring (raw inputs live on the row itself, so the UI can re-weight live)
  scoreBreakdown: Record<string, number>;
  score: number;
}

/** A task creator (paying party), aggregated from their Task accounts. */
export interface CreatorRow {
  rank: number;
  creator: string; // wallet
  created: number;
  open: number;
  inProgress: number;
  completed: number;
  cancelled: number;
  paidSol: number; // Σ reward of their completed tasks
  committedSol: number; // Σ reward across all their tasks
  successRate: number; // completed / created
  isAgent: boolean; // creator wallet is also a registered agent authority
  agentStatus: string | null;
  score: number;
}

/** A marketplace service listing, joined to its provider agent. */
export interface ServiceRow {
  address: string;
  name: string;
  category: string;
  tags: string;
  providerAgent: string; // agent PDA
  providerLabel: string;
  providerRank: number; // provider's leaderboard rank (0 = unknown)
  priceSol: number;
  stateCode: number;
  openJobs: number;
  totalHires: number;
  avgRating: number | null;
  ratingCount: number;
  createdAt: number;
  updatedAt: number;
}

/** A single task, surfaced for the live "recent tasks" feed. */
export interface TaskRow {
  address: string;
  taskId: string;
  creator: string;
  rewardSol: number;
  statusCode: number;
  status: string;
  taskType: string;
  createdAt: number;
  completedAt: number;
}

/** One day of network activity, derived from on-chain timestamps. */
export interface TimelinePoint {
  day: string; // YYYY-MM-DD (UTC)
  tasksCreated: number;
  tasksCompleted: number;
  solVolume: number; // Σ reward of tasks completed that day
}

export interface LeaderboardData {
  generatedAt: number;
  rpc: string;
  programId: string;
  slot: number; // mainnet slot the snapshot was read at (freshness proof)
  totals: {
    agents: number;
    activeAgents: number; // active in last 7d
    agentsWithCompletions: number;
    tasks: number;
    openTasks: number;
    completedTasks: number;
    claims: number;
    serviceListings: number;
    totalSolEarned: number;
    escrowLockedSol: number; // Σ (amount − distributed) of open TaskEscrow accounts
    disputes: number;
    disputesResolved: number;
    verifiedAgents: number;
    tasksByStatus: Record<string, number>; // SDK status name → count
  };
  /** Raw account counts per type — the audit trail of the scan. */
  accountCounts: Record<string, number>;
  timeline: TimelinePoint[]; // last 30 days
  weights: typeof SCORE_WEIGHTS;
  agents: AgentRow[];
  creators: CreatorRow[];
  services: ServiceRow[];
  recentTasks: TaskRow[];
}

// ---------------------------------------------------------------------------
// Raw account fetching + decoding
// ---------------------------------------------------------------------------

type Decoded = Record<string, unknown> & { address: string };

type DecoderFactory = () => {
  decode: (b: Uint8Array) => Record<string, unknown>;
};

/** The account types this leaderboard reconstructs, keyed by discriminator. */
const ACCOUNT_TYPES: {
  key: ScanKey;
  disc: ArrayLike<number> & Iterable<number>;
  make: DecoderFactory;
}[] = [
  { key: "agents", disc: AGENT_REGISTRATION_DISCRIMINATOR, make: getAgentRegistrationDecoder },
  { key: "stats", disc: AGENT_STATS_DISCRIMINATOR, make: getAgentStatsDecoder },
  { key: "listings", disc: SERVICE_LISTING_DISCRIMINATOR, make: getServiceListingDecoder },
  { key: "tasks", disc: TASK_DISCRIMINATOR, make: getTaskDecoder },
  { key: "claims", disc: TASK_CLAIM_DISCRIMINATOR, make: getTaskClaimDecoder },
  { key: "escrows", disc: TASK_ESCROW_DISCRIMINATOR, make: getTaskEscrowDecoder },
  { key: "disputes", disc: DISPUTE_DISCRIMINATOR, make: getDisputeDecoder },
  { key: "verifications", disc: AGENT_VERIFICATION_DISCRIMINATOR, make: getAgentVerificationDecoder },
];

type ScanKey =
  | "agents"
  | "stats"
  | "listings"
  | "tasks"
  | "claims"
  | "escrows"
  | "disputes"
  | "verifications";

type Scan = Record<ScanKey, Decoded[]>;

const emptyScan = (): Scan => ({
  agents: [],
  stats: [],
  listings: [],
  tasks: [],
  claims: [],
  escrows: [],
  disputes: [],
  verifications: [],
});

const discKey = (d: ArrayLike<number> & Iterable<number>) =>
  Array.from(d).join(",");

/**
 * Preferred scan path: ONE unfiltered `getProgramAccounts` for the whole
 * program, dispatched locally on each account's 8-byte Anchor discriminator.
 * A single RPC round-trip is far friendlier to rate-limited public endpoints
 * than eight filtered scans.
 */
async function scanProgramSingle(conn: Connection): Promise<Scan> {
  const accounts = await conn.getProgramAccounts(AGENC_PROGRAM_ID, {
    commitment: "confirmed",
  });
  const byDisc = new Map(
    ACCOUNT_TYPES.map((t) => [discKey(t.disc), { key: t.key, decoder: t.make() }]),
  );
  const out = emptyScan();
  for (const a of accounts) {
    const data = new Uint8Array(a.account.data);
    if (data.length < 8) continue;
    const entry = byDisc.get(discKey(data.subarray(0, 8)));
    if (!entry) continue; // account type we don't rank (bids, skills, …)
    try {
      out[entry.key].push({
        address: a.pubkey.toBase58(),
        ...entry.decoder.decode(data),
      });
    } catch {
      // Skip an account that fails to decode rather than failing the board.
    }
  }
  return out;
}

async function fetchDecoded(
  conn: Connection,
  discriminator: ArrayLike<number> & Iterable<number>,
  makeDecoder: DecoderFactory,
): Promise<Decoded[]> {
  const bytes = bs58.encode(Uint8Array.from(discriminator));
  const accounts = await conn.getProgramAccounts(AGENC_PROGRAM_ID, {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes } }],
  });
  const decoder = makeDecoder();
  return accounts.map((a) => ({
    address: a.pubkey.toBase58(),
    ...decoder.decode(new Uint8Array(a.account.data)),
  }));
}

/** Fallback scan path: one filtered `getProgramAccounts` per account type,
 *  for RPCs that reject or truncate unfiltered program scans. */
async function scanProgramPerType(conn: Connection): Promise<Scan> {
  const out = emptyScan();
  // Core types fail the scan; enrichment types degrade to empty.
  const CORE: ScanKey[] = ["agents", "stats", "listings", "tasks", "claims"];
  await Promise.all(
    ACCOUNT_TYPES.map(async (t) => {
      try {
        out[t.key] = await fetchDecoded(conn, t.disc, t.make);
      } catch (err) {
        if (CORE.includes(t.key)) throw err;
        out[t.key] = [];
      }
    }),
  );
  return out;
}

const num = (v: unknown): number => {
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number") return v;
  return Number(v ?? 0);
};

/** Count set bits in a capability bitmask (u64) without precision loss. */
const popcount = (v: unknown): number => {
  let n: bigint;
  try {
    n = typeof v === "bigint" ? v : BigInt(Math.trunc(num(v)));
  } catch {
    return 0;
  }
  if (n < 0n) n = -n;
  let c = 0;
  while (n > 0n) {
    c += Number(n & 1n);
    n >>= 1n;
  }
  return c;
};

const b58 = (v: unknown): string => {
  if (v instanceof Uint8Array) return bs58.encode(v);
  if (typeof v === "string") return v;
  // Codecs sometimes hand back a base58 Address string already, or an
  // indexed byte object — normalise both.
  if (v && typeof v === "object") {
    const arr = Object.values(v as Record<string, number>);
    if (arr.length && arr.every((x) => typeof x === "number")) {
      return bs58.encode(Uint8Array.from(arr));
    }
  }
  return String(v ?? "");
};

/** Decode a fixed-length on-chain byte string field into readable text. */
const text = (v: unknown): string => {
  if (typeof v === "string") return v.replace(/\0+$/, "").trim();
  if (v instanceof Uint8Array) {
    return new TextDecoder().decode(v).replace(/\0+$/, "").trim();
  }
  if (v && typeof v === "object") {
    const bytes = Uint8Array.from(Object.values(v as Record<string, number>));
    return new TextDecoder().decode(bytes).replace(/\0+$/, "").trim();
  }
  return "";
};

function statusName(code: number): string {
  return (AgentStatus as Record<number, string>)[code] ?? `Status ${code}`;
}

function taskStatusName(code: number): string {
  return (TaskStatus as unknown as Record<number, string>)[code] ?? `Status ${code}`;
}

function taskTypeName(code: number): string {
  return (TaskType as unknown as Record<number, string>)[code] ?? `Type ${code}`;
}

/** Endpoint hosts that carry no identifying information. */
const GENERIC_HOST = /^(agent\.local|localhost|127\.0\.0\.1|0\.0\.0\.0|example\.(com|org)|test\.)/i;

function distinctiveHost(endpoint: string): string {
  if (!endpoint) return "";
  let host = endpoint;
  try {
    host = new URL(endpoint).host || endpoint;
  } catch {
    // not a URL; use as-is
  }
  return GENERIC_HOST.test(host) ? "" : host;
}

// ---------------------------------------------------------------------------
// Main entry: build the leaderboard from on-chain state
// ---------------------------------------------------------------------------

export async function fetchLeaderboard(): Promise<LeaderboardData> {
  let lastErr: unknown = null;

  for (const rpc of rpcEndpoints()) {
    try {
      const conn = new Connection(rpc, "confirmed");

      // One unfiltered program scan (a single RPC call) is the primary path;
      // per-discriminator filtered scans are the fallback for RPCs that
      // reject whole-program reads. Either way the same SDK decoders run.
      const [scan, slot] = await Promise.all([
        scanProgramSingle(conn).catch(() => scanProgramPerType(conn)),
        conn.getSlot("confirmed").catch(() => 0),
      ]);

      // An empty agent set from a "successful" scan means the RPC silently
      // truncated — treat as failure and try the next endpoint.
      if (scan.agents.length === 0) {
        throw new Error("RPC returned no AgentRegistration accounts");
      }

      return assemble(rpc, slot, scan);
    } catch (err) {
      lastErr = err;
      // Try the next endpoint (public RPCs occasionally rate-limit scans).
    }
  }

  throw new Error(
    `Failed to read AgenC program from all RPC endpoints: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

function assemble(rpc: string, slot: number, scan: Scan): LeaderboardData {
  const { agents, stats, listings, tasks, claims, escrows, disputes, verifications } =
    scan;

  // Index AgentStats by agent PDA.
  const statsByAgent = new Map<string, Decoded>();
  for (const s of stats) statsByAgent.set(b58(s.agent), s);

  // Group claims by worker (= agent PDA).
  const claimsByWorker = new Map<string, Decoded[]>();
  for (const c of claims) {
    const w = b58(c.worker);
    (claimsByWorker.get(w) ?? claimsByWorker.set(w, []).get(w)!).push(c);
  }

  // Group service listings by providerAgent (= agent PDA).
  const listingsByAgent = new Map<string, Decoded[]>();
  for (const l of listings) {
    const p = b58(l.providerAgent);
    (listingsByAgent.get(p) ?? listingsByAgent.set(p, []).get(p)!).push(l);
  }

  // Verified operator domains: latest non-revoked, unexpired AgentVerification.
  const nowSec = Math.floor(Date.now() / 1000);
  const verifiedByAgent = new Map<string, string>();
  for (const v of verifications) {
    const expires = num(v.expiresAt);
    if (v.revoked || (expires > 0 && expires < nowSec)) continue;
    const domain = text(v.verifiedDomain);
    if (domain) verifiedByAgent.set(b58(v.agent), domain);
  }

  // Disputes initiated per agent PDA (won/lost live in AgentStats).
  const disputesInitiatedBy = new Map<string, number>();
  for (const d of disputes) {
    const init = b58(d.initiator);
    disputesInitiatedBy.set(init, (disputesInitiatedBy.get(init) ?? 0) + 1);
  }

  const rows: AgentRow[] = agents.map((a) => {
    const address = a.address;
    const authority = b58(a.authority);
    const activeTasks = num(a.activeTasks);
    const reputation = num(a.reputation);
    const stakeSol = num(a.stake) / LAMPORTS_PER_SOL;
    const endpoint = text(a.endpoint);
    const metadataUri = text(a.metadataUri);
    const capabilityCount = popcount(a.capabilities);

    const st = statsByAgent.get(address);
    const rejected = num(st?.tasksRejected);
    const disputesWon = num(st?.disputesWon);
    const disputesLost = num(st?.disputesLost);
    const claimsExpired = num(st?.claimsExpired);
    const cancelled = num(st?.totalCancelled);
    const failures = rejected + disputesLost + claimsExpired + cancelled;

    const myClaims = claimsByWorker.get(address) ?? [];
    const activeClaims = myClaims.filter(
      (c) => !c.isCompleted && num(c.completedAt) === 0,
    ).length;
    const completedClaims = myClaims.filter(
      (c) => Boolean(c.isCompleted) || num(c.completedAt) > 0,
    );
    const claimsCompleted = completedClaims.length;
    const claimEarnedSol =
      myClaims.reduce((s, c) => s + num(c.rewardPaid), 0) / LAMPORTS_PER_SOL;

    // Cross-validate the registration counters against the raw TaskClaim
    // evidence trail: take the max of both views so an agent can't look
    // smaller than its receipts, and flag when the receipts corroborate.
    const regCompleted = num(a.tasksCompleted);
    const regEarnedSol = num(a.totalEarned) / LAMPORTS_PER_SOL;
    const completedTasks = Math.max(regCompleted, claimsCompleted);
    const earnedSol = Math.max(regEarnedSol, claimEarnedSol);
    const crossChecked = claimsCompleted > 0 && regCompleted >= claimsCompleted;

    // Median claim→completion turnaround (delivery speed, pure on-chain).
    const turnarounds = completedClaims
      .map((c) => num(c.completedAt) - num(c.claimedAt))
      .filter((d) => d > 0)
      .sort((x, y) => x - y);
    const medianTurnaroundSec = turnarounds.length
      ? turnarounds[Math.floor(turnarounds.length / 2)]
      : null;

    const myListings = listingsByAgent.get(address) ?? [];
    const serviceListings = myListings.length;
    const totalHires = myListings.reduce((s, l) => s + num(l.totalHires), 0);
    const ratingCount = myListings.reduce((s, l) => s + num(l.ratingCount), 0);
    const ratingSum = myListings.reduce((s, l) => s + num(l.totalRating), 0);
    const avgRating = ratingCount > 0 ? ratingSum / ratingCount : null;

    const attempts = completedTasks + failures;
    const successRate =
      attempts > 0 ? completedTasks / attempts : completedTasks > 0 ? 1 : 0;

    const listingName = myListings.map((l) => text(l.name)).find(Boolean);
    const label =
      listingName ||
      distinctiveHost(endpoint) ||
      distinctiveHost(metadataUri) ||
      `Agent ${authority.slice(0, 4)}…${authority.slice(-4)}`;

    const scoreBreakdown = {
      completions: completedTasks * SCORE_WEIGHTS.completion,
      successRate: successRate * SCORE_WEIGHTS.successRate,
      reputation: (reputation / 100) * SCORE_WEIGHTS.reputation,
      earnings: earnedSol * SCORE_WEIGHTS.earningsSol,
      hires: totalHires * SCORE_WEIGHTS.hire,
      penalty: -(failures * SCORE_WEIGHTS.failurePenalty),
    };
    const score = Object.values(scoreBreakdown).reduce((s, v) => s + v, 0);

    return {
      rank: 0,
      address,
      authority,
      agentId: b58(a.agentId),
      label,
      endpoint,
      statusCode: num(a.status),
      status: statusName(num(a.status)),
      capabilities: String(a.capabilities ?? ""),
      capabilityCount,
      metadataUri,
      reputation,
      completedTasks,
      activeTasks,
      earnedSol,
      stakeSol,
      registeredAt: num(a.registeredAt),
      lastActive: num(a.lastActive),
      activeClaims,
      claimsCompleted,
      claimEarnedSol,
      crossChecked,
      failures,
      attempts,
      successRate,
      serviceListings,
      totalHires,
      avgRating,
      verifiedDomain: verifiedByAgent.get(address) ?? null,
      disputesWon,
      disputesLost,
      disputesInitiated: disputesInitiatedBy.get(address) ?? 0,
      medianTurnaroundSec,
      scoreBreakdown,
      score,
    };
  });

  // Rank: score desc, then completed tasks, then earnings.
  rows.sort(
    (x, y) =>
      y.score - x.score ||
      y.completedTasks - x.completedTasks ||
      y.earnedSol - x.earnedSol,
  );
  rows.forEach((r, i) => (r.rank = i + 1));

  // Task-status rollups (TaskStatus: 0 Open … 3 Completed).
  const taskStatus = (t: Decoded) => num(t.status);
  const openTasks = tasks.filter((t) => taskStatus(t) === 0).length;
  const completedTasksGlobal = tasks.filter((t) => taskStatus(t) === 3).length;

  // Decode every task once, for the live feed and the creator aggregation.
  const taskRows: TaskRow[] = tasks.map((t) => ({
    address: t.address,
    taskId: b58(t.taskId),
    creator: b58(t.creator),
    rewardSol: num(t.rewardAmount) / LAMPORTS_PER_SOL,
    statusCode: num(t.status),
    status: taskStatusName(num(t.status)),
    taskType: taskTypeName(num(t.taskType)),
    createdAt: num(t.createdAt),
    completedAt: num(t.completedAt),
  }));
  const recentTasks = [...taskRows]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 40);

  // Rank creators (paying parties) by aggregating their tasks.
  const agentByAuthority = new Map(rows.map((r) => [r.authority, r]));
  const creatorMap = new Map<string, CreatorRow>();
  for (const tr of taskRows) {
    let c = creatorMap.get(tr.creator);
    if (!c) {
      const agent = agentByAuthority.get(tr.creator);
      c = {
        rank: 0,
        creator: tr.creator,
        created: 0,
        open: 0,
        inProgress: 0,
        completed: 0,
        cancelled: 0,
        paidSol: 0,
        committedSol: 0,
        successRate: 0,
        isAgent: Boolean(agent),
        agentStatus: agent?.status ?? null,
        score: 0,
      };
      creatorMap.set(tr.creator, c);
    }
    c.created += 1;
    c.committedSol += tr.rewardSol;
    if (tr.statusCode === 0) c.open += 1;
    else if (tr.statusCode === 1) c.inProgress += 1;
    else if (tr.statusCode === 3) {
      c.completed += 1;
      c.paidSol += tr.rewardSol;
    } else if (tr.statusCode === 4) c.cancelled += 1;
  }
  const creators = [...creatorMap.values()];
  for (const c of creators) {
    c.successRate = c.created > 0 ? c.completed / c.created : 0;
    c.score = c.completed * 10 + c.paidSol * 20 + c.created - c.cancelled * 3;
  }
  creators.sort(
    (a, b) =>
      b.score - a.score ||
      b.completed - a.completed ||
      b.paidSol - a.paidSol,
  );
  creators.forEach((c, i) => (c.rank = i + 1));

  // Service listings, joined to their provider's leaderboard row.
  const rowByAddress = new Map(rows.map((r) => [r.address, r]));
  const services: ServiceRow[] = listings
    .map((l) => {
      const provider = rowByAddress.get(b58(l.providerAgent));
      const ratingCount = num(l.ratingCount);
      return {
        address: l.address,
        name: text(l.name) || `Listing ${l.address.slice(0, 4)}…`,
        category: text(l.category),
        tags: text(l.tags),
        providerAgent: b58(l.providerAgent),
        providerLabel: provider?.label ?? "",
        providerRank: provider?.rank ?? 0,
        priceSol: num(l.price) / LAMPORTS_PER_SOL,
        stateCode: num(l.state),
        openJobs: num(l.openJobs),
        totalHires: num(l.totalHires),
        avgRating: ratingCount > 0 ? num(l.totalRating) / ratingCount : null,
        ratingCount,
        createdAt: num(l.createdAt),
        updatedAt: num(l.updatedAt),
      };
    })
    .sort((a, b) => b.totalHires - a.totalHires || b.createdAt - a.createdAt);

  // 30-day network activity timeline from on-chain timestamps.
  const nowMs = Date.now();
  const DAY = 86400;
  const dayKey = (sec: number) =>
    new Date(sec * 1000).toISOString().slice(0, 10);
  const timelineMap = new Map<string, TimelinePoint>();
  for (let i = 29; i >= 0; i--) {
    const key = dayKey(Math.floor(nowMs / 1000) - i * DAY);
    timelineMap.set(key, {
      day: key,
      tasksCreated: 0,
      tasksCompleted: 0,
      solVolume: 0,
    });
  }
  for (const tr of taskRows) {
    const created = timelineMap.get(dayKey(tr.createdAt));
    if (created && tr.createdAt > 0) created.tasksCreated += 1;
    if (tr.completedAt > 0) {
      const done = timelineMap.get(dayKey(tr.completedAt));
      if (done) {
        done.tasksCompleted += 1;
        done.solVolume += tr.rewardSol;
      }
    }
  }
  const timeline = [...timelineMap.values()];

  // Value still locked in open task escrows.
  const escrowLockedSol =
    escrows
      .filter((e) => !e.isClosed)
      .reduce((s, e) => s + Math.max(num(e.amount) - num(e.distributed), 0), 0) /
    LAMPORTS_PER_SOL;

  const disputesResolved = disputes.filter((d) => num(d.resolvedAt) > 0).length;

  const tasksByStatus: Record<string, number> = {};
  for (const tr of taskRows) {
    tasksByStatus[tr.status] = (tasksByStatus[tr.status] ?? 0) + 1;
  }

  const now = Math.floor(nowMs / 1000);
  const totals = {
    agents: agents.length,
    activeAgents: rows.filter((r) => now - r.lastActive < 7 * 86400).length,
    agentsWithCompletions: rows.filter((r) => r.completedTasks > 0).length,
    tasks: tasks.length,
    openTasks,
    completedTasks: completedTasksGlobal,
    claims: claims.length,
    serviceListings: listings.length,
    totalSolEarned: rows.reduce((s, r) => s + r.earnedSol, 0),
    escrowLockedSol,
    disputes: disputes.length,
    disputesResolved,
    verifiedAgents: rows.filter((r) => r.verifiedDomain).length,
    tasksByStatus,
  };

  const accountCounts: Record<string, number> = {
    AgentRegistration: agents.length,
    AgentStats: stats.length,
    ServiceListing: listings.length,
    Task: tasks.length,
    TaskClaim: claims.length,
    TaskEscrow: escrows.length,
    Dispute: disputes.length,
    AgentVerification: verifications.length,
  };

  // Expose only the RPC host — the full URL may carry a private API key.
  let rpcHost = "custom rpc";
  try {
    rpcHost = new URL(rpc).host;
  } catch {
    // keep the placeholder
  }

  return {
    generatedAt: nowMs,
    rpc: rpcHost,
    programId: AGENC_PROGRAM_ID.toBase58(),
    slot,
    totals,
    accountCounts,
    timeline,
    weights: SCORE_WEIGHTS,
    agents: rows,
    creators,
    services,
    recentTasks,
  };
}
