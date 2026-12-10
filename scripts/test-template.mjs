import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "open-balance-template-tools-"));
try {
  execFileSync("npm", ["install", "--prefix", temp, "--no-audit", "--no-fund", "firebase-tools@15.19.0"], { stdio: "inherit" });
  execFileSync("pnpm", ["exec", "playwright", "install", "--with-deps", "chromium"], { stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/template-smoke.mjs"], {
    env: { ...process.env, FIREBASE_BIN: join(temp, "node_modules", ".bin", "firebase") }, stdio: "inherit",
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
