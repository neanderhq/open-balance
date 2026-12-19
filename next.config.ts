import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["pdfkit", "@aws-sdk/client-scheduler"],
  outputFileTracingRoot: process.cwd(),
  outputFileTracingIncludes: { "/api/**": ["./assets/fonts/*.woff"] },
};
export default config;
