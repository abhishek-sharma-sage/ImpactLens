import { randomUUID } from "node:crypto";
import { db } from "./storage/database.mjs";
import { config } from "./config.mjs";
import { McpManager } from "./mcp/manager.mjs";
import { retrieveRepositoryContext } from "./repository/retriever.mjs";
import { analyzeWithOpenAI } from "./ai/openai.mjs";
import { getOrganizationMemory, saveAnalysis } from "./storage/history.mjs";

const active = new Map(), queue = [];
let running = 0, initialized = false;
function initialize() {
  if (initialized) return;
  db().prepare("UPDATE jobs SET status = 'interrupted' WHERE status IN ('queued', 'running')").run(); initialized = true;
}
function write(job) {
  job.updatedAt = new Date().toISOString();
  db().prepare("INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, ?)").run(job.id, job.status, JSON.stringify(job), job.updatedAt);
}
export function getJob(id) {
  initialize();
  const row = db().prepare("SELECT payload, status FROM jobs WHERE id = ?").get(id);
  if (!row) throw Object.assign(new Error("Job not found."), { status: 404 });
  return { ...JSON.parse(row.payload), status: row.status };
}
export function listJobs() {
  initialize();
  return db().prepare("SELECT payload, status FROM jobs ORDER BY updated DESC LIMIT 30").all().map((r) => ({ ...JSON.parse(r.payload), status: r.status }));
}
export function cancelJob(id) {
  const job = getJob(id);
  if (["queued", "running"].includes(job.status)) { active.get(id)?.abort(); job.status = "cancelled"; job.stage = "cancelled"; write(job); }
  return job;
}
export function enqueueAnalysis(input) {
  initialize();
  if (!config.openaiApiKey) throw Object.assign(new Error("Set OPENAI_API_KEY in .env and restart the server."), { status: 503, code: "AI_NOT_CONFIGURED" });
  if (db().prepare("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running')").get().count >= 2) throw Object.assign(new Error("There are already two pending analyses. Wait or cancel one."), { status: 429 });
  const job = { id: randomUUID(), status: "queued", stage: "queued", detail: "Waiting for an analysis worker.", input, createdAt: new Date().toISOString() };
  write(job); queue.push(job); queueMicrotask(drain); return job;
}
function drain() {
  while (queue.length && running < Math.max(1, config.maxConcurrentJobs)) {
    const job = queue.shift(); running++;
    execute(job).catch((error) => console.error("Analysis worker failed:", error)).finally(() => { running--; drain(); });
  }
}
async function execute(job) {
  const controller = new AbortController(); active.set(job.id, controller);
  let manager;
  const progress = (stage, detail) => {
    if (controller.signal.aborted || getJob(job.id).status === "cancelled") throw Object.assign(new Error("Analysis cancelled."), { code: "ANALYSIS_ABORTED" });
    Object.assign(job, { status: "running", stage, detail }); write(job);
  };
  try {
    if (getJob(job.id).status === "cancelled") return;
    progress("retrieval", "Reading the PR/change and discovering repository evidence.");
    manager = new McpManager(config.mcpConfigPath);
    await manager.load();
    const { source, change } = job.input;
    const context = await retrieveRepositoryContext({ manager, source, change, signal: controller.signal, onProgress: progress });
    progress("reasoning", "OpenAI is reviewing the retrieved repository evidence.");
    context.organizationMemory = await getOrganizationMemory();
    const result = await analyzeWithOpenAI({ source, change, context, signal: controller.signal, onProgress: progress });
    progress("validation", "Checking report structure and source citations.");
    const record = await saveAnalysis({ source, change, context, analysis: result.analysis, repositoryAssessments: result.repositoryAssessments, ai: { provider: "openai", model: result.model, responseId: result.responseId, callCount: result.callCount, usage: result.usage } }, { signal: controller.signal });
    Object.assign(job, { status: "completed", stage: "completed", detail: "Report saved with evidence and coverage details.", analysisId: record.id }); write(job);
  } catch (error) {
    Object.assign(job, { status: controller.signal.aborted || error.code === "ANALYSIS_ABORTED" ? "cancelled" : "failed", stage: "stopped", error: { code: error.code || "ANALYSIS_FAILED", message: error.message } }); write(job);
  } finally { manager?.close(); active.delete(job.id); }
}
