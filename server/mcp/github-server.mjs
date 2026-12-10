import { startMcpServer } from "./server-kit.mjs";
import { pathToFileURL } from "node:url";

const token = process.env.GITHUB_TOKEN || "";

function configuredRepositories() {
  return [...new Set(String(process.env.GITHUB_REPOSITORIES || "").split(/[;,\r\n]+/).map((item) => item.trim()).filter(Boolean).map((item) => parseRepository(item).fullName))];
}

function parseRepository(value) {
  const input = String(value || "").trim().replace(/\.git$/, "");
  const urlMatch = input.match(/github\.com[/:]([^/]+)\/([^/#?]+)/i);
  const shortMatch = input.match(/^([^/\s]+)\/([^/\s]+)$/);
  const match = urlMatch || shortMatch;
  if (!match) throw new Error("Use a GitHub URL or owner/repository identifier.");
  return { owner: match[1], repo: match[2], fullName: `${match[1]}/${match[2]}` };
}

function parsePullRequest(value) {
  const match = String(value || "").match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
  if (!match) throw new Error("Use a full GitHub pull-request URL.");
  return { owner: match[1], repo: match[2], number: Number(match[3]), fullName: `${match[1]}/${match[2]}` };
}

async function github(endpoint, options = {}) {
  const headers = {
    Accept: options.accept || "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ImpactLens/2.0",
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
  const response = await fetch(`https://api.github.com${endpoint}`, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) {
    const body = await response.text();
    throw Object.assign(new Error(`GitHub ${response.status}: ${body.slice(0, 600)}`), { status: response.status });
  }
  const data = await response.json();
  if (endpoint.startsWith("/search/code?")) {
    const remaining = response.headers.get("x-ratelimit-remaining"), reset = response.headers.get("x-ratelimit-reset");
    data.rateLimit = remaining !== null && reset !== null ? { remaining: Number(remaining), resetAt: Number(reset) * 1000 } : null;
  }
  return data;
}

const tools = [
  { name: "github_list_repositories", description: "List GitHub repositories configured as the ImpactLens organization workspace.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "github_repository", description: "Read GitHub repository metadata and its default branch.", inputSchema: { type: "object", properties: { repository: { type: "string" } }, required: ["repository"], additionalProperties: false } },
  { name: "github_tree", description: "List source files in a GitHub repository at a branch, tag, or commit.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ref: { type: "string" }, maxFiles: { type: "integer", minimum: 1, maximum: 10000 } }, required: ["repository"], additionalProperties: false } },
  { name: "github_search_code", description: "Search code in a GitHub repository and return file evidence. Authentication is normally required.", inputSchema: { type: "object", properties: { repository: { type: "string" }, query: { type: "string" }, maxResults: { type: "integer", minimum: 1, maximum: 100 } }, required: ["repository", "query"], additionalProperties: false } },
  { name: "github_search_all", description: "Search every configured GitHub repository to discover cross-repository dependencies.", inputSchema: { type: "object", properties: { queries: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 12 }, repositories: { type: "array", items: { type: "string" }, maxItems: 50 }, maxResultsPerRepository: { type: "integer", minimum: 1, maximum: 30 } }, required: ["queries"], additionalProperties: false } },
  { name: "github_read_file", description: "Read a UTF-8 source file with line numbers, optionally centering the excerpt on a matching query.", inputSchema: { type: "object", properties: { repository: { type: "string" }, path: { type: "string" }, ref: { type: "string" }, queries: { type: "array", items: { type: "string" } }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 } }, required: ["repository", "path"], additionalProperties: false } },
  { name: "github_pull_request", description: "Read a pull request, changed files, and patches from GitHub.", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false } },
  { name: "github_compare", description: "Compare two refs in a GitHub repository.", inputSchema: { type: "object", properties: { repository: { type: "string" }, base: { type: "string" }, head: { type: "string" } }, required: ["repository", "base", "head"], additionalProperties: false } },
  { name: "github_codeowners", description: "Read CODEOWNERS rules from a GitHub repository.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ref: { type: "string" } }, required: ["repository"], additionalProperties: false } }
];

async function searchCode(repositoryValue, query, maxResults = 30) {
  const repository = parseRepository(repositoryValue);
  const limit = Math.min(Number(maxResults || 30), 100);
  const encodedQuery = encodeURIComponent(`${query} repo:${repository.fullName}`);
  const data = await github(`/search/code?q=${encodedQuery}&per_page=${limit}`, { accept: "application/vnd.github.text-match+json" });
  return {
    repository: repository.fullName,
    query,
    rateLimit: data.rateLimit,
    truncated: Boolean(data.incomplete_results) || Number(data.total_count || 0) > limit,
    matches: (data.items || []).map((item) => ({
      repository: repository.fullName,
      path: item.path,
      url: item.html_url,
      line: 1,
      text: (item.text_matches || []).map((match) => match.fragment || "").join("\n").slice(0, 900),
      matched: [query],
      textMatches: (item.text_matches || []).map((match) => ({ fragment: match.fragment || "", matches: match.matches || [] }))
    }))
  };
}

async function readCodeowners(repositoryValue, ref = "") {
  const repository = parseRepository(repositoryValue);
  for (const candidate of [".github/CODEOWNERS", "docs/CODEOWNERS", "CODEOWNERS"]) {
    try {
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const data = await github(`/repos/${repository.owner}/${repository.repo}/contents/${candidate}${query}`);
      if (data.type !== "file" || !data.content) continue;
      const content = Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8");
      const rules = content.split(/\r?\n/).map((line, index) => ({ text: line.trim(), line: index + 1 })).filter((entry) => entry.text && !entry.text.startsWith("#")).map((entry) => {
        const [pattern, ...owners] = entry.text.split(/\s+/);
        return { pattern, owners, line: entry.line };
      }).filter((rule) => rule.pattern && rule.owners.length);
      return { repository: repository.fullName, path: candidate, rules };
    } catch (error) { if (error.status !== 404) throw error; }
  }
  return { repository: repository.fullName, path: "", rules: [] };
}

export async function callTool(name, args) {
  if (name === "github_list_repositories") return { repositories: configuredRepositories().map((repository) => ({ id: repository, name: repository, git: true })) };
  if (name === "github_search_all") {
    const repositories = [...new Set((args.repositories?.length ? args.repositories : configuredRepositories()).map((item) => parseRepository(item).fullName))].slice(0, 50);
    const results = [];
    for (const repository of repositories) {
      const matches = [];
      let error = "";
      for (const query of args.queries.slice(0, 8)) {
        try { matches.push(...(await searchCode(repository, query, args.maxResultsPerRepository || 8)).matches); }
        catch (caught) { error = caught.message; break; }
      }
      results.push({ repository, matches, error });
    }
    return { queries: args.queries, repositories: results.map((result) => ({ repository: result.repository, matchCount: result.matches.length, error: result.error })), matches: results.flatMap((result) => result.matches) };
  }
  if (name === "github_pull_request") {
    const parsed = parsePullRequest(args.url);
    const pull = await github(`/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`);
    const files = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await github(`/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}/files?per_page=100&page=${page}`);
      files.push(...batch);
      if (batch.length < 100) break;
    }
    return {
      repository: parsed.fullName,
      number: parsed.number,
      title: pull.title,
      body: pull.body || "",
      state: pull.state,
      base: pull.base?.ref || "",
      head: pull.head?.ref || "",
      headSha: pull.head?.sha || "",
      headRepository: pull.head?.repo?.full_name || parsed.fullName,
      baseSha: pull.base?.sha || "",
      author: pull.user?.login || "",
      changedFiles: pull.changed_files || files.length,
      filesTruncated: (pull.changed_files || 0) > files.length,
      files: files.map((file) => ({ path: file.filename, previousPath: file.previous_filename || "", status: file.status, additions: file.additions, deletions: file.deletions, patch: (file.patch || "").slice(0, 60_000), patchTruncated: (file.patch || "").length > 60000 }))
    };
  }
  const repository = parseRepository(args.repository);
  if (name === "github_repository") {
    const data = await github(`/repos/${repository.owner}/${repository.repo}`);
    return { repository: repository.fullName, name: data.name, description: data.description || "", private: Boolean(data.private), defaultBranch: data.default_branch, language: data.language || "", size: data.size, url: data.html_url };
  }
  if (name === "github_tree") {
    let ref = args.ref;
    if (!ref) ref = (await github(`/repos/${repository.owner}/${repository.repo}`)).default_branch;
    const commit = await github(`/repos/${repository.owner}/${repository.repo}/commits/${encodeURIComponent(ref)}`);
    ref = commit.sha;
    const tree = await github(`/repos/${repository.owner}/${repository.repo}/git/trees/${commit.commit.tree.sha}?recursive=1`);
    const maxFiles = Math.min(Number(args.maxFiles || 4000), 10000);
    const files = (tree.tree || []).filter((item) => item.type === "blob").slice(0, maxFiles).map((item) => ({ path: item.path, size: item.size || 0, sha: item.sha }));
    return { repository: repository.fullName, ref, files, truncated: Boolean(tree.truncated) || files.length >= maxFiles };
  }
  if (name === "github_search_code") {
    return searchCode(repository.fullName, args.query, args.maxResults);
  }
  if (name === "github_read_file") {
    const query = args.ref ? `?ref=${encodeURIComponent(args.ref)}` : "";
    const data = await github(`/repos/${repository.owner}/${repository.repo}/contents/${args.path.split("/").map(encodeURIComponent).join("/")}${query}`);
    if (data.type !== "file" || !data.content) throw new Error("The requested GitHub path is not a readable file.");
    const content = Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8");
    const lines = content.split(/\r?\n/);
    const matchLine = args.queries?.length ? lines.findIndex((line) => args.queries.some((query) => query && line.toLowerCase().includes(query.toLowerCase()))) : -1;
    const start = Math.max(1, Number(args.startLine || (matchLine >= 0 ? Math.max(1, matchLine - 35) : 1)));
    const end = Math.min(lines.length, Number(args.endLine || start + 199));
    return { repository: repository.fullName, ref: args.ref || "default", path: args.path, startLine: start, endLine: end, totalLines: lines.length, content: lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n"), url: data.html_url };
  }
  if (name === "github_compare") {
    const data = await github(`/repos/${repository.owner}/${repository.repo}/compare/${encodeURIComponent(args.base)}...${encodeURIComponent(args.head)}`);
    return { repository: repository.fullName, base: args.base, head: args.head, headSha: data.head_commit?.sha || "", status: data.status, aheadBy: data.ahead_by, behindBy: data.behind_by, commits: data.total_commits, filesTruncated: (data.files || []).length >= 300, files: (data.files || []).map((file) => ({ path: file.filename, previousPath: file.previous_filename || "", status: file.status, additions: file.additions, deletions: file.deletions, patch: (file.patch || "").slice(0, 60_000), patchTruncated: (file.patch || "").length > 60000 })) };
  }
  if (name === "github_codeowners") return readCodeowners(repository.fullName, args.ref || "");
  throw new Error(`Unsupported tool: ${name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMcpServer({ name: "impactlens-github", version: "3.0.0", tools, callTool });
}
