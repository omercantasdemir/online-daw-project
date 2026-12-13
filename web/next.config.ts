import type { NextConfig } from "next";

// A static site: it runs in the browser and talks to the engine on localhost.
const config: NextConfig = {
  output: "export",
  reactStrictMode: true,
  images: { unoptimized: true },
};

export default config;
