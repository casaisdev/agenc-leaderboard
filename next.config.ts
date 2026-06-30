import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The leaderboard reads on-chain data on the server (API route), so no
  // special webpack/polyfill config is needed for @solana/web3.js.
};

export default nextConfig;
