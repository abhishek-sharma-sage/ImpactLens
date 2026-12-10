import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv() {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv();

function positiveInteger(name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  return value;
}

export const config = {
  port: positiveInteger("PORT", 8000, 65535),
  host: "127.0.0.1",
  appUrl: process.env.APP_URL || `http://localhost:${process.env.PORT || 8000}`,
  stateDir: process.env.IMPACTLENS_STATE_DIR || path.join(PROJECT_ROOT, "data", "local"),
  openaiTimeoutMs: positiveInteger("OPENAI_TIMEOUT_MS", 300000),
  maxConcurrentJobs: positiveInteger("MAX_CONCURRENT_JOBS", 2),
  openaiApiKey: process.env.OPENAI_API_KEY || "",
  openaiModel: process.env.OPENAI_MODEL || "gpt-5.4",
  githubRepositories: (process.env.GITHUB_REPOSITORIES || "").split(/[;,\r\n]+/).map((item) => item.trim()).filter(Boolean),
  publicDir: path.join(PROJECT_ROOT, "public"),
  analysesDir: path.join(PROJECT_ROOT, "data", "analyses"),
  mcpConfigPath: path.join(PROJECT_ROOT, "mcp.config.json")
};

export function expandEnvironment(value) {
  if (typeof value === "string") return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, key) => process.env[key] || "");
  if (Array.isArray(value)) return value.map(expandEnvironment);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandEnvironment(item)]));
  return value;
}
