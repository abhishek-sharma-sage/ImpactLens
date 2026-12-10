import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.mjs";
import { McpManager } from "./mcp/manager.mjs";
import { enqueueAnalysis, getJob, listJobs, cancelJob } from "./jobs.mjs";
import { askAboutAnalysis } from "./ai/openai.mjs";
import { retrieveRepositoryContext } from "./repository/retriever.mjs";
import { analysisToMarkdown, getMetrics, getOrganizationGraph, listAnalyses, readAnalysis, saveOutcome } from "./storage/history.mjs";

const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
function json(res, status, body) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); }
async function readJson(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 5 * 1024 * 1024) throw Object.assign(new Error("Request too large."), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { throw Object.assign(new Error("Invalid JSON."), { status: 400 }); }
}
export function analysisInput(body) {
  const rawSource = body?.source;
  if (!rawSource || typeof rawSource.serverId !== "string" || !rawSource.serverId.trim()) throw Object.assign(new Error("Select a repository MCP server."), { status: 400 });
  for (const key of ["repository", "prUrl", "ref", "base", "head"]) {
    if (rawSource[key] !== undefined && typeof rawSource[key] !== "string") throw Object.assign(new Error(`Invalid source field: ${key}.`), { status: 400 });
  }
  const source = { ...rawSource, ...Object.fromEntries(["repository", "prUrl", "ref", "base", "head"].map((key) => [key, (rawSource[key] || "").trim()])) };
  if (!source.repository && !source.prUrl) throw Object.assign(new Error("Select a repository or pull request."), { status: 400 });
  if (source.prUrl && !/^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/pull\/\d+(?:[/?#].*)?$/i.test(source.prUrl)) throw Object.assign(new Error("Use a full https://github.com/owner/repository/pull/number URL."), { status: 400 });
  if (source.prUrl && (source.ref || source.base || source.head)) throw Object.assign(new Error("A pull request already defines its base and head. Clear the other refs."), { status: 400 });
  if (Boolean(source.base) !== Boolean(source.head)) throw Object.assign(new Error("Provide both base and head for a comparison."), { status: 400 });
  if (source.relatedRepositories !== undefined && (!Array.isArray(source.relatedRepositories) || source.relatedRepositories.some((item) => typeof item !== "string" || !item.trim()))) throw Object.assign(new Error("Related repositories must be a list of non-empty repository names."), { status: 400 });
  if (source.scope !== undefined && !["repository", "workspace"].includes(source.scope)) throw Object.assign(new Error("Invalid analysis scope."), { status: 400 });
  const content = body.change?.content ?? "";
  if (typeof content !== "string" || (!content.trim() && !source.prUrl && !source.base)) throw Object.assign(new Error("Provide a proposed change, PR URL, or base/head comparison."), { status: 400 });
  const type = body.change?.type || "requirement";
  if (!["requirement", "diff", "api", "database", "event", "document"].includes(type)) throw Object.assign(new Error("Invalid change input type."), { status: 400 });
  return { source, change: { type, title: String(body.change?.title || ""), content } };
}
export function publicRecord(record) {
  return { id: record.id, createdAt: record.createdAt, source: record.source, change: record.change, analysis: record.analysis, repositoryAssessments: record.repositoryAssessments || [], ai: record.ai, outcome: record.outcome || null, retrieval: { repository: record.context.repository, repositories: record.context.repositories?.map((r) => ({ repository: r.repository, role: r.role, evidenceFiles: r.files?.length || 0, searchMatches: r.search?.matches?.length || 0 })) || [], repositoryCount: record.context.repositories?.length || 1, ref: record.context.ref, sourceKind: record.context.sourceKind, fileCount: record.context.tree?.fileCount || 0, evidenceFiles: record.context.files?.length || 0, searchMatches: record.context.search?.matches?.length || 0, keywords: record.context.keywords || [], coverage: record.context.coverage || null } };
}
async function api(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") { json(res, 200, { status: "ok", ai: { configured: Boolean(config.openaiApiKey), provider: "openai", model: config.openaiModel }, automation: { githubWebhook: false, ci: false } }); return; }
  if (url.pathname === "/api/analyze" && req.method === "POST") { json(res, 202, enqueueAnalysis(analysisInput(await readJson(req)))); return; }
  if (url.pathname === "/api/jobs" && req.method === "GET") { json(res, 200, { jobs: listJobs() }); return; }
  const jobMatch = url.pathname.match(/^\/api\/jobs\/([a-f\d-]{36})(\/cancel)?$/i);
  if (jobMatch) {
    if (req.method === "GET" && !jobMatch[2]) json(res, 200, getJob(jobMatch[1]));
    else if (req.method === "POST" && jobMatch[2]) json(res, 200, cancelJob(jobMatch[1]));
    else json(res, 405, { error: { message: "Method not allowed." } }); return;
  }
  if (url.pathname === "/api/chat" && req.method === "POST") { const body = await readJson(req); if (typeof body.question !== "string" || !body.question.trim()) throw Object.assign(new Error("Question required."), { status: 400 }); json(res, 200, await askAboutAnalysis({ record: await readAnalysis(body.analysisId), question: body.question.trim() })); return; }
  if (url.pathname === "/api/history" && req.method === "GET") { json(res, 200, { analyses: await listAnalyses() }); return; }
  if (url.pathname === "/api/graph" && req.method === "GET") { json(res, 200, await getOrganizationGraph()); return; }
  if (url.pathname === "/api/metrics" && req.method === "GET") { json(res, 200, await getMetrics()); return; }
  const analysisMatch = url.pathname.match(/^\/api\/analyses\/([a-f\d-]{36})(\/outcome|\/run-tests)?$/i);
  if (analysisMatch) {
    if (req.method === "GET" && !analysisMatch[2]) json(res, 200, publicRecord(await readAnalysis(analysisMatch[1])));
    else if (req.method === "POST" && analysisMatch[2] === "/outcome") json(res, 200, publicRecord(await saveOutcome(analysisMatch[1], await readJson(req))));
    else throw Object.assign(new Error("CI execution is not enabled. Use the recommended test plan manually."), { status: 503 }); return;
  }
  const reportMatch = url.pathname.match(/^\/api\/reports\/([a-f\d-]{36})$/i);
  if (reportMatch && req.method === "GET") {
    const record = await readAnalysis(reportMatch[1]);
    if (url.searchParams.get("format") === "markdown") { res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="impactlens-${record.id}.md"` }); res.end(analysisToMarkdown(record)); }
    else { res.setHeader("Content-Disposition", `attachment; filename="impactlens-${record.id}.json"`); json(res, 200, record); } return;
  }
  if (!["/api/mcp/servers", "/api/mcp/reload", "/api/repositories", "/api/catalog", "/api/repositories/inspect", "/api/discovery"].includes(url.pathname)) {
    json(res, 404, { error: { message: "API route not found." } }); return;
  }
  const manager = new McpManager(config.mcpConfigPath);
  try {
    await manager.load();
    if ((req.method === "GET" && url.pathname === "/api/mcp/servers") || (req.method === "POST" && url.pathname === "/api/mcp/reload")) { json(res, 200, { servers: await manager.status() }); return; }
    if (req.method === "GET" && ["/api/repositories", "/api/catalog"].includes(url.pathname)) {
      const definition = manager.getDefinition(url.searchParams.get("serverId") || "local-repositories");
      const tool = url.pathname === "/api/catalog" ? definition.toolMap.catalog || definition.toolMap.list : definition.toolMap.list;
      json(res, 200, await manager.call(definition.id, tool, {})); return;
    }
    if (req.method === "POST" && url.pathname === "/api/repositories/inspect") {
      const body = await readJson(req);
      const definition = manager.getDefinition(body.serverId || "local-repositories");
      json(res, 200, await manager.call(definition.id, definition.toolMap.inspect, { repository: body.repository })); return;
    }
    if (req.method === "POST" && url.pathname === "/api/discovery") { const input = analysisInput(await readJson(req)); const context = await retrieveRepositoryContext({ manager, ...input }); json(res, 200, { primaryRepository: context.primaryRepository, repositories: context.repositories.map((r) => ({ repository: r.repository, evidenceFiles: r.files?.length || 0 })), coverage: context.coverage }); return; }
    json(res, 404, { error: { message: "API route not found." } });
  } finally { manager.close(); }
}
async function staticFile(res, url) {
  const target = path.resolve(config.publicDir, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1)));
  const relative = path.relative(config.publicDir, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw Object.assign(new Error("Invalid public path."), { status: 403 });
  try { const content = await fs.readFile(target); res.writeHead(200, { "Content-Type": mime[path.extname(target)] || "application/octet-stream" }); res.end(content); }
  catch (error) { if (!["ENOENT", "EISDIR", "ENOTDIR"].includes(error.code)) throw error; res.writeHead(404); res.end("Not found"); }
}
export function createServer() {
  return http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Frame-Options", "DENY"); res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    try {
      const host = new URL(`http://${req.headers.host || ""}`);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(host.hostname)) throw Object.assign(new Error("Only localhost access is allowed."), { status: 403 });
      const url = new URL(req.url || "/", host);
      const origin = req.headers.origin;
      if ((origin && origin !== host.origin) || req.headers["sec-fetch-site"] === "cross-site") throw Object.assign(new Error("Cross-origin requests are not allowed."), { status: 403 });
      if (!["GET", "HEAD"].includes(req.method) && origin !== host.origin) throw Object.assign(new Error("Same-origin requests are required."), { status: 403 });
      if (!url.pathname.startsWith("/api/")) { await staticFile(res, url); return; }
      await api(req, res, url);
    } catch (error) { json(res, error.status || 500, { error: { code: error.code || "REQUEST_FAILED", message: error.message || "Request failed." } }); }
  });
}
