import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  // WASM binaries must stay in node_modules instead of being bundled by Next.
  serverExternalPackages: ["@hyzyla/pdfium", "heic-decode"],
  //   reactStrictMode: false,
  allowedDevOrigins: [
    "192.168.1.36",
    "localhost",
    "illegible-perpendicularly-shenika.ngrok-free.dev",
  ],
};

export default nextConfig;
