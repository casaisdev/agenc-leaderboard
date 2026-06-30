import { NextResponse } from "next/server";
import { fetchLeaderboard, type LeaderboardData } from "@/lib/agenc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The on-chain scan fans out 5 getProgramAccounts calls; give the serverless
// function room so a slow public RPC doesn't trip the default timeout.
export const maxDuration = 60;

// Simple in-memory cache so repeated page loads don't hammer the RPC.
const CACHE_TTL_MS = 60_000;
let cache: { at: number; data: LeaderboardData } | null = null;
let inflight: Promise<LeaderboardData> | null = null;

export async function GET() {
  const now = Date.now();

  if (cache && now - cache.at < CACHE_TTL_MS) {
    return NextResponse.json({ ...cache.data, cached: true });
  }

  try {
    // Coalesce concurrent refreshes into a single RPC scan.
    if (!inflight) {
      inflight = fetchLeaderboard().finally(() => {
        inflight = null;
      });
    }
    const data = await inflight;
    cache = { at: Date.now(), data };
    return NextResponse.json({ ...data, cached: false });
  } catch (err) {
    // If a previous good snapshot exists, serve it stale rather than error.
    if (cache) {
      return NextResponse.json({ ...cache.data, cached: true, stale: true });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read on-chain data" },
      { status: 503 },
    );
  }
}
