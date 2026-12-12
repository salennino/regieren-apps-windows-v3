import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Static export: the Android build bundles these files directly into the
  // WebView, there is no Next.js server at runtime.
  output: "export",
  images: { unoptimized: true },
  trailingSlash: true,
};

export default nextConfig;
