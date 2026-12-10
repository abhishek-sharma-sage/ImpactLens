import test from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../server/mcp/github-server.mjs";

test("GitHub search exposes quota pacing and truncation metadata", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ total_count: 100, items: [] }, { headers: { "x-ratelimit-remaining": "2", "x-ratelimit-reset": "2000000000" } });
  try {
    const result = await callTool("github_search_code", { repository: "example/demo", query: "ContractChanged", maxResults: 30 });
    assert.deepEqual(result.rateLimit, { remaining: 2, resetAt: 2000000000000 });
    assert.equal(result.truncated, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub PR retrieval paginates changed files beyond 100 and retains base/head metadata", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    if (!String(url).includes("/files?")) return Response.json({ changed_files: 101, base: { sha: "base-sha" }, head: { sha: "head-sha" } });
    const page = new URL(url).searchParams.get("page");
    return Response.json(Array.from({ length: page === "1" ? 100 : 1 }, (_, index) => ({ filename: `file-${page}-${index}.js`, patch: "@@ -1 +1 @@\n-old\n+new" })));
  };
  try {
    const result = await callTool("github_pull_request", { url: "https://github.com/example/demo/pull/42" });
    assert.equal(result.files.length, 101);
    assert.equal(result.baseSha, "base-sha");
    assert.equal(result.headSha, "head-sha");
    assert.equal(result.filesTruncated, false);
    assert.equal(requests.length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub read excerpts locate a real matching line instead of always reading the file header", async () => {
  const originalFetch = globalThis.fetch;
  const lines = Array.from({ length: 900 }, (_, index) => index === 700 ? "consume ContractChanged" : "// other source");
  globalThis.fetch = async () => Response.json({ type: "file", content: Buffer.from(lines.join("\n")).toString("base64") });
  try {
    const result = await callTool("github_read_file", { repository: "example/demo", path: "consumer.js", queries: ["ContractChanged"] });
    assert.ok(result.startLine > 600);
    assert.ok(result.content.includes("701: consume ContractChanged"));
    const exact = await callTool("github_read_file", { repository: "example/demo", path: "consumer.js", queries: ["ContractChanged"], startLine: 10, endLine: 20 });
    assert.equal(exact.startLine, 10);
    assert.equal(exact.endLine, 20);
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub branch names resolve to an immutable commit before listing source files", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    if (String(url).includes("/commits/")) return Response.json({ sha: "selected-commit", commit: { tree: { sha: "selected-tree" } } });
    return Response.json({ tree: [{ type: "blob", path: "contract.js" }] });
  };
  try {
    const result = await callTool("github_tree", { repository: "example/project", ref: "feature/contracts" });
    assert.ok(requests[0].endsWith("/commits/feature%2Fcontracts"));
    assert.ok(requests[1].endsWith("/git/trees/selected-tree?recursive=1"));
    assert.equal(result.ref, "selected-commit");
    assert.equal(result.files[0].path, "contract.js");
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub comparisons retain the head commit and disclose truncated patches and file lists", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    head_commit: { sha: "head-commit" },
    files: Array.from({ length: 300 }, (_, index) => ({ filename: `file-${index}.js`, patch: "x".repeat(60001) }))
  });
  try {
    const result = await callTool("github_compare", { repository: "example/project", base: "main", head: "feature" });
    assert.equal(result.headSha, "head-commit");
    assert.equal(result.filesTruncated, true);
    assert.equal(result.files[0].patchTruncated, true);
    assert.equal(result.files[0].patch.length, 60000);
  } finally { globalThis.fetch = originalFetch; }
});
