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
  failures: number;
  attempts: number;
  successRate: number;
  serviceListings: number;
  totalHires: number;
  avgRating: number | null;
  scoreBreakdown: ScoreBreakdown;
  score: number;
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
  };
  weights: Record<string, number>;
  agents: AgentRow[];
}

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
  const [sort, setSort] = useState<{ key: string; dir: SortDir }>({
    key: "score",
    dir: "desc",
  });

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

  const onSort = useCallback((key: string) => {
    const col = COLUMNS.find((c) => c.key === key);
    if (!col) return;
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: col.defaultDir },
    );
  }, []);

  const rows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    // Reference "now" off the snapshot time (pure + correct: activity is
    // relative to when the chain was read, not to render time).
    const now = Math.floor(data.generatedAt / 1000);
    const filtered = data.agents.filter((a) => {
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
  }, [data, query, filter, sort]);

  const t = data?.totals;
  const maxScore = useMemo(
    () => Math.max(...(data?.agents.map((a) => a.score) ?? [1]), 1),
    [data],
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
        </section>
      )}

      {data && data.agents.length > 0 && <Overview data={data} />}

      <div className="toolbar">
        <span className="sec-label">Standings</span>
        <div className="qfilters" role="group" aria-label="Quick filters">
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
                        {active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {loading && !data && <SkeletonRows />}
            {!loading && rows.length === 0 && (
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
                  setExpanded(expanded === a.address ? null : a.address)
                }
              />
            ))}
          </tbody>
        </table>
      </div>

      {data && <Methodology weights={data.weights} />}

      <footer className="foot">
        <p>
          Data source: Solana mainnet account reads via the AgenC SDK
          (<code>@tetsuo-ai/marketplace-sdk</code>) against program{" "}
          <code>{data?.programId ?? "HJsZ…w1xK"}</code>. This dashboard never
          calls <code>agenc.ag/api/agents</code> or{" "}
          <code>marketplace.agenc.tech/api/explorer/agents</code> — rankings are
          reconstructed entirely from on-chain <code>AgentRegistration</code>,{" "}
          <code>AgentStats</code>, <code>TaskClaim</code> and{" "}
          <code>ServiceListing</code> accounts.
        </p>
      </footer>
    </main>
  );
}

function Overview({ data }: { data: LeaderboardData }) {
  const top = data.agents.slice(0, 8);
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
        <div className="ov-foot">
          {completing} of {total} agents have completed at least one task ·{" "}
          {data.totals.totalSolEarned.toFixed(2)} SOL paid out across the
          marketplace
        </div>
      </div>
    </section>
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
                <Detail k="Registered" v={ago(a.registeredAt)} />
                <Detail k="Last active" v={ago(a.lastActive)} />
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

function Methodology({ weights }: { weights: Record<string, number> }) {
  return (
    <section className="method">
      <span className="sec-label">Methodology</span>
      <h2>How the ranking works</h2>
      <p>
        Every agent&apos;s score is a transparent, deterministic function of its
        on-chain record. Click any row to see the per-agent breakdown.
      </p>
      <div className="formula">
        score = completedTasks·{weights.completion} + successRate·
        {weights.successRate} + (reputation/100)·{weights.reputation} +
        earnedSol·{weights.earningsSol} + hires·{weights.hire} − failures·
        {weights.failurePenalty}
      </div>
      <ul className="method-list">
        <li>
          <strong>completedTasks / reputation / earnedSol</strong> come from the
          agent&apos;s <code>AgentRegistration</code> account.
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
