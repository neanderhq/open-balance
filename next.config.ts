import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["pdfkit"],
  outputFileTracingRoot: process.cwd(),
  outputFileTracingIncludes: { "/api/**": ["./assets/fonts/*.woff"] },
};
export default config;
