import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { get as httpGet } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config, PROJECT_ROOT } from "../server/config.mjs";
import { analyzeWithOpenAI, askAboutAnalysis } from "../server/ai/openai.mjs";
import { createServer, analysisInput } from "../server/http.mjs";
import { closeDatabase } from "../server/storage/database.mjs";
import { saveAnalysis, readAnalysis, listAnalyses, getOrganizationGraph } from "../server/storage/history.mjs";
import { McpManager } from "../server/mcp/manager.mjs";
import { retrieveRepositoryContext } from "../server/repository/retriever.mjs";
import { StdioMcpClient } from "../server/mcp/client.mjs";

const originalConfig = { ...config };
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "impactlens-openai-tests-"));
const repository = path.join(temporary, "synthetic-service");
await fs.mkdir(repository);
await fs.writeFile(path.join(repository, "service.js"), "export function deleteRecord(id) { return id; }\n");
await fs.writeFile(path.join(repository, "record-event.avsc"), '{"type":"record","name":"RecordDeleted","fields":[{"name":"recordId","type":"string"}]}\n');
config.stateDir = path.join(temporary, "state");
config.analysesDir = path.join(temporary, "reports");
config.mcpConfigPath = path.join(temporary, "mcp.json");
config.openaiApiKey = "test-openai-key";
config.openaiModel = "test-model";
await fs.writeFile(config.mcpConfigPath, JSON.stringify({
  servers: [{
    id: "local-repositories", name: "Synthetic repository", capability: "repository",
    transport: "stdio", command: process.execPath,
    args: [path.join(PROJECT_ROOT, "server", "mcp", "repository-server.mjs")],
    env: { REPOSITORY_ROOTS: repository },
    toolMap: {
      list: "repo_list", catalog: "repo_catalog", inspect: "repo_inspect",
      tree: "repo_tree", search: "repo_search", read: "repo_read_file", owners: "repo_codeowners", diff: "repo_git_diff"
    }
  }]
}));
after(async () => {
  closeDatabase();
  Object.assign(config, originalConfig);
  await fs.rm(temporary, { recursive: true, force: true });
});

function analysis() {
  return {
    title: "Synthetic change", summary: "Review deletion behavior.",
    change: { type: "requirement", intent: "Delete a record", entities: ["Record"], operations: ["delete"], contracts: [], permissions: [], dataObjects: [] },
    scope: { primaryRepository: "synthetic-service", analyzedRepositories: ["synthetic-service"], affectedRepositories: ["synthetic-service"], unaffectedRepositories: [] },
    score: { overall: 10, level: "low", explanation: "Synthetic example.", dimensions: { technical: 10, api: 0, data: 10, business: 0, security: 0, integration: 0, testing: 10 } },
    dependencies: [], blastRadius: [], risks: [],
    testPlan: { existingTests: [], proposedTests: [], suites: [], coverageGaps: [], commands: [] },
    ownership: [],
    rollout: { strategy: "Test first.", featureFlags: [], observability: [], rollback: [], migrationNotes: [] },
    evidence: [], unknowns: ["Synthetic fixture only."],
    recommendation: { title: "Validate", rationale: "Check behavior.", steps: ["Run tests."], alternatives: [] }
  };
}
const input = {
  source: { serverId: "local-repositories", repository: "synthetic-service", scope: "repository" },
  change: { type: "requirement", content: "Update deleteRecord behavior." }
};
const context = { repository: "synthetic-service", repositories: [{ repository: "synthetic-service", files: [] }] };
function completion(value = analysis()) {
  return new Response(JSON.stringify({
    id: "response-test", model: "test-model", output_text: JSON.stringify(value),
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
  }), { status: 200 });
}
function review() {
  return { status: "uncertain", summary: "Insufficient evidence.", impactChain: "", evidence: [], risks: [], missingEvidence: ["Synthetic fixture only."] };
}
function providerResult(options) {
  return completion(JSON.parse(options.body).text?.format?.name === "repository_review" ? review() : analysis());
}

test("analysis inputs support local repositories and GitHub PR-only changes", () => {
  assert.equal(analysisInput(input).source.serverId, "local-repositories");
  assert.equal(analysisInput({ source: { serverId: "github", prUrl: "https://github.com/example/demo/pull/1" } }).change.content, "");
  for (const body of [null, {}, { source: input.source }, { source: input.source, change: { content: 42 } }]) {
    assert.throws(() => analysisInput(body), { status: 400 });
  }
  assert.throws(() => analysisInput({ ...input, source: { ...input.source, relatedRepositories: "not-an-array" } }), { status: 400 });
  assert.throws(() => analysisInput({ ...input, source: { ...input.source, scope: "unknown" } }), { status: 400 });
  assert.equal(analysisInput({ source: { ...input.source, base: "main", head: "feature" } }).change.content, "");
  for (const source of [
    { ...input.source, base: "main" },
    { ...input.source, head: "feature" },
    { ...input.source, ref: {} },
    { ...input.source, prUrl: "https://github.com/example/demo/pull/1", ref: "stale" },
    { ...input.source, prUrl: "not-a-pr" }
  ]) assert.throws(() => analysisInput({ ...input, source }), { status: 400 });
  for (const type of ["requirement", "diff", "api", "database", "event", "document"]) {
    assert.equal(analysisInput({ ...input, change: { type, content: "Proposed change" } }).change.type, type);
  }
  assert.throws(() => analysisInput({ ...input, change: { type: "unknown", content: "Change" } }), { status: 400 });
});

test("OpenAI analysis uses the configured key/model and strict schema, retaining usage", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(options.headers.Authorization, "Bearer test-openai-key");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "test-model");
    assert.equal(body.store, false);
    assert.equal(body.text.format.type, "json_schema");
    assert.equal(body.text.format.strict, true);
    assert.ok(options.signal instanceof AbortSignal);
    return providerResult(options);
  };
  try {
    const result = await analyzeWithOpenAI({ ...input, context });
    assert.equal(result.analysis.title, "Synthetic change");
    assert.equal(result.usage.total_tokens, 240);
    assert.equal(result.callCount, 2);
    assert.equal(result.repositoryAssessments[0].status, "uncertain");
  } finally { globalThis.fetch = originalFetch; }
});

test("OpenAI reports missing keys, provider errors, invalid output, and cancellation", async () => {
  const originalFetch = globalThis.fetch;
  const key = config.openaiApiKey;
  try {
    config.openaiApiKey = "";
    await assert.rejects(analyzeWithOpenAI({ ...input, context }), { code: "AI_NOT_CONFIGURED" });
    config.openaiApiKey = key;
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 });
    await assert.rejects(analyzeWithOpenAI({ ...input, context }), { status: 429, message: "Quota exceeded" });
    globalThis.fetch = async () => completion({ title: "Incomplete" });
    await assert.rejects(analyzeWithOpenAI({ ...input, context }), { code: "INVALID_OUTPUT" });
    globalThis.fetch = async (_url, options) => { options.signal.throwIfAborted(); return completion(); };
    const controller = new AbortController(); controller.abort();
    await assert.rejects(analyzeWithOpenAI({ ...input, context, signal: controller.signal }), { name: "AbortError" });
  } finally { globalThis.fetch = originalFetch; config.openaiApiKey = key; }
});

test("every accessible repository is reviewed before synthesis, with grounded outcomes and aggregate usage", async () => {
  const originalFetch = globalThis.fetch;
  const names = ["producer", "consumer", "compatible", "zero", "read-failure", "unsupported", ...Array.from({ length: 5 }, (_, index) => `additional-${index}`), "inaccessible"];
  const file = (repository) => ({ repository, path: "contract.js", startLine: 1, endLine: 2, content: "1: publish ContractChanged\n2: consume ContractChanged" });
  const cite = (repository) => ({ id: repository, repository, path: "contract.js", startLine: 1, endLine: 2, excerpt: "Must be replaced", relevance: "Contract behavior." });
  const allContext = {
    repository: "producer", primaryRepository: "producer",
    repositories: names.map((repository) => ({ repository, files: repository === "zero" ? [] : [file(repository)], ...(repository === "inaccessible" ? { accessError: "Access denied" } : {}), ...(repository === "read-failure" ? { readErrors: [{ path: "missing.js", message: "Unavailable" }] } : {}) }))
  };
  const reviewed = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body), supplied = JSON.parse(body.input.startsWith("{") ? body.input : "{}");
    if (body.text.format.name === "repository_review") {
      const name = supplied.targetRepository.repository;
      reviewed.push(name);
      return completion({
        ...review(),
        status: ["producer", "consumer", "unsupported"].includes(name) ? "impacted" : "no-impact-found",
        summary: "Review based on retrieved code.", impactChain: "The changed ContractChanged payload alters this consumer's decoding.",
        evidence: name === "zero" ? [] : name === "unsupported" ? [cite("producer")] : name === "producer" ? [cite(name)] : [cite("producer"), cite(name)],
        missingEvidence: []
      });
    }
    assert.equal(reviewed.length, names.length - 1);
    for (const name of names) assert.ok(body.input.includes(`"${name}"`), `Synthesis must account for ${name}`);
    const result = analysis();
    result.scope.affectedRepositories = names;
    result.scope.unaffectedRepositories = names;
    result.blastRadius = ["consumer", "zero", "read-failure", "unsupported"].map((repository) => ({
      id: repository, label: repository, componentType: "service", directness: "direct", impact: "high", repository, path: "contract.js", reason: "Synthetic prediction.", evidenceIds: ["R2E2", "R5E2", "R6E1"]
    }));
    return completion(result);
  };
  try {
    const result = await analyzeWithOpenAI({ ...input, context: allContext });
    assert.deepEqual(reviewed, names.slice(0, -1));
    assert.equal(result.callCount, names.length);
    assert.equal(result.usage.total_tokens, names.length * 120);
    assert.deepEqual(result.analysis.scope.affectedRepositories, ["producer", "consumer"]);
    assert.deepEqual(result.analysis.scope.unaffectedRepositories, []);
    assert.ok(!result.analysis.scope.analyzedRepositories.includes("inaccessible"));
    const assessments = new Map(result.repositoryAssessments.map((item) => [item.repository, item]));
    for (const name of ["zero", "read-failure", "unsupported"]) assert.equal(assessments.get(name).status, "uncertain");
    assert.equal(assessments.get("compatible").status, "no-impact-found");
    assert.equal(assessments.get("inaccessible").status, "inaccessible");
    assert.equal(assessments.get("inaccessible").reviewedByAI, false);
    assert.deepEqual(result.analysis.blastRadius.map((item) => item.repository), ["consumer"]);
    assert.ok(result.analysis.evidence.every((item) => item.excerpt.includes("ContractChanged") && !item.excerpt.includes("Must be replaced")));
    assert.equal(new Set(result.analysis.evidence.map((item) => item.id)).size, result.analysis.evidence.length);
  } finally { globalThis.fetch = originalFetch; }
});

test("cancellation during a repository review prevents subsequent reviews and synthesis", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async () => { calls++; controller.abort(); return completion(review()); };
  try {
    await assert.rejects(analyzeWithOpenAI({ ...input, context: { ...context, repositories: [...context.repositories, { repository: "second", files: [] }] }, signal: controller.signal }), { name: "AbortError" });
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("local search scans beyond a noisy file and prioritizes stronger matches in later files", async () => {
  await fs.writeFile(path.join(repository, "a-noisy.js"), "SharedContract\n".repeat(300));
  await fs.writeFile(path.join(repository, "z-critical.js"), "SharedContract NewVersion\n");
  const manager = new McpManager(config.mcpConfigPath);
  try {
    await manager.load();
    const result = await manager.call("local-repositories", "repo_search", { repository: "synthetic-service", queries: ["SharedContract", "NewVersion"], maxResults: 1 });
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].path, "z-critical.js");
    assert.equal(result.matchedFiles, 2);
    assert.equal(result.truncated, true);
  } finally { manager.close(); }
});

test("local branches, tags, commits and comparisons read the selected snapshot without changing the working tree", async () => {
  const root = path.join(temporary, "versioned-service");
  await fs.mkdir(path.join(root, ".github"), { recursive: true });
  const exec = promisify(execFile);
  const git = async (...args) => (await exec("git", ["--no-pager", ...args], { cwd: root })).stdout.trim();
  const commit = (title) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", `${title}\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`);
  const prefix = "// unchanged source\n".repeat(650);
  await git("init", "-b", "main");
  await fs.writeFile(path.join(root, "contract.js"), `${prefix}export const ContractChanged = "baseline";\n`);
  await fs.writeFile(path.join(root, ".github", "CODEOWNERS"), "* @baseline-team\n");
  await git("add", ".");
  await commit("Synthetic baseline");
  await git("tag", "baseline");
  await git("checkout", "-b", "feature");
  await fs.writeFile(path.join(root, "contract.js"), `${prefix}export const ContractChanged = "feature";\n`);
  await fs.writeFile(path.join(root, "feature-only.js"), 'export const ContractChanged = "new consumer";\n');
  await fs.writeFile(path.join(root, ".github", "CODEOWNERS"), "* @feature-team\n");
  await git("add", ".");
  await commit("Synthetic feature");
  const featureSha = await git("rev-parse", "HEAD");
  await git("checkout", "main");
  const dirtyContent = 'export const ContractChanged = "uncommitted";\n';
  await fs.writeFile(path.join(root, "contract.js"), dirtyContent);
  const definition = JSON.parse(await fs.readFile(config.mcpConfigPath, "utf8"));
  definition.servers[0].env.REPOSITORY_ROOTS = root;
  const configPath = path.join(temporary, "versioned-mcp.json");
  await fs.writeFile(configPath, JSON.stringify(definition));
  const manager = new McpManager(configPath);
  try {
    await manager.load();
    const source = { serverId: "local-repositories", repository: "versioned-service", scope: "repository" };
    for (const ref of ["feature", featureSha, "baseline"]) {
      const context = await retrieveRepositoryContext({ manager, source: { ...source, ref }, change: { content: "Update ContractChanged" } });
      const file = context.files.find((item) => item.path === "contract.js");
      assert.match(file.content, ref === "baseline" ? /"baseline"/ : /"feature"/);
      assert.ok(file.startLine > 600);
      assert.equal(context.repositories[0].owners.rules[0].owners[0], ref === "baseline" ? "@baseline-team" : "@feature-team");
      assert.equal(context.repositories[0].tree.sample.some((item) => item.path === "feature-only.js"), ref !== "baseline");
    }
    const comparison = await retrieveRepositoryContext({ manager, source: { ...source, base: "main", head: "feature", ref: "baseline" }, change: { content: "" } });
    assert.equal(comparison.ref, featureSha);
    assert.match(comparison.diff.diff, /\+"?export const ContractChanged = "feature"/);
    const changedFile = comparison.files.find((item) => item.path === "contract.js");
    assert.ok(changedFile.startLine > 500);
    assert.match(changedFile.content, /651: export const ContractChanged = "feature"/);
    assert.ok(comparison.keywords.includes("ContractChanged"));
    const workingTree = await retrieveRepositoryContext({ manager, source, change: { content: "Update ContractChanged" } });
    assert.equal(workingTree.ref, "working-tree");
    assert.match(workingTree.files.find((item) => item.path === "contract.js").content, /uncommitted/);
    await assert.rejects(retrieveRepositoryContext({ manager, source: { ...source, ref: "missing-branch" }, change: { content: "Change" } }), /Git command failed/);
    assert.equal(await git("branch", "--show-current"), "main");
    assert.equal(await fs.readFile(path.join(root, "contract.js"), "utf8"), dirtyContent);
  } finally { manager.close(); }
});

test("MCP startup failures reject requests instead of crashing or leaving pending timers", async () => {
  const client = new StdioMcpClient({ id: "missing", command: path.join(temporary, "nonexistent-executable") }, { cwd: temporary });
  try {
    await assert.rejects(client.listTools(), /Cannot start MCP server/);
    assert.equal(client.pending.size, 0);
    await assert.rejects(client.listTools(), /Cannot start MCP server/);
  } finally { client.close(); }
});

test("local catalogs have no demo fallback and report unavailable configured directories", async () => {
  const definition = JSON.parse(await fs.readFile(config.mcpConfigPath, "utf8"));
  const configPath = path.join(temporary, "empty-mcp.json");
  const isolated = path.join(temporary, "isolated-catalog", "server", "mcp");
  await fs.mkdir(isolated, { recursive: true });
  for (const file of ["repository-server.mjs", "server-kit.mjs"]) await fs.copyFile(path.join(PROJECT_ROOT, "server", "mcp", file), path.join(isolated, file));
  definition.servers[0].args = [path.join(isolated, "repository-server.mjs")];
  for (const root of ["", path.join(temporary, "missing-repository")]) {
    definition.servers[0].env.REPOSITORY_ROOTS = root;
    await fs.writeFile(configPath, JSON.stringify(definition));
    const manager = new McpManager(configPath);
    try {
      await manager.load();
      if (root) await assert.rejects(manager.call("local-repositories", "repo_list", {}), /Configured repository directory is unavailable/);
      else assert.deepEqual((await manager.call("local-repositories", "repo_list", {})).repositories, []);
    } finally { manager.close(); }
  }
});

test("follow-up questions use OpenAI and reject empty answers", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(body.input.includes("Why delete?"));
    assert.equal(body.model, config.openaiModel);
    return new Response(JSON.stringify({ output: [{ content: [{ type: "output_text", text: "Check the saved evidence." }] }] }));
  };
  try {
    const record = { analysis: analysis(), context };
    assert.equal((await askAboutAnalysis({ record, question: "Why delete?" })).answer, "Check the saved evidence.");
    globalThis.fetch = async () => new Response(JSON.stringify({ output: [] }));
    await assert.rejects(askAboutAnalysis({ record, question: "Why?" }), /no answer/);
  } finally { globalThis.fetch = originalFetch; }
});

test("saved JSON reports remain readable without a GitHub session", async () => {
  const record = await saveAnalysis({ ...input, context, analysis: analysis(), ai: { provider: "openai", model: "test-model" } });
  assert.equal((await readAnalysis(record.id)).id, record.id);
  assert.ok((await listAnalyses()).some((item) => item.id === record.id));
  await assert.rejects(readAnalysis("../.env"), { status: 400 });
});

test("historical graph revalidates citations, counts a relationship once per report and preserves saved files", async () => {
  const source = "producer", target = "consumer";
  const files = (repository) => [{ repository, path: "service.js", startLine: 1, endLine: 1, content: "1: shared contract" }];
  const report = analysis();
  report.scope = { primaryRepository: source, analyzedRepositories: [source, target], affectedRepositories: [target], unaffectedRepositories: [] };
  report.evidence = [source, target].map((repository, index) => ({ id: `E${index}`, repository, path: "service.js", startLine: 1, endLine: 1 }));
  const dependency = { fromRepository: source, toRepository: target, type: "event", impact: "medium", confidence: 80, evidenceIds: ["E0", "E1"] };
  report.dependencies = [dependency, { ...dependency }, { ...dependency, type: "api", evidenceIds: ["E1"] }, { ...dependency, toRepository: "invented" }];
  const record = await saveAnalysis({ analysis: report, context: { repository: source, repositories: [source, target].map((repository) => ({ repository, files: files(repository) })) } });
  const filename = path.join(config.analysesDir, `${record.id}.json`);
  const original = await fs.readFile(filename, "utf8");
  const graph = await getOrganizationGraph();
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].source, source);
  assert.equal(graph.edges[0].target, target);
  assert.equal(graph.edges[0].observations, 1);
  assert.ok(!graph.nodes.some((node) => node.id === "invented"));
  assert.equal((await readAnalysis(record.id)).analysis.dependencies.length, 2);
  assert.equal(await fs.readFile(filename, "utf8"), original);
});

async function serve(action) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try { await action(origin); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test("local HTTP works without login but rejects cross-origin requests and untrusted hosts", async () => {
  await serve(async (origin) => {
    const response = await fetch(`${origin}/api/health`);
    const health = await response.json();
    assert.equal(health.ai.provider, "openai");
    assert.equal(health.ai.configured, true);
    assert.ok(!JSON.stringify(health).includes("test-openai-key"));
    assert.equal((await fetch(`${origin}/api/jobs`)).status, 200);
    assert.equal((await fetch(`${origin}/api/copilot/models`)).status, 404);
    assert.equal((await fetch(`${origin}/api/history`, { headers: { Origin: "https://attacker.invalid" } })).status, 403);
    const untrustedHostStatus = await new Promise((resolve, reject) => {
      httpGet(`${origin}/api/history`, { headers: { Host: "attacker.invalid" } }, (result) => {
        result.resume();
        result.on("end", () => resolve(result.statusCode));
      }).on("error", reject);
    });
    assert.equal(untrustedHostStatus, 403);
    assert.equal((await fetch(`${origin}/api/analyze`, { method: "POST", body: "{}" })).status, 403);
    assert.equal((await fetch(`${origin}/api/analyze`, { method: "POST", headers: { Origin: origin }, body: "{}" })).status, 400);
    const page = await fetch(origin).then((result) => result.text());
    assert.ok(!page.includes("loginScreen"));
    assert.ok(page.includes("Local repository"));
  });
});

test("local repository analysis completes through the queue, saves exports and handles cancellation", async () => {
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, options);
    assert.equal(url, "https://api.openai.com/v1/responses");
    providerCalls++;
    return providerResult(options);
  };
  try {
    await serve(async (origin) => {
      const post = (route, body) => originalFetch(origin + route, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      const catalog = await originalFetch(`${origin}/api/repositories?serverId=local-repositories`).then((response) => response.json());
      assert.ok(catalog.repositories.some((item) => item.id === "synthetic-service"));
      const response = await post("/api/analyze", input);
      assert.equal(response.status, 202);
      const job = await response.json();
      let completed;
      for (let attempt = 0; attempt < 200; attempt++) {
        completed = await originalFetch(`${origin}/api/jobs/${job.id}`).then((result) => result.json());
        if (!["queued", "running"].includes(completed.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(completed.status, "completed", JSON.stringify(completed.error));
      assert.equal(providerCalls, 2);
      const record = await originalFetch(`${origin}/api/analyses/${completed.analysisId}`).then((result) => result.json());
      assert.equal(record.ai.provider, "openai");
      assert.equal(record.ai.usage.total_tokens, 240);
      assert.equal(record.repositoryAssessments.length, 1);
      assert.equal(record.ai.callCount, 2);
      assert.ok(record.retrieval.evidenceFiles > 0);
      const markdown = await originalFetch(`${origin}/api/reports/${completed.analysisId}?format=markdown`).then((result) => result.text());
      assert.ok(markdown.startsWith("# Synthetic change"));
      assert.ok(markdown.includes("## Repository assessments"));
      const exported = await originalFetch(`${origin}/api/reports/${completed.analysisId}`);
      assert.match(exported.headers.get("content-disposition"), /attachment;.*\.json/);
      assert.equal((await exported.json()).id, completed.analysisId);
      const outcome = await post(`/api/analyses/${completed.analysisId}/outcome`, { verdict: "confirmed", notes: "Synthetic test." }).then((result) => result.json());
      assert.equal(outcome.outcome.verdict, "confirmed");
      const next = await post("/api/analyze", input).then((result) => result.json());
      const cancelled = await post(`/api/jobs/${next.id}/cancel`, {}).then((result) => result.json());
      assert.equal(cancelled.status, "cancelled");
      let stopped;
      for (let attempt = 0; attempt < 200; attempt++) {
        stopped = await originalFetch(`${origin}/api/jobs/${next.id}`).then((result) => result.json());
        if (stopped.stage === "stopped") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(stopped.stage, "stopped");
      assert.equal(providerCalls, 2);
    });

  } finally { globalThis.fetch = originalFetch; }
});

test("cancelling while a report is being saved leaves the job cancelled and removes the report", async () => {
  const originalFetch = globalThis.fetch, originalWrite = fs.writeFile;
  const before = await fs.readdir(config.analysesDir);
  const reportsBefore = await listAnalyses();
  let releaseWrite, enteredWrite;
  const writing = new Promise((resolve) => { enteredWrite = resolve; });
  const release = new Promise((resolve) => { releaseWrite = resolve; });
  globalThis.fetch = async (url, options) => String(url).startsWith("http://127.0.0.1:") ? originalFetch(url, options) : providerResult(options);
  fs.writeFile = async (filename, ...args) => {
    await originalWrite(filename, ...args);
    if (path.dirname(String(filename)) === config.analysesDir) { enteredWrite(); await release; }
  };
  try {
    await serve(async (origin) => {
      const post = (route, body) => originalFetch(origin + route, { method: "POST", headers: { Origin: origin }, body: JSON.stringify(body) });
      const job = await post("/api/analyze", input).then((response) => response.json());
      await Promise.race([writing, new Promise((_, reject) => setTimeout(() => reject(new Error("Job did not reach report saving.")), 5000).unref())]);
      assert.deepEqual(await listAnalyses(), reportsBefore, "In-progress writes must not appear in history.");
      assert.equal((await post(`/api/jobs/${job.id}/cancel`, {}).then((response) => response.json())).status, "cancelled");
      releaseWrite();
      let stopped;
      for (let attempt = 0; attempt < 200; attempt++) {
        stopped = await originalFetch(`${origin}/api/jobs/${job.id}`).then((response) => response.json());
        if (stopped.stage === "stopped") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(stopped.status, "cancelled");
      assert.equal(stopped.stage, "stopped");
      assert.deepEqual(await fs.readdir(config.analysesDir), before);
    });
  } finally { releaseWrite(); globalThis.fetch = originalFetch; fs.writeFile = originalWrite; }
});

test("all six change input modes complete through HTTP, MCP retrieval, AI validation and saved reports", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).startsWith("http://127.0.0.1:") ? originalFetch(url, options) : providerResult(options);
  const changes = {
    requirement: "Update deleteRecord to verify access.",
    diff: "diff --git a/service.js b/service.js\n--- a/service.js\n+++ b/service.js\n@@ -1 +1 @@\n-export function deleteRecord(id) { return id; }\n+export function deleteRecord(id) { verifyAccess(id); return id; }",
    api: "openapi: 3.0.0\npaths:\n  /records/{id}:\n    delete:\n      summary: deleteRecord with authorization",
    database: "ALTER TABLE records ADD COLUMN deleted_at TIMESTAMP;",
    event: '{"event": "RecordDeleted", "recordId": "string"}',
    document: "# Deletion proposal\nRequire deleteRecord to verify access and publish RecordDeleted."
  };
  try {
    await serve(async (origin) => {
      for (const [type, content] of Object.entries(changes)) {
        const response = await originalFetch(`${origin}/api/analyze`, { method: "POST", headers: { Origin: origin }, body: JSON.stringify({ ...input, change: { type, content } }) });
        assert.equal(response.status, 202, type);
        const job = await response.json();
        let completed;
        for (let attempt = 0; attempt < 200; attempt++) {
          completed = await originalFetch(`${origin}/api/jobs/${job.id}`).then((result) => result.json());
          if (!["queued", "running"].includes(completed.status)) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(completed.status, "completed", `${type}: ${JSON.stringify(completed.error)}`);
        const saved = await readAnalysis(completed.analysisId);
        assert.equal(saved.change.type, type);
        assert.equal(saved.change.content, content);
        assert.ok(saved.context.files.length > 0, type);
      }
    });
  } finally { globalThis.fetch = originalFetch; }
});
