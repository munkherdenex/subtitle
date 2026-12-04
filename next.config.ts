import type { NextConfig } from "next";

// Static export so the app can be served from GitHub Pages.
// The deploy workflow sets NEXT_BASE_PATH=/subtitle (the repo name in the Pages URL).
const nextConfig: NextConfig = {
  output: "export",
  basePath: process.env.NEXT_BASE_PATH || undefined,
  trailingSlash: true,
};

export default nextConfig;
