import test from "node:test";
import assert from "node:assert/strict";
import { buildPullRequestFingerprint, extractKeywords, retrieveRepositoryContext } from "../server/repository/retriever.mjs";

test("extractKeywords prioritizes engineering contracts and identifiers", () => {
  const keywords = extractKeywords("Change record deletion through grouping while preserving RecordDeleted events, access control, and data mapping cleanup.");
  assert.ok(keywords.includes("RecordDeleted"));
  assert.ok(keywords.some((item) => item.toLowerCase() === "deletion"));
  assert.ok(keywords.some((item) => item.toLowerCase() === "access"));
  assert.ok(keywords.length <= 12);
});

test("event names and quoted payload keys survive boilerplate without mangling qualified symbols", () => {
  const keywords = extractKeywords(`${"import java.util.List; public String name; Context context; ".repeat(100)}
    ${Array.from({ length: 30 }, (_, index) => `String value = "UnrelatedFixtureLiteral${index}";`).join("\n")}
    message.setEventType(EventType.ENTITY_REMOVED);
    payload.put("entityIds", ids);
    payload.put("modifiedBy", user);
  `);
  assert.ok(keywords.includes("ENTITY_REMOVED"));
  assert.ok(keywords.includes("entityIds"));
  assert.ok(!keywords.some((term) => ["String", "import", "Context", "java.util.List", "EventTypeENTITY_REMOVED"].includes(term)));
});

test("production contracts guide discovery ahead of noisy test literals without ignoring test-only PRs", () => {
  const production = { path: "src/Contract.java", patch: '+payload.put("entityIds", ids);' };
  const fixture = { path: "src/test/java/ContractTest.java", patch: '+String name = "UnrelatedFixture";'.repeat(100) };
  const fingerprint = buildPullRequestFingerprint({}, { files: [production, fixture] });
  assert.ok(extractKeywords(fingerprint).includes("entityIds"));
  assert.ok(fingerprint.includes(fixture.path));
  assert.ok(!fingerprint.includes("UnrelatedFixture"));
  assert.ok(buildPullRequestFingerprint({}, { files: [fixture] }).includes("UnrelatedFixture"));
});

test("downstream consumer, payload, handler and topic configuration are retained ahead of noisy search hits", async () => {
  const related = [
    "src/kafka/consumer/ObjectMappingDeleteConsumer.java",
    "src/kafka/payload/ObjectMappingDeletePayload.java",
    "src/service/ObjectMappingEventHandler.java",
    "src/main/resources/application.yml",
    "docs/object-mapping-delete-sync.md"
  ];
  const queries = [];
  const noise = Array.from({ length: 20 }, (_, index) => ({ path: `src/helpers/Other${index}.java`, matched: ["String"], line: 1 }));
  const manager = {
    getDefinition: () => ({ id: "github", capability: "github", toolMap: { inspect: "inspect", tree: "tree", list: "list", search: "search", read: "read", pullRequest: "pr" } }),
    getDefinitions: () => [],
    async call(_server, tool, args) {
      if (tool === "pr") return { repository: "acme/object-mapping", headSha: "head", files: [{ path: "src/OutboundMessage.java", patch: '+message.setEventType(EventType.ENTITY_REMOVED);\n+payload.put("entityIds", ids);' }] };
      if (tool === "inspect") return { repository: args.repository, defaultBranch: "main" };
      if (tool === "list") return { repositories: [{ id: "acme/discussion" }] };
      if (tool === "tree") return { files: args.repository === "acme/discussion" ? [...noise, ...related.map((path) => ({ path }))] : [] };
      if (tool === "search") {
        queries.push(args.query);
        return { matches: noise };
      }
      if (tool === "read") return { repository: args.repository, path: args.path, startLine: 1, endLine: 2, totalLines: 2, content: '1: EventType.ENTITY_REMOVED\n2: payload.put("entityIds", ids)' };
      throw new Error(`Unexpected tool: ${tool}`);
    }
  };
  const context = await retrieveRepositoryContext({ manager, source: { serverId: "github", prUrl: "https://github.com/acme/object-mapping/pull/42" }, change: { content: "" } });
  const files = context.repositories.find((item) => item.repository === "acme/discussion").files.map((file) => file.path);
  for (const path of related) assert.ok(files.includes(path), `Missing relevant contract file: ${path}`);
  assert.ok(queries.includes("entityIds"));
  assert.ok(queries.includes("ENTITY_REMOVED"));
  assert.ok(queries.includes("ObjectMapping"));
});

test("workspace retrieval keeps catalog, supplied, zero-match and inaccessible repositories without ranking exclusions or global context drops", async () => {
  const calls = [];
  const manager = {
    getDefinition: () => ({ id: "fake", capability: "repository", toolMap: { inspect: "inspect", tree: "tree", list: "list", search: "search", read: "read" } }),
    getDefinitions: () => [],
    async call(_server, tool, args) {
      calls.push({ tool, args });
      if (tool === "list") return { repositories: Array.from({ length: 12 }, (_, index) => ({ id: `repo-${index}` })) };
      if (tool === "inspect") {
        if (args.repository === "blocked") throw new Error("Permission denied");
        return { repository: args.repository };
      }
      if (tool === "tree") return { files: [] };
      if (tool === "search") {
        if (args.repository === "explicit") throw new Error("Search unavailable");
        return { matches: args.repository === "repo-0" ? [] : Array.from({ length: 4 }, (_, index) => ({ repository: args.repository, path: `contract-${index}.js`, line: 570 })) };
      }
      if (tool === "read") {
        if (args.repository === "repo-1") throw new Error("Read denied");
        const start = args.startLine || 1;
        const lines = Array.from({ length: 75 }, (_, index) => `${start + index}: ${"source ".repeat(20)}`);
        return { repository: args.repository, path: args.path, startLine: start, endLine: start + 74, totalLines: 900, content: lines.join("\n") };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    }
  };
  const context = await retrieveRepositoryContext({
    manager,
    source: { serverId: "fake", repository: "primary", scope: "workspace", relatedRepositories: ["explicit", "blocked", "primary"], maxRepositories: 1, minDiscoveryScore: 100 },
    change: { type: "requirement", content: "Change ContractName." }
  });
  assert.equal(context.repositories.length, 15);
  assert.ok(JSON.stringify(context).length > 260000, "Exercise the old global context-dropping threshold.");
  assert.equal(context.coverage.repositoriesOmittedByContextBudget, 0);
  assert.ok(context.repositories.some((item) => item.repository === "repo-11" && item.files.length === 4));
  assert.equal(context.repositories.find((item) => item.repository === "repo-0").files.length, 0);
  assert.equal(context.repositories.find((item) => item.repository === "blocked").accessError, "Permission denied");
  assert.deepEqual(context.repositories.find((item) => item.repository === "explicit").search.errors, ["Search unavailable"]);
  assert.equal(context.coverage.files.find((item) => item.repository === "repo-1").failedReads.length, 4);
  assert.equal(calls.filter((item) => item.tool === "search").length, 14);
  assert.ok(calls.filter((item) => item.tool === "read").every((item) => item.args.startLine >= 530));
});

test("retrieval stops before repository access when cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(retrieveRepositoryContext({ manager: {}, source: {}, change: {}, signal: controller.signal }), { name: "AbortError" });
});

test("GitHub retrieval normalizes the catalog union, reads PR head hunks and reports missing patches", async () => {
  const calls = [];
  const manager = {
    getDefinition: () => ({ id: "github", capability: "github", toolMap: { inspect: "inspect", tree: "tree", list: "list", search: "search", read: "read", pullRequest: "pr" } }),
    getDefinitions: () => [],
    async call(_server, tool, args) {
      calls.push({ tool, args });
      if (tool === "pr") return { repository: "Org/Primary", headSha: "pr-head-sha", changedFiles: 2, files: [{ path: "deep.js", patch: "@@ -5,1 +750,1 @@\n-oldContract\n+ContractChanged" }, { path: "removed.js", status: "removed", patch: "" }] };
      if (tool === "list") return { repositories: [{ id: "Org/Listed" }] };
      if (tool === "inspect") return { repository: args.repository, defaultBranch: "main" };
      if (tool === "tree") return { files: [{ path: "package.json" }] };
      if (tool === "search") return { matches: [] };
      if (tool === "read") {
        if (args.path === "removed.js") throw new Error("Missing at PR head");
        const start = args.startLine || 1, end = args.endLine || 100;
        return { repository: args.repository, path: args.path, startLine: start, endLine: end, totalLines: 1000, content: Array.from({ length: end - start + 1 }, (_, index) => `${start + index}: ContractChanged`).join("\n") };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    }
  };
  const context = await retrieveRepositoryContext({
    manager,
    source: { serverId: "github", prUrl: "https://github.com/Org/Primary/pull/42", relatedRepositories: ["https://github.com/ORG/LISTED.git", "Org/Extra"] },
    change: { type: "pr", content: "" }
  });
  assert.deepEqual(context.repositories.map((item) => item.repository), ["org/primary", "org/listed", "org/extra"]);
  const changedRead = calls.find((item) => item.tool === "read" && item.args.path === "deep.js");
  assert.equal(changedRead.args.ref, "pr-head-sha");
  assert.ok(changedRead.args.startLine > 700);
  assert.ok(calls.filter((item) => item.tool === "read" && item.args.repository !== "org/primary").every((item) => item.args.ref === "main" && item.args.queries.length));
  assert.deepEqual(context.coverage.pullRequest.missingPatches, ["removed.js"]);
  assert.equal(context.coverage.files[0].failedReads[0].message, "Missing at PR head");
});

test("cancellation interrupts quota pacing before the next GitHub search", async () => {
  const controller = new AbortController();
  let searches = 0;
  const manager = {
    getDefinition: () => ({ id: "github", capability: "github", toolMap: { inspect: "inspect", tree: "tree", search: "search", pullRequest: "pr" } }),
    async call(_server, tool) {
      if (tool === "pr") return { repository: "org/primary", headSha: "head", title: "ContractChanged PayloadVersion", files: [] };
      if (tool === "inspect") return { repository: "org/primary", defaultBranch: "main" };
      if (tool === "tree") return { files: [] };
      if (tool === "search") {
        searches++;
        setTimeout(() => controller.abort(), 10);
        return { matches: [], rateLimit: { remaining: 0, resetAt: Date.now() + 10000 } };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    }
  };
  await assert.rejects(retrieveRepositoryContext({ manager, source: { serverId: "github", prUrl: "https://github.com/org/primary/pull/42", scope: "repository" }, change: { content: "" }, signal: controller.signal }), { name: "AbortError" });
  assert.equal(searches, 1);
});

test("pull-request metadata supplies discovery keywords when manual context is empty", () => {
  const fingerprint = buildPullRequestFingerprint(
    { title: "", content: "" },
    {
      title: "Preserve RecordDeleted compatibility during grouped deletion",
      body: "Apply per-record access policy and Data Mapping cleanup.",
      files: [{ path: "src/GroupedRecordDeletion.java", patch: "+emit RecordDeleted after permission checks" }]
    }
  );
  const keywords = extractKeywords(fingerprint);
  assert.ok(keywords.includes("RecordDeleted"));
  assert.ok(keywords.some((item) => item.toLowerCase() === "mapping"));
  assert.ok(keywords.some((item) => item.toLowerCase() === "access"));
});

test("GitHub comparisons and fork PRs use head evidence while retaining the primary repository identity", async () => {
  for (const isPr of [false, true]) {
    const calls = [];
    const manager = {
      cacheNamespace: `head-evidence-${isPr}`,
      getDefinition: () => ({ id: "github", capability: "github", toolMap: { inspect: "inspect", tree: "tree", search: "search", read: "read", owners: "owners", pullRequest: "pr", compare: "compare" } }),
      getDefinitions: () => [],
      async call(_id, tool, args) {
        calls.push({ tool, args });
        if (tool === "pr" || tool === "compare") return {
          repository: "org/project", headSha: "selected-head", ...(isPr ? { headRepository: "contributor/project" } : {}),
          files: [{ path: "contract.js", patch: "@@ -700 +700 @@\n-oldContract\n+ContractChanged" }]
        };
        if (tool === "inspect") return { repository: "org/project", defaultBranch: "main" };
        if (tool === "tree") return { ref: "selected-head", files: [] };
        if (tool === "search") return { matches: [] };
        if (tool === "owners") return { repository: args.repository, path: "", rules: [] };
        if (tool === "read") return { repository: args.repository, path: args.path, startLine: 700, endLine: 700, content: "700: ContractChanged" };
        throw new Error(`Unexpected tool: ${tool}`);
      }
    };
    const source = { serverId: "github", repository: "org/project", scope: "repository", ...(isPr ? { prUrl: "https://github.com/org/project/pull/42" } : { base: "main", head: "feature" }) };
    const context = await retrieveRepositoryContext({ manager, source, change: { content: "" } });
    assert.equal(context.ref, "selected-head");
    assert.equal(context.files[0].repository, "org/project");
    assert.ok(context.keywords.includes("ContractChanged"));
    const read = calls.find((item) => item.tool === "read");
    assert.equal(read.args.repository, isPr ? "contributor/project" : "org/project");
    assert.equal(read.args.ref, "selected-head");
    assert.ok(read.args.startLine > 600);
    assert.equal(context.repositories[0].owners.repository, "org/project");
  }
});
