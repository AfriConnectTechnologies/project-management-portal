import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pdfkit"],
  experimental: {
    // Requests pass through src/proxy.ts, which buffers bodies up to this size; uploads are capped at 25 MB.
    proxyClientMaxBodySize: "30mb",
  },
};

export default nextConfig;
