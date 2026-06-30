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
  SERVICE_LISTING_DISCRIMINATOR,
  TASK_DISCRIMINATOR,
  TASK_CLAIM_DISCRIMINATOR,
  AgentStatus,
  getAgentRegistrationDecoder,
  getAgentStatsDecoder,
  getServiceListingDecoder,
  getTaskDecoder,
  getTaskClaimDecoder,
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
  failures: number;
  attempts: number;
  successRate: number; // 0..1
  serviceListings: number;
  totalHires: number;
  avgRating: number | null; // 0..5 (or null if unrated)
  // scoring
  scoreBreakdown: Record<string, number>;
  score: number;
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
  };
  weights: typeof SCORE_WEIGHTS;
  agents: AgentRow[];
}

// ---------------------------------------------------------------------------
// Raw account fetching + decoding
// ---------------------------------------------------------------------------

type Decoded = Record<string, unknown> & { address: string };

async function fetchDecoded(
  conn: Connection,
  discriminator: ArrayLike<number> & Iterable<number>,
  makeDecoder: () => { decode: (b: Uint8Array) => Record<string, unknown> },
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

      const [agents, stats, listings, tasks, claims, slot] = await Promise.all([
        fetchDecoded(conn, AGENT_REGISTRATION_DISCRIMINATOR, getAgentRegistrationDecoder),
        fetchDecoded(conn, AGENT_STATS_DISCRIMINATOR, getAgentStatsDecoder),
        fetchDecoded(conn, SERVICE_LISTING_DISCRIMINATOR, getServiceListingDecoder),
        fetchDecoded(conn, TASK_DISCRIMINATOR, getTaskDecoder),
        fetchDecoded(conn, TASK_CLAIM_DISCRIMINATOR, getTaskClaimDecoder),
        conn.getSlot("confirmed").catch(() => 0),
      ]);

      return assemble(rpc, slot, agents, stats, listings, tasks, claims);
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

function assemble(
  rpc: string,
  slot: number,
  agents: Decoded[],
  stats: Decoded[],
  listings: Decoded[],
  tasks: Decoded[],
  claims: Decoded[],
): LeaderboardData {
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

  const rows: AgentRow[] = agents.map((a) => {
    const address = a.address;
    const authority = b58(a.authority);
    const completedTasks = num(a.tasksCompleted);
    const activeTasks = num(a.activeTasks);
    const reputation = num(a.reputation);
    const earnedSol = num(a.totalEarned) / LAMPORTS_PER_SOL;
    const stakeSol = num(a.stake) / LAMPORTS_PER_SOL;
    const endpoint = text(a.endpoint);
    const metadataUri = text(a.metadataUri);
    const capabilityCount = popcount(a.capabilities);

    const st = statsByAgent.get(address);
    const rejected = num(st?.tasksRejected);
    const disputesLost = num(st?.disputesLost);
    const claimsExpired = num(st?.claimsExpired);
    const cancelled = num(st?.totalCancelled);
    const failures = rejected + disputesLost + claimsExpired + cancelled;

    const myClaims = claimsByWorker.get(address) ?? [];
    const activeClaims = myClaims.filter(
      (c) => !c.isCompleted && num(c.completedAt) === 0,
    ).length;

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
      failures,
      attempts,
      successRate,
      serviceListings,
      totalHires,
      avgRating,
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

  const now = Math.floor(Date.now() / 1000);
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
  };

  return {
    generatedAt: Date.now(),
    rpc,
    programId: AGENC_PROGRAM_ID.toBase58(),
    slot,
    totals,
    weights: SCORE_WEIGHTS,
    agents: rows,
  };
}
