import type { NextConfig } from "next";

// PMP_STANDALONE=1 builds the self-contained server used by the Windows/IIS package (deploy/windows).
// That package is built on Linux, so image optimisation is off to avoid shipping a native sharp binary.
const standalone = process.env.PMP_STANDALONE === "1";

const nextConfig: NextConfig = {
  ...(standalone ? { output: "standalone" as const, images: { unoptimized: true } } : {}),
  serverExternalPackages: ["pdfkit"],
  experimental: {
    // Requests pass through src/proxy.ts, which buffers bodies up to this size; uploads are capped at 25 MB.
    proxyClientMaxBodySize: "30mb",
  },
};

export default nextConfig;
