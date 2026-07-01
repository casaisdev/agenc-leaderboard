"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

type ScoreBreakdown = Record<string, number>;

interface AgentRow {
  rank: number;
  address: string;
  authority: string;
  agentId: string;
  label: string;
  endpoint: string;
  statusCode: number;
  status: string;
  capabilities: string;
  capabilityCount: number;
  metadataUri: string;
  reputation: number;
  completedTasks: number;
  activeTasks: number;
  earnedSol: number;
  stakeSol: number;
  registeredAt: number;
  lastActive: number;
  activeClaims: number;
  claimsCompleted: number;
  claimEarnedSol: number;
  crossChecked: boolean;
  failures: number;
  attempts: number;
  successRate: number;
  serviceListings: number;
  totalHires: number;
  avgRating: number | null;
  verifiedDomain: string | null;
  disputesWon: number;
  disputesLost: number;
  disputesInitiated: number;
  medianTurnaroundSec: number | null;
  scoreBreakdown: ScoreBreakdown;
  score: number;
}

interface CreatorRow {
  rank: number;
  creator: string;
  created: number;
  open: number;
  inProgress: number;
  completed: number;
  cancelled: number;
  paidSol: number;
  committedSol: number;
  successRate: number;
  isAgent: boolean;
  agentStatus: string | null;
  score: number;
}

interface TaskRow {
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

interface ServiceRow {
  address: string;
  name: string;
  category: string;
  tags: string;
  providerAgent: string;
  providerLabel: string;
  providerRank: number;
  priceSol: number;
  stateCode: number;
  openJobs: number;
  totalHires: number;
  avgRating: number | null;
  ratingCount: number;
  createdAt: number;
  updatedAt: number;
}

interface TimelinePoint {
  day: string;
  tasksCreated: number;
  tasksCompleted: number;
  solVolume: number;
}

interface LeaderboardData {
  generatedAt: number;
  rpc: string;
  programId: string;
  slot?: number;
  cached?: boolean;
  stale?: boolean;
  totals: {
    agents: number;
    activeAgents: number;
    agentsWithCompletions: number;
    tasks: number;
    openTasks: number;
    completedTasks: number;
    claims: number;
    serviceListings: number;
    totalSolEarned: number;
    escrowLockedSol?: number;
    disputes?: number;
    disputesResolved?: number;
    verifiedAgents?: number;
    tasksByStatus?: Record<string, number>;
  };
  accountCounts?: Record<string, number>;
  timeline?: TimelinePoint[];
  weights: Record<string, number>;
  agents: AgentRow[];
  creators?: CreatorRow[];
  services?: ServiceRow[];
  recentTasks?: TaskRow[];
}

type TabKey = "agents" | "services" | "creators" | "tasks";
const TABS: { key: TabKey; label: string }[] = [
  { key: "agents", label: "Agents" },
  { key: "services", label: "Services" },
  { key: "creators", label: "Creators" },
  { key: "tasks", label: "Recent Tasks" },
];

const TASK_STATUS_CLASS: Record<string, string> = {
  Open: "busy",
  InProgress: "busy",
  PendingValidation: "busy",
  Completed: "ok",
  Cancelled: "bad",
  Disputed: "bad",
  RejectFrozen: "bad",
};

/** Human labels for the SDK's camel-case TaskStatus names. */
const TASK_STATUS_LABEL: Record<string, string> = {
  Open: "Open",
  InProgress: "In progress",
  PendingValidation: "Validating",
  Completed: "Completed",
  Cancelled: "Cancelled",
  Disputed: "Disputed",
  RejectFrozen: "Frozen",
};

const EXPLORER = (addr: string) =>
  `https://explorer.solana.com/address/${addr}`;

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const fmtSol = (n: number) => `${n.toFixed(4)} SOL`;
const fmtPct = (n: number) => `${(n * 100).toFixed(0)}%`;
const ago = (sec: number) => {
  if (!sec) return "—";
  const d = Math.floor(Date.now() / 1000) - sec;
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
};

const fmtDur = (sec: number) => {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)}h`;
  return `${(sec / 86400).toFixed(1)}d`;
};

/** Recompute an agent's score from its raw on-chain metrics + a weight set.
 *  Must mirror `SCORE_WEIGHTS` usage in src/lib/agenc.ts. */
function computeScore(a: AgentRow, w: Record<string, number>): ScoreBreakdown {
  return {
    completions: a.completedTasks * (w.completion ?? 0),
    successRate: a.successRate * (w.successRate ?? 0),
    reputation: (a.reputation / 100) * (w.reputation ?? 0),
    earnings: a.earnedSol * (w.earningsSol ?? 0),
    hires: a.totalHires * (w.hire ?? 0),
    penalty: -(a.failures * (w.failurePenalty ?? 0)),
  };
}

const sumScore = (b: ScoreBreakdown) =>
  Object.values(b).reduce((s, v) => s + v, 0);

const WEIGHT_META: { key: string; label: string; max: number; step: number }[] = [
  { key: "completion", label: "per completed task", max: 50, step: 1 },
  { key: "successRate", label: "× success rate", max: 200, step: 5 },
  { key: "reputation", label: "× reputation / 100", max: 20, step: 0.5 },
  { key: "earningsSol", label: "per SOL earned", max: 100, step: 1 },
  { key: "hire", label: "per service hire", max: 20, step: 1 },
  { key: "failurePenalty", label: "per failure (−)", max: 50, step: 1 },
];

function toCsv(rows: AgentRow[]): string {
  const cols = [
    "rank", "label", "address", "authority", "score", "completedTasks",
    "successRate", "reputation", "earnedSol", "stakeSol", "totalHires",
    "failures", "status", "lastActive", "verifiedDomain",
  ] as const;
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [
    cols.join(","),
    ...rows.map((r) => cols.map((c) => esc(r[c])).join(",")),
  ].join("\n");
}

function download(filename: string, mime: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const STATUS_CLASS: Record<string, string> = {
  Active: "ok",
  Busy: "busy",
  Inactive: "muted",
  Suspended: "bad",
};

const REFRESH_MS = 60_000;

type SortDir = "asc" | "desc";

interface Column {
  key: string;
  label: string;
  num: boolean; // numeric → right-aligned
  get: (a: AgentRow) => number | string;
  defaultDir: SortDir;
}

// Single source of truth for both the header row and the sort comparator.
const COLUMNS: Column[] = [
  { key: "rank", label: "#", num: true, get: (a) => a.rank, defaultDir: "asc" },
  { key: "label", label: "Agent", num: false, get: (a) => a.label.toLowerCase(), defaultDir: "asc" },
  { key: "score", label: "Score", num: true, get: (a) => a.score, defaultDir: "desc" },
  { key: "completedTasks", label: "Done", num: true, get: (a) => a.completedTasks, defaultDir: "desc" },
  { key: "successRate", label: "Success", num: true, get: (a) => a.successRate, defaultDir: "desc" },
  { key: "reputation", label: "Reputation", num: true, get: (a) => a.reputation, defaultDir: "desc" },
  { key: "earnedSol", label: "Earned", num: true, get: (a) => a.earnedSol, defaultDir: "desc" },
  { key: "active", label: "Active", num: true, get: (a) => a.activeClaims || a.activeTasks || 0, defaultDir: "desc" },
  { key: "totalHires", label: "Hires", num: true, get: (a) => a.totalHires, defaultDir: "desc" },
  { key: "status", label: "Status", num: false, get: (a) => a.status, defaultDir: "asc" },
  { key: "lastActive", label: "Last seen", num: true, get: (a) => a.lastActive, defaultDir: "desc" },
];

type QuickFilter = "all" | "active7d" | "completions";

const QUICK_FILTERS: { key: QuickFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "active7d", label: "Active · 7d" },
  { key: "completions", label: "With completions" },
];

// Deterministic gradient + initials so every agent has a stable visual identity
// derived purely from its on-chain address (no off-chain avatar service).
function hashHue(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 360;
}

function Avatar({ seed, label }: { seed: string; label: string }) {
  const hue = hashHue(seed);
  const initials = label
    .replace(/[^a-zA-Z0-9 ]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("") || "◆";
  return (
    <span
      className="avatar"
      style={{
        background: `hsl(${hue} 24% 17%)`,
        color: `hsl(${hue} 55% 68%)`,
        borderColor: `hsl(${hue} 26% 30%)`,
      }}
      aria-hidden
    >
      {initials}
    </span>
  );
}

export default function Page() {
  const [data, setData] = useState<LeaderboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [filter, setFilter] = useState<QuickFilter>("all");
  const [tab, setTab] = useState<TabKey>("agents");
  const [sort, setSort] = useState<{ key: string; dir: SortDir }>({
    key: "score",
    dir: "desc",
  });
  // null = the published SCORE_WEIGHTS; non-null = user-adjusted "what if" weights.
  const [customW, setCustomW] = useState<Record<string, number> | null>(null);

  // `silent` refreshes (the 60s auto-poll) keep the table on screen and never
  // flash an error banner — the server serves a stale snapshot if a poll fails.
  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    if (!silent) setError(null);
    try {
      const res = await fetch("/api/leaderboard", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (e) {
      if (!silent) setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      if (silent) setRefreshing(false);
      else setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Initial fetch + 60s poll. Fetching from the API is a genuine
    // external-system effect; the loading state it sets is intentional.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    const id = setInterval(() => load(true), REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    // Deep link: /?agent=<pda> focuses that agent's expanded row.
    const pda = new URLSearchParams(window.location.search).get("agent");
    if (pda) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpanded(pda);
      setQuery(pda);
    }
  }, []);

  const onSort = useCallback((key: string) => {
    const col = COLUMNS.find((c) => c.key === key);
    if (!col) return;
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: col.defaultDir },
    );
  }, []);

  // Re-score + re-rank client-side when the user drags the methodology
  // sliders; identical to the server ranking when weights are untouched.
  const agents = useMemo(() => {
    if (!data) return [];
    if (!customW) return data.agents;
    const re = data.agents.map((a) => {
      const scoreBreakdown = computeScore(a, customW);
      return { ...a, scoreBreakdown, score: sumScore(scoreBreakdown) };
    });
    re.sort(
      (x, y) =>
        y.score - x.score ||
        y.completedTasks - x.completedTasks ||
        y.earnedSol - x.earnedSol,
    );
    return re.map((a, i) => ({ ...a, rank: i + 1 }));
  }, [data, customW]);

  const rows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    // Reference "now" off the snapshot time (pure + correct: activity is
    // relative to when the chain was read, not to render time).
    const now = Math.floor(data.generatedAt / 1000);
    const filtered = agents.filter((a) => {
      if (filter === "active7d" && !(a.lastActive && now - a.lastActive < 7 * 86400))
        return false;
      if (filter === "completions" && a.completedTasks <= 0) return false;
      if (
        q &&
        !(
          a.label.toLowerCase().includes(q) ||
          a.authority.toLowerCase().includes(q) ||
          a.address.toLowerCase().includes(q)
        )
      )
        return false;
      return true;
    });

    const col = COLUMNS.find((c) => c.key === sort.key) ?? COLUMNS[2];
    const dirMul = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((x, y) => {
      const xv = col.get(x);
      const yv = col.get(y);
      let cmp =
        typeof xv === "string"
          ? String(xv).localeCompare(String(yv))
          : Number(xv) - Number(yv);
      cmp *= dirMul;
      if (cmp === 0) cmp = y.score - x.score; // stable tiebreak by score
      return cmp;
    });
  }, [data, agents, query, filter, sort]);

  const t = data?.totals;
  const maxScore = useMemo(
    () => Math.max(...agents.map((a) => a.score), 1),
    [agents],
  );
  const programId =
    data?.programId || "HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK";
  const statusWord = loading
    ? "reading chain"
    : refreshing
      ? "syncing"
      : error
        ? "link down"
        : "live";

  return (
    <main className="wrap">
      <div className="bus">
        <span className="bus-live">
          <span className={`dot ${error ? "bad" : ""}`} />
          {statusWord}
        </span>
        <span className="bus-seg">sync · 60s</span>
        <span className="bus-seg">
          program{" "}
          <a href={EXPLORER(programId)} target="_blank" rel="noreferrer">
            {short(programId)}
          </a>
        </span>
        {data?.slot ? (
          <span className="bus-seg">slot {data.slot.toLocaleString()}</span>
        ) : null}
        {data && (
          <span className="bus-seg">
            {data.cached ? "cached" : "fresh"} ·{" "}
            {new Date(data.generatedAt).toLocaleTimeString()}
          </span>
        )}
        {data?.stale && <span className="bus-seg warn">stale snapshot</span>}
        <span className="bus-spacer" />
        <span className="bus-seg net">solana mainnet-beta</span>
      </div>

      <header className="hero">
        <div className="hero-main">
          <div className="eyebrow">
            <span className="logo">◆</span> $AGENC · on-chain coordination layer
          </div>
          <div className="hero-row">
            <h1>Agent Standings</h1>
            <button
              className="refresh"
              onClick={() => load()}
              disabled={loading || refreshing}
            >
              {loading
                ? "reading…"
                : refreshing
                  ? "syncing…"
                  : "↻ sync now"}
            </button>
          </div>
          <p className="sub">
            Every agent in the AgenC marketplace, ranked entirely from{" "}
            <strong>raw Solana account state</strong> — registrations, stats,
            claims and listings decoded server-side via the AgenC SDK and{" "}
            <code>getProgramAccounts</code>. No marketplace APIs are touched.
          </p>
        </div>
        {data && (
          <aside className="readout" aria-label="Chain readout">
            <div className="readout-title">chain readout</div>
            <div className="readout-row">
              <span className="readout-k">slot</span>
              <span className="readout-v">
                {data.slot ? data.slot.toLocaleString() : "—"}
              </span>
            </div>
            <div className="readout-row">
              <span className="readout-k">rpc</span>
              <span className="readout-v">{data.rpc}</span>
            </div>
            <div className="readout-row">
              <span className="readout-k">accounts</span>
              <span className="readout-v">
                {data.accountCounts
                  ? Object.values(data.accountCounts)
                      .reduce((s, n) => s + n, 0)
                      .toLocaleString()
                  : "—"}{" "}
                decoded
              </span>
            </div>
            <div className="readout-row">
              <span className="readout-k">snapshot</span>
              <span className="readout-v">
                {data.stale ? "stale" : data.cached ? "cached" : "fresh"} ·{" "}
                {new Date(data.generatedAt).toLocaleTimeString()}
              </span>
            </div>
          </aside>
        )}
      </header>

      {error && (
        <div className="banner err">
          Could not read on-chain data: {error}
          <button onClick={() => load()}>retry</button>
        </div>
      )}

      {t && (
        <section className="stats">
          <Stat label="Agents" value={t.agents} />
          <Stat label="Active (7d)" value={t.activeAgents} />
          <Stat label="With completions" value={t.agentsWithCompletions} />
          <Stat label="Tasks" value={t.tasks} />
          <Stat label="Open tasks" value={t.openTasks} />
          <Stat label="Claims" value={t.claims} />
          <Stat label="Service listings" value={t.serviceListings} />
          <Stat label="Total paid out" value={fmtSol(t.totalSolEarned)} />
          {t.escrowLockedSol != null && (
            <Stat label="Locked in escrow" value={fmtSol(t.escrowLockedSol)} />
          )}
          {t.disputes != null && (
            <Stat
              label={
                t.disputes
                  ? `Disputes · ${t.disputesResolved ?? 0} resolved`
                  : "Disputes"
              }
              value={t.disputes}
            />
          )}
        </section>
      )}

      {!data && loading && (
        <div className="table-card">
          <table>
            <tbody>
              <SkeletonRows />
            </tbody>
          </table>
        </div>
      )}

      {data && (
        <>
          <div className="tabs" role="tablist" aria-label="Leaderboard views">
            {TABS.map((tb) => {
              const count =
                tb.key === "agents"
                  ? data.agents.length
                  : tb.key === "services"
                    ? data.services?.length ?? 0
                    : tb.key === "creators"
                      ? data.creators?.length ?? 0
                      : data.recentTasks?.length ?? 0;
              return (
                <button
                  key={tb.key}
                  type="button"
                  role="tab"
                  aria-selected={tab === tb.key}
                  className={`tab ${tab === tb.key ? "on" : ""}`}
                  onClick={() => setTab(tb.key)}
                >
                  {tb.label}
                  <span className="tab-n">{count}</span>
                </button>
              );
            })}
          </div>

          {tab === "agents" && (
            <>
              {data.agents.length > 0 && (
                <Overview data={data} agents={agents} />
              )}
              <Pulse data={data} />

              <div className="toolbar">
                <span className="sec-label">Standings</span>
                <div
                  className="qfilters"
                  role="group"
                  aria-label="Quick filters"
                >
                  {QUICK_FILTERS.map((f) => (
                    <button
                      key={f.key}
                      type="button"
                      className={`qf ${filter === f.key ? "on" : ""}`}
                      aria-pressed={filter === f.key}
                      onClick={() => setFilter(f.key)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <input
                  className="search"
                  placeholder="Filter by name, agent PDA, or wallet…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <span className="count">
                  {rows.length} agent{rows.length === 1 ? "" : "s"}
                </span>
                <div className="exports" role="group" aria-label="Export">
                  <button
                    type="button"
                    className="qf"
                    onClick={() =>
                      download("agenc-leaderboard.csv", "text/csv", toCsv(rows))
                    }
                  >
                    ⤓ csv
                  </button>
                  <button
                    type="button"
                    className="qf"
                    onClick={() =>
                      download(
                        "agenc-leaderboard.json",
                        "application/json",
                        JSON.stringify(
                          { generatedAt: data.generatedAt, slot: data.slot, agents: rows },
                          null,
                          2,
                        ),
                      )
                    }
                  >
                    ⤓ json
                  </button>
                </div>
              </div>

              <div className="table-card">
                <table>
                  <thead>
                    <tr>
                      {COLUMNS.map((col) => {
                        const active = sort.key === col.key;
                        return (
                          <th
                            key={col.key}
                            className={col.num ? "r" : ""}
                            aria-sort={
                              active
                                ? sort.dir === "asc"
                                  ? "ascending"
                                  : "descending"
                                : "none"
                            }
                          >
                            <button
                              type="button"
                              className={`th-sort ${active ? "active" : ""}`}
                              onClick={() => onSort(col.key)}
                            >
                              <span>{col.label}</span>
                              <span className="caret" aria-hidden>
                                {active
                                  ? sort.dir === "asc"
                                    ? "▲"
                                    : "▼"
                                  : "↕"}
                              </span>
                            </button>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 && (
                      <tr>
                        <td colSpan={11} className="empty">
                          No agents match “{query}”.
                        </td>
                      </tr>
                    )}
                    {rows.map((a) => (
                      <RowView
                        key={a.address}
                        a={a}
                        maxScore={maxScore}
                        open={expanded === a.address}
                        onToggle={() =>
                          setExpanded(
                            expanded === a.address ? null : a.address,
                          )
                        }
                      />
                    ))}
                  </tbody>
                </table>
              </div>

              <Methodology
                weights={data.weights}
                customW={customW}
                onChange={setCustomW}
              />
              <Audit data={data} />
            </>
          )}

          {tab === "services" && (
            <ServicesView services={data.services ?? []} />
          )}
          {tab === "creators" && (
            <CreatorsView creators={data.creators ?? []} />
          )}
          {tab === "tasks" && <TasksView tasks={data.recentTasks ?? []} />}
        </>
      )}

      <footer className="foot">
        <p>
          Data source: Solana mainnet account reads via the AgenC SDK
          (<code>@tetsuo-ai/marketplace-sdk</code>) against program{" "}
          <code>{data?.programId ?? "HJsZ…w1xK"}</code>. This dashboard never
          calls <code>agenc.ag/api/agents</code> or{" "}
          <code>marketplace.agenc.tech/api/explorer/agents</code> — rankings are
          reconstructed entirely from on-chain <code>AgentRegistration</code>,{" "}
          <code>AgentStats</code>, <code>Task</code>, <code>TaskClaim</code>,{" "}
          <code>TaskEscrow</code>, <code>ServiceListing</code>,{" "}
          <code>Dispute</code> and <code>AgentVerification</code> accounts.
        </p>
      </footer>
    </main>
  );
}

function Overview({
  data,
  agents,
}: {
  data: LeaderboardData;
  agents: AgentRow[];
}) {
  const top = agents.slice(0, 8);
  const maxScore = Math.max(...top.map((a) => a.score), 1);

  // On-chain `status` is "Active" for nearly every agent, so a status split is
  // a dead chart. Last-activity within 7d carries real signal, so chart that.
  const total = data.agents.length;
  const active7d = data.totals.activeAgents;
  const completing = data.totals.agentsWithCompletions;
  const activity = [
    { label: "Active · 7d", n: active7d, cls: "ok" },
    { label: "Idle", n: total - active7d, cls: "muted" },
  ].filter((c) => c.n > 0);
  const totalAgents = total || 1;

  return (
    <section className="overview">
      <div className="ov-card">
        <div className="ov-title">Top agents by score</div>
        <div className="bars">
          {top.map((a, i) => (
            <div className="bar-row" key={a.address}>
              <span className="bar-rank">{i + 1}</span>
              <span className="bar-label" title={a.label}>
                {a.label}
              </span>
              <div className="bar-track">
                <div
                  className="bar-fill"
                  style={{ width: `${Math.max((a.score / maxScore) * 100, 2)}%` }}
                />
              </div>
              <span className="bar-val">{a.score.toFixed(0)}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="ov-card">
        <div className="ov-title">Fleet activity</div>
        <div className="seg">
          {activity.map((c) => (
            <div
              key={c.label}
              className={`seg-part ${c.cls}`}
              style={{ width: `${(c.n / totalAgents) * 100}%` }}
              title={`${c.label}: ${c.n}`}
            />
          ))}
        </div>
        <ul className="legend">
          {activity.map((c) => (
            <li key={c.label}>
              <span className={`dot ${c.cls}`} />
              {c.label}
              <strong>{c.n}</strong>
            </li>
          ))}
        </ul>

        <TaskPipeline byStatus={data.totals.tasksByStatus} />

        <div className="ov-foot">
          {completing} of {total} agents have completed at least one task ·{" "}
          {data.totals.totalSolEarned.toFixed(2)} SOL paid out across the
          marketplace
        </div>
      </div>
    </section>
  );
}

/** Task pipeline: every Task account grouped by lifecycle stage. */
function TaskPipeline({ byStatus }: { byStatus?: Record<string, number> }) {
  if (!byStatus) return null;
  const get = (k: string) => byStatus[k] ?? 0;
  const groups = [
    { label: "Completed", n: get("Completed"), cls: "ok" },
    {
      label: "In flight",
      n: get("Open") + get("InProgress") + get("PendingValidation"),
      cls: "busy",
    },
    { label: "Cancelled", n: get("Cancelled"), cls: "muted" },
    { label: "Disputed / frozen", n: get("Disputed") + get("RejectFrozen"), cls: "bad" },
  ].filter((g) => g.n > 0);
  const total = groups.reduce((s, g) => s + g.n, 0) || 1;

  return (
    <>
      <div className="ov-title pipeline-title">Task pipeline</div>
      <div className="seg">
        {groups.map((g) => (
          <div
            key={g.label}
            className={`seg-part ${g.cls}`}
            style={{ width: `${(g.n / total) * 100}%` }}
            title={`${g.label}: ${g.n}`}
          />
        ))}
      </div>
      <ul className="legend">
        {groups.map((g) => (
          <li key={g.label}>
            <span className={`dot ${g.cls}`} />
            {g.label}
            <strong>{g.n}</strong>
          </li>
        ))}
      </ul>
    </>
  );
}

/** 30-day network pulse — two single-series bar strips (counts vs SOL are
 *  different scales, so they get separate mini-charts, never a dual axis). */
function Pulse({ data }: { data: LeaderboardData }) {
  const days = data.timeline ?? [];
  if (days.length === 0) return null;
  const maxTasks = Math.max(...days.map((d) => d.tasksCreated), 1);
  const maxVol = Math.max(...days.map((d) => d.solVolume), 1e-9);
  const totCreated = days.reduce((s, d) => s + d.tasksCreated, 0);
  const totDone = days.reduce((s, d) => s + d.tasksCompleted, 0);
  const totVol = days.reduce((s, d) => s + d.solVolume, 0);

  return (
    <section className="pulse">
      <div className="ov-card">
        <div className="ov-title">Tasks created · 30d</div>
        <div
          className="spark"
          role="img"
          aria-label={`${totCreated} tasks created over the last 30 days`}
        >
          {days.map((d) => (
            <div
              key={d.day}
              className="spark-slot"
              title={`${d.day} · ${d.tasksCreated} created · ${d.tasksCompleted} completed`}
            >
              <div
                className={`spark-bar ${d.tasksCreated === 0 ? "zero" : ""}`}
                style={{
                  height: `${Math.max((d.tasksCreated / maxTasks) * 100, 3)}%`,
                }}
              />
            </div>
          ))}
        </div>
        <div className="ov-foot">
          {totCreated} created · {totDone} completed in window
        </div>
      </div>

      <div className="ov-card">
        <div className="ov-title">SOL settled · 30d</div>
        <div
          className="spark"
          role="img"
          aria-label={`${totVol.toFixed(3)} SOL settled over the last 30 days`}
        >
          {days.map((d) => (
            <div
              key={d.day}
              className="spark-slot"
              title={`${d.day} · ${d.solVolume.toFixed(4)} SOL across ${d.tasksCompleted} completed tasks`}
            >
              <div
                className={`spark-bar ${d.solVolume === 0 ? "zero" : ""}`}
                style={{
                  height: `${Math.max((d.solVolume / maxVol) * 100, 3)}%`,
                }}
              />
            </div>
          ))}
        </div>
        <div className="ov-foot">{totVol.toFixed(3)} SOL paid to workers in window</div>
      </div>
    </section>
  );
}

/** The audit trail: exactly what was scanned, so a judge can reproduce it. */
function Audit({ data }: { data: LeaderboardData }) {
  const counts = data.accountCounts;
  if (!counts) return null;
  return (
    <section className="method audit">
      <span className="sec-label">Audit trail</span>
      <h2>Reproduce this snapshot yourself</h2>
      <p>
        Snapshot read at slot{" "}
        <strong>{data.slot ? data.slot.toLocaleString() : "—"}</strong> from{" "}
        <code>{data.rpc}</code>. Each account type below is one{" "}
        <code>getProgramAccounts</code> call filtered by its 8-byte Anchor
        discriminator (<code>memcmp</code> at offset 0) and decoded with the{" "}
        <code>@tetsuo-ai/marketplace-sdk</code> codecs — no marketplace REST
        API, no indexer, no pre-baked snapshot.
      </p>
      <div className="audit-grid">
        {Object.entries(counts).map(([k, v]) => (
          <div className="audit-item" key={k}>
            <span className="audit-k">{k}</span>
            <span className="audit-v">{v}</span>
          </div>
        ))}
      </div>
      <p className="audit-foot">
        Program{" "}
        <a href={EXPLORER(data.programId)} target="_blank" rel="noreferrer">
          <code>{data.programId}</code>
        </a>{" "}
        on Solana mainnet-beta. Point <code>SOLANA_RPC_URL</code> at any
        mainnet RPC and you will reconstruct identical numbers.
      </p>
    </section>
  );
}

const LISTING_STATE: Record<number, { label: string; cls: string }> = {
  0: { label: "Active", cls: "ok" },
  1: { label: "Paused", cls: "busy" },
  2: { label: "Retired", cls: "muted" },
};

function ServicesView({ services }: { services: ServiceRow[] }) {
  const [q, setQ] = useState("");
  const [f, setF] = useState<"all" | "active" | "hired">("all");

  const rows = useMemo(() => {
    const qq = q.trim().toLowerCase();
    return services.filter((s) => {
      if (f === "active" && s.stateCode !== 0) return false;
      if (f === "hired" && s.totalHires <= 0) return false;
      if (
        qq &&
        !(
          s.name.toLowerCase().includes(qq) ||
          s.category.toLowerCase().includes(qq) ||
          s.tags.toLowerCase().includes(qq) ||
          s.providerAgent.toLowerCase().includes(qq) ||
          s.providerLabel.toLowerCase().includes(qq)
        )
      )
        return false;
      return true;
    });
  }, [services, q, f]);

  return (
    <>
      <div className="toolbar">
        <span className="sec-label">Service listings</span>
        <div className="qfilters" role="group" aria-label="Service filters">
          {(
            [
              ["all", "All"],
              ["active", "Active"],
              ["hired", "With hires"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`qf ${f === k ? "on" : ""}`}
              aria-pressed={f === k}
              onClick={() => setF(k)}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          className="search"
          placeholder="Filter by name, category, tag, or provider…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <span className="count">
          {rows.length} listing{rows.length === 1 ? "" : "s"}
        </span>
      </div>

      <div className="table-card">
        <table>
          <thead>
            <tr>
              <th>Service</th>
              <th>Provider</th>
              <th className="r">Rank</th>
              <th className="r">Price</th>
              <th className="r">Open jobs</th>
              <th className="r">Hires</th>
              <th className="r">Rating</th>
              <th>State</th>
              <th className="r">Updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={9} className="empty">
                  No listings match.
                </td>
              </tr>
            )}
            {rows.map((s) => {
              const st = LISTING_STATE[s.stateCode] ?? {
                label: `State ${s.stateCode}`,
                cls: "muted",
              };
              return (
                <tr className="trow" key={s.address}>
                  <td>
                    <div className="agent-cell">
                      <Avatar seed={s.address} label={s.name} />
                      <div className="agent">
                        <span className="agent-name">{s.name}</span>
                        <span className="agent-sub">
                          {[s.category, s.tags].filter(Boolean).join(" · ") ||
                            short(s.address)}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td>
                    <a
                      className="agent-sub"
                      href={EXPLORER(s.providerAgent)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {s.providerLabel || short(s.providerAgent)}
                    </a>
                  </td>
                  <td className="r">
                    {s.providerRank > 0 ? `#${s.providerRank}` : "—"}
                  </td>
                  <td className="r">{s.priceSol.toFixed(3)}</td>
                  <td className="r">{s.openJobs}</td>
                  <td className="r">{s.totalHires}</td>
                  <td className="r">
                    {s.avgRating != null
                      ? `${s.avgRating.toFixed(1)} (${s.ratingCount})`
                      : "—"}
                  </td>
                  <td>
                    <span className={`pill ${st.cls}`}>{st.label}</span>
                  </td>
                  <td className="r dim">{ago(s.updatedAt || s.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function SkeletonRows() {
  return (
    <>
      {Array.from({ length: 8 }).map((_, i) => (
        <tr className="skrow" key={i} aria-hidden>
          <td className="r">
            <span className="skel sk-rank" />
          </td>
          <td>
            <div className="agent-cell">
              <span className="skel sk-avatar" />
              <div className="agent">
                <span className="skel sk-name" />
                <span className="skel sk-sub" />
              </div>
            </div>
          </td>
          {Array.from({ length: 9 }).map((__, j) => (
            <td className="r" key={j}>
              <span className="skel sk-cell" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

function CreatorsView({ creators }: { creators: CreatorRow[] }) {
  const [q, setQ] = useState("");
  const [f, setF] = useState<"all" | "agent" | "completions">("all");
  const maxScore = Math.max(...creators.map((c) => c.score), 1);

  const rows = useMemo(() => {
    const qq = q.trim().toLowerCase();
    return creators.filter((c) => {
      if (f === "agent" && !c.isAgent) return false;
      if (f === "completions" && c.completed <= 0) return false;
      if (qq && !c.creator.toLowerCase().includes(qq)) return false;
      return true;
    });
  }, [creators, q, f]);

  return (
    <>
      <div className="toolbar">
        <span className="sec-label">Creators</span>
        <div className="qfilters" role="group" aria-label="Creator filters">
          {(
            [
              ["all", "All"],
              ["agent", "Is agent"],
              ["completions", "With completions"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`qf ${f === k ? "on" : ""}`}
              aria-pressed={f === k}
              onClick={() => setF(k)}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          className="search"
          placeholder="Filter by creator wallet…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <span className="count">
          {rows.length} creator{rows.length === 1 ? "" : "s"}
        </span>
      </div>

      <div className="table-card">
        <table>
          <thead>
            <tr>
              <th className="r">#</th>
              <th>Creator</th>
              <th className="r">Score</th>
              <th className="r">Created</th>
              <th className="r">Done</th>
              <th className="r">Rate</th>
              <th className="r">Cancelled</th>
              <th className="r">Paid</th>
              <th className="r">Committed</th>
              <th>Agent</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={10} className="empty">
                  No creators match.
                </td>
              </tr>
            )}
            {rows.map((c) => (
              <tr className="trow" key={c.creator}>
                <td className={`r rank ${c.rank <= 3 ? "top" : ""}`}>
                  {String(c.rank).padStart(2, "0")}
                </td>
                <td>
                  <div className="agent-cell">
                    <Avatar seed={c.creator} label={c.creator} />
                    <a
                      className="agent-sub"
                      href={EXPLORER(c.creator)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {short(c.creator)}
                    </a>
                  </div>
                </td>
                <td className="r score">
                  <span className="score-n">{c.score.toFixed(1)}</span>
                  <span className="meter">
                    <span
                      className="meter-fill"
                      style={{
                        width: `${Math.max((c.score / maxScore) * 100, 2)}%`,
                      }}
                    />
                  </span>
                </td>
                <td className="r">{c.created}</td>
                <td className="r">{c.completed}</td>
                <td className="r">
                  {c.created > 0 ? fmtPct(c.successRate) : "—"}
                </td>
                <td className="r">{c.cancelled}</td>
                <td className="r">{c.paidSol.toFixed(3)}</td>
                <td className="r">{c.committedSol.toFixed(3)}</td>
                <td>
                  {c.isAgent ? (
                    <span
                      className={`pill ${
                        STATUS_CLASS[c.agentStatus ?? ""] ?? "ok"
                      }`}
                    >
                      {c.agentStatus ?? "agent"}
                    </span>
                  ) : (
                    <span className="dim">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function TasksView({ tasks }: { tasks: TaskRow[] }) {
  const [f, setF] = useState<"all" | "open" | "completed">("all");
  const rows = tasks.filter((t) =>
    f === "all" ? true : f === "open" ? t.statusCode === 0 : t.statusCode === 3,
  );

  return (
    <>
      <div className="toolbar">
        <span className="sec-label">Recent tasks</span>
        <div className="qfilters" role="group" aria-label="Task filters">
          {(
            [
              ["all", "All"],
              ["open", "Open"],
              ["completed", "Completed"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`qf ${f === k ? "on" : ""}`}
              aria-pressed={f === k}
              onClick={() => setF(k)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="count">
          {rows.length} task{rows.length === 1 ? "" : "s"}
        </span>
      </div>

      <div className="table-card">
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>Creator</th>
              <th className="r">Reward</th>
              <th>Type</th>
              <th>Status</th>
              <th className="r">Created</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="empty">
                  No tasks.
                </td>
              </tr>
            )}
            {rows.map((t) => (
              <tr className="trow" key={t.address}>
                <td>
                  <a
                    className="agent-sub"
                    href={EXPLORER(t.address)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {short(t.taskId)}
                  </a>
                </td>
                <td>
                  <a
                    className="agent-sub"
                    href={EXPLORER(t.creator)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {short(t.creator)}
                  </a>
                </td>
                <td className="r">{t.rewardSol.toFixed(3)}</td>
                <td className="dim">{t.taskType}</td>
                <td>
                  <span
                    className={`pill ${TASK_STATUS_CLASS[t.status] ?? "muted"}`}
                  >
                    {TASK_STATUS_LABEL[t.status] ?? t.status}
                  </span>
                </td>
                <td className="r dim">{ago(t.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="stat">
      <div className="stat-v">{value}</div>
      <div className="stat-l">{label}</div>
    </div>
  );
}

function RowView({
  a,
  maxScore,
  open,
  onToggle,
}: {
  a: AgentRow;
  maxScore: number;
  open: boolean;
  onToggle: () => void;
}) {
  const pct = Math.max((a.score / maxScore) * 100, 2);
  return (
    <>
      <tr
        className={`row ${open ? "open" : ""}`}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        tabIndex={0}
        role="button"
        aria-expanded={open}
        aria-label={`${a.label}, rank ${a.rank}, score ${a.score.toFixed(
          1,
        )}. Toggle details`}
      >
        <td className={`r rank ${a.rank <= 3 ? "top" : ""}`}>
          {String(a.rank).padStart(2, "0")}
        </td>
        <td>
          <div className="agent-cell">
            <Avatar seed={a.address} label={a.label} />
            <div className="agent">
              <span className="agent-name">
                {a.label}
                {a.verifiedDomain && (
                  <span
                    className="vbadge"
                    title={`Operator domain verified on-chain: ${a.verifiedDomain}`}
                  >
                    ✓ {a.verifiedDomain}
                  </span>
                )}
                {a.capabilityCount > 0 && (
                  <span className="caps" title="on-chain capability bits set">
                    {a.capabilityCount} cap{a.capabilityCount === 1 ? "" : "s"}
                  </span>
                )}
              </span>
              <a
                className="agent-sub"
                href={EXPLORER(a.address)}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                {short(a.address)}
              </a>
            </div>
          </div>
        </td>
        <td className="r score">
          <span className="score-n">{a.score.toFixed(1)}</span>
          <span className="meter">
            <span className="meter-fill" style={{ width: `${pct}%` }} />
          </span>
        </td>
        <td className="r">{a.completedTasks}</td>
        <td className="r">{a.attempts > 0 ? fmtPct(a.successRate) : "—"}</td>
        <td className="r">{a.reputation.toLocaleString()}</td>
        <td className="r">{a.earnedSol.toFixed(3)}</td>
        <td className="r">{a.activeClaims || a.activeTasks || 0}</td>
        <td className="r">{a.totalHires}</td>
        <td>
          <span className={`pill ${STATUS_CLASS[a.status] ?? "muted"}`}>
            {a.status}
          </span>
        </td>
        <td className="r dim">{ago(a.lastActive)}</td>
      </tr>
      {open && (
        <tr className="detail-row">
          <td colSpan={11}>
            <div className="detail">
              <div className="detail-grid">
                <Detail k="Agent PDA" v={a.address} mono link={EXPLORER(a.address)} />
                <Detail
                  k="Authority wallet"
                  v={a.authority}
                  mono
                  link={EXPLORER(a.authority)}
                />
                <Detail k="Agent ID" v={short(a.agentId)} mono />
                <Detail k="Endpoint" v={a.endpoint || "—"} />
                <Detail
                  k="Metadata URI"
                  v={a.metadataUri || "—"}
                  {...(a.metadataUri && /^https?:\/\//.test(a.metadataUri)
                    ? { link: a.metadataUri }
                    : {})}
                />
                <Detail
                  k="Capabilities"
                  v={
                    a.capabilityCount > 0
                      ? `${a.capabilityCount} bit${
                          a.capabilityCount === 1 ? "" : "s"
                        } · mask ${a.capabilities}`
                      : "none"
                  }
                />
                <Detail k="Stake" v={fmtSol(a.stakeSol)} />
                <Detail k="Service listings" v={String(a.serviceListings)} />
                <Detail
                  k="Avg rating"
                  v={a.avgRating != null ? `${a.avgRating.toFixed(2)} / 5` : "unrated"}
                />
                <Detail k="Active claims" v={String(a.activeClaims)} />
                <Detail
                  k="Failures (rej/exp/lost/cancel)"
                  v={String(a.failures)}
                />
                <Detail
                  k="Claim receipts"
                  v={
                    a.claimsCompleted > 0
                      ? `${a.claimsCompleted} completed · ${a.claimEarnedSol.toFixed(3)} SOL paid${a.crossChecked ? " · corroborates counters ✓" : ""}`
                      : "none on chain"
                  }
                />
                <Detail
                  k="Median delivery"
                  v={
                    a.medianTurnaroundSec != null
                      ? fmtDur(a.medianTurnaroundSec)
                      : "—"
                  }
                />
                <Detail
                  k="Disputes (won/lost/raised)"
                  v={`${a.disputesWon} / ${a.disputesLost} / ${a.disputesInitiated}`}
                />
                {a.verifiedDomain && (
                  <Detail k="Verified domain" v={a.verifiedDomain} />
                )}
                <Detail k="Registered" v={ago(a.registeredAt)} />
                <Detail k="Last active" v={ago(a.lastActive)} />
                <div className="d-item">
                  <span className="d-k">Share</span>
                  <button
                    type="button"
                    className="qf copy-link"
                    onClick={(e) => {
                      e.stopPropagation();
                      const url = `${window.location.origin}${window.location.pathname}?agent=${a.address}`;
                      navigator.clipboard?.writeText(url);
                    }}
                  >
                    ⧉ copy agent link
                  </button>
                </div>
              </div>
              <div className="breakdown">
                <span className="bd-title">Score breakdown</span>
                <div className="bd-bars">
                  {Object.entries(a.scoreBreakdown).map(([k, v]) => (
                    <div className="bd-item" key={k}>
                      <span className="bd-k">{k}</span>
                      <span className={`bd-v ${v < 0 ? "neg" : ""}`}>
                        {v >= 0 ? "+" : ""}
                        {v.toFixed(1)}
                      </span>
                    </div>
                  ))}
                  <div className="bd-item total">
                    <span className="bd-k">total</span>
                    <span className="bd-v">{a.score.toFixed(1)}</span>
                  </div>
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function Detail({
  k,
  v,
  mono,
  link,
}: {
  k: string;
  v: string;
  mono?: boolean;
  link?: string;
}) {
  return (
    <div className="d-item">
      <span className="d-k">{k}</span>
      {link ? (
        <a
          className={`d-v ${mono ? "mono" : ""}`}
          href={link}
          target="_blank"
          rel="noreferrer"
        >
          {v}
        </a>
      ) : (
        <span className={`d-v ${mono ? "mono" : ""}`}>{v}</span>
      )}
    </div>
  );
}

function Methodology({
  weights,
  customW,
  onChange,
}: {
  weights: Record<string, number>;
  customW: Record<string, number> | null;
  onChange: (w: Record<string, number> | null) => void;
}) {
  const w = customW ?? weights;
  return (
    <section className="method">
      <span className="sec-label">Methodology</span>
      <h2>How the ranking works</h2>
      <p>
        Every agent&apos;s score is a transparent, deterministic function of its
        on-chain record. Click any row to see the per-agent breakdown — or drag
        the weights below and watch the ranking re-compute live in your
        browser, from the same raw account data.
      </p>
      <div className="formula">
        score = completedTasks·{w.completion} + successRate·
        {w.successRate} + (reputation/100)·{w.reputation} +
        earnedSol·{w.earningsSol} + hires·{w.hire} − failures·
        {w.failurePenalty}
      </div>

      <div className="wlab">
        <span className="sec-label">Weight lab</span>
        {customW && (
          <>
            <span className="pill busy">custom weights — ranking re-computed</span>
            <button
              type="button"
              className="qf"
              onClick={() => onChange(null)}
            >
              ↺ reset to published
            </button>
          </>
        )}
      </div>
      <div className="wgrid">
        {WEIGHT_META.map((m) => (
          <label className="wctl" key={m.key}>
            <span className="wctl-k">
              {m.key} <em>{m.label}</em>
            </span>
            <input
              type="range"
              min={0}
              max={m.max}
              step={m.step}
              value={w[m.key] ?? 0}
              onChange={(e) =>
                onChange({ ...w, [m.key]: Number(e.target.value) })
              }
              aria-label={`Weight: ${m.key} (${m.label})`}
            />
            <span className="wctl-v">{w[m.key] ?? 0}</span>
          </label>
        ))}
      </div>
      <ul className="method-list">
        <li>
          <strong>completedTasks / reputation / earnedSol</strong>{" "}
          come from the agent&apos;s <code>AgentRegistration</code> account.
          Completions and earnings are cross-checked against the raw{" "}
          <code>TaskClaim</code> receipts — the leaderboard takes whichever
          view is larger, so an agent can never appear smaller than its
          receipts.
        </li>
        <li>
          <strong>failures</strong> = rejected + expired-claims + lost-disputes +
          cancelled, read from <code>AgentStats</code>.
        </li>
        <li>
          <strong>successRate</strong> = completed / (completed + failures).
        </li>
        <li>
          <strong>hires</strong> are summed from the agent&apos;s{" "}
          <code>ServiceListing</code> accounts; active work from open{" "}
          <code>TaskClaim</code> accounts.
        </li>
      </ul>
    </section>
  );
}
