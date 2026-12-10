import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startMcpServer } from "./server-kit.mjs";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ignoredDirectories = new Set([".git", "node_modules", "dist", "build", "target", "bin", "obj", ".idea", ".vscode", "coverage", ".next", ".gradle"]);
const ignoredFiles = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|jar|class|dll|exe|so|dylib|woff2?|ttf|lock)$/i;
const repositoryIndexes = new Map();
const languageByExtension = {
  ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript",
  ".java": "Java", ".kt": "Kotlin", ".cs": "C#", ".py": "Python", ".go": "Go", ".rs": "Rust",
  ".sql": "SQL", ".xml": "XML", ".yaml": "YAML", ".yml": "YAML", ".json": "JSON", ".proto": "Protobuf",
  ".avsc": "Avro", ".html": "HTML", ".css": "CSS", ".scss": "SCSS", ".md": "Markdown", ".sh": "Shell", ".ps1": "PowerShell"
};

function configuredRoots() {
  const explicit = (process.env.REPOSITORY_ROOTS || "").split(path.delimiter).map((item) => item.trim()).filter(Boolean).map((item) => path.resolve(item));
  return [...new Set(explicit)];
}

async function isDirectory(target) {
  try { return (await fs.stat(target)).isDirectory(); } catch { return false; }
}

async function discoverRepositories() {
  const candidates = [];
  for (const root of configuredRoots()) {
    if (!(await isDirectory(root))) throw new Error(`Configured repository directory is unavailable: ${root}`);
    candidates.push(root);
  }
  const dropFolder = path.join(projectRoot, "data", "repositories");
  if (await isDirectory(dropFolder)) {
    for (const entry of await fs.readdir(dropFolder, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(path.join(dropFolder, entry.name));
    }
  }
  const used = new Map();
  return [...new Set(candidates.map((item) => path.resolve(item)))].map((root) => {
    const base = path.basename(root) || "repository";
    const count = (used.get(base) || 0) + 1;
    used.set(base, count);
    return { id: count === 1 ? base : `${base}-${count}`, name: base, root };
  });
}

async function getRepository(repository) {
  const repositories = await discoverRepositories();
  const match = repositories.find((item) => item.id === repository || item.name === repository || path.resolve(repository || "") === item.root);
  if (!match) throw new Error(`Repository is not configured: ${repository}`);
  return match;
}

function safePath(root, relativePath = "") {
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Requested path is outside the configured repository.");
  return target;
}

async function walk(root, options = {}) {
  const maxFiles = Math.min(Number(options.maxFiles || 2000), 10000);
  if (options.ref) {
    const listing = await git(root, ["ls-tree", "-r", "-l", "-z", options.ref]);
    return listing.split("\0").filter(Boolean).flatMap((entry) => {
      const match = entry.match(/^\d+ blob ([a-f\d]+)\s+(\d+)\t([\s\S]+)$/);
      if (!match) return [];
      const [, sha, size, name] = match;
      if (Number(size) > 2_000_000 || ignoredFiles.test(name) || name.split("/").some((part) => ignoredDirectories.has(part) || (part.startsWith(".") && part !== ".github"))) return [];
      return [{ path: name, sha, size: Number(size), extension: path.extname(name).toLowerCase() }];
    }).slice(0, maxFiles);
  }
  const files = [];
  async function visit(directory) {
    if (files.length >= maxFiles) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.name.startsWith(".") && entry.name !== ".github") continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) await visit(absolute);
      } else if (entry.isFile() && !ignoredFiles.test(entry.name)) {
        const stat = await fs.stat(absolute);
        if (stat.size <= 2_000_000) files.push({ path: path.relative(root, absolute).replaceAll("\\", "/"), size: stat.size, extension: path.extname(entry.name).toLowerCase() });
      }
    }
  }
  await visit(root);
  return files;
}

async function buildIndex(repository, force = false, ref = "") {
  const key = JSON.stringify([repository.root, ref]);
  const existing = repositoryIndexes.get(key);
  if (!force && existing && Date.now() - existing.createdAt < 5 * 60 * 1000) return existing;
  const files = await walk(repository.root, { maxFiles: 10000, ref });
  const documents = [];
  const failedReads = [];
  let skippedFiles = 0;
  let indexedBytes = 0;
  const maxIndexBytes = 48 * 1024 * 1024;
  const selected = [];
  for (const file of files) {
    if (indexedBytes + file.size > maxIndexBytes || file.size > 800_000) { skippedFiles++; continue; }
    selected.push(file);
    indexedBytes += file.size;
  }
  const snapshot = ref ? await readRevisionFiles(repository, selected) : null;
  for (const [index, file] of selected.entries()) {
    try {
      const content = snapshot ? snapshot[index] : await readSource(repository, file.path);
      if (content.includes("\0")) { skippedFiles++; continue; }
      documents.push({ path: file.path, lines: content.split(/\r?\n/) });
    } catch (error) { failedReads.push({ path: file.path, message: error.message }); }
  }
  const index = { createdAt: Date.now(), documents, indexedBytes, fileCount: files.length, skippedFiles, failedReads, truncated: skippedFiles > 0 || failedReads.length > 0 || files.length >= 10000 };
  repositoryIndexes.set(key, index);
  return index;
}

async function readRevisionFiles(repository, files) {
  if (!files.length) return [];
  const request = execFileAsync("git", ["--no-pager", "cat-file", "--batch"], { cwd: repository.root, windowsHide: true, encoding: "buffer", maxBuffer: 56 * 1024 * 1024, timeout: 30000 });
  let inputError;
  request.child.stdin.on("error", (error) => { inputError = error; request.child.kill(); });
  request.child.stdin.end(files.map((file) => file.sha).join("\n") + "\n");
  const { stdout } = await request.catch((error) => { throw inputError || error; });
  let offset = 0;
  return files.map(() => {
    const newline = stdout.indexOf(10, offset);
    const header = stdout.subarray(offset, newline).toString("ascii").match(/^[a-f\d]+ blob (\d+)$/);
    if (newline < 0 || !header) throw new Error("Git returned an invalid source snapshot.");
    const start = newline + 1, end = start + Number(header[1]);
    if (end >= stdout.length) throw new Error("Git returned an incomplete source snapshot.");
    offset = end + 1;
    return stdout.subarray(start, end).toString("utf8");
  });
}

async function git(repositoryRoot, args) {
  try {
    const { stdout } = await execFileAsync("git", ["--no-pager", ...args], { cwd: repositoryRoot, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
    return stdout;
  } catch (error) {
    throw new Error(`Git command failed: ${error.stderr || error.message}`.trim());
  }
}

async function resolveRef(repository, ref) {
  return (await git(repository.root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
}

async function readSource(repository, filePath, ref = "") {
  const absolute = safePath(repository.root, filePath);
  const relative = path.relative(repository.root, absolute).replaceAll("\\", "/");
  return ref ? git(repository.root, ["show", `${ref}:${relative}`]) : fs.readFile(absolute, "utf8");
}

const refProperty = { ref: { type: "string", description: "Branch, tag or commit. Omit to read the current working tree." } };
const tools = [
  { name: "repo_list", description: "List local repositories explicitly available to ImpactLens.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "repo_catalog", description: "Build an organization-level catalog of every local repository available to ImpactLens.", inputSchema: { type: "object", properties: { refresh: { type: "boolean" } }, additionalProperties: false } },
  { name: "repo_inspect", description: "Detect languages, frameworks, repository metadata, and important files.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ...refProperty }, required: ["repository"], additionalProperties: false } },
  { name: "repo_index", description: "Build or refresh the in-memory searchable source index for a local repository.", inputSchema: { type: "object", properties: { repository: { type: "string" }, force: { type: "boolean" }, ...refProperty }, required: ["repository"], additionalProperties: false } },
  { name: "repo_tree", description: "List searchable files in a local repository.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ...refProperty, maxFiles: { type: "integer", minimum: 1, maximum: 10000 } }, required: ["repository"], additionalProperties: false } },
  { name: "repo_search", description: "Search source files for symbols or phrases and return file/line evidence.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ...refProperty, queries: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 }, maxResults: { type: "integer", minimum: 1, maximum: 200 } }, required: ["repository", "queries"], additionalProperties: false } },
  { name: "repo_search_all", description: "Search every configured repository for symbols or phrases to discover cross-repository dependencies.", inputSchema: { type: "object", properties: { queries: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 }, repositories: { type: "array", items: { type: "string" }, maxItems: 100 }, maxResultsPerRepository: { type: "integer", minimum: 1, maximum: 100 } }, required: ["queries"], additionalProperties: false } },
  { name: "repo_read_file", description: "Read an allowed source file with line numbers.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ...refProperty, path: { type: "string" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 } }, required: ["repository", "path"], additionalProperties: false } },
  { name: "repo_git_diff", description: "Read a Git diff between refs, or current working-tree changes when refs are omitted.", inputSchema: { type: "object", properties: { repository: { type: "string" }, base: { type: "string" }, head: { type: "string" }, path: { type: "string" } }, required: ["repository"], additionalProperties: false } },
  { name: "repo_codeowners", description: "Read repository ownership rules from a CODEOWNERS file.", inputSchema: { type: "object", properties: { repository: { type: "string" }, ...refProperty }, required: ["repository"], additionalProperties: false } }
];

async function inspectRepository(repository, ref = "") {
  const files = await walk(repository.root, { maxFiles: 5000, ref });
  const languageCounts = {};
  for (const file of files) {
    const language = languageByExtension[file.extension] || "Other";
    languageCounts[language] = (languageCounts[language] || 0) + 1;
  }
  let branch = "";
  let remote = "";
  if (await isDirectory(path.join(repository.root, ".git"))) {
    try { branch = (await git(repository.root, ["branch", "--show-current"])).trim(); } catch {}
    try { remote = (await git(repository.root, ["remote", "get-url", "origin"])).trim(); } catch {}
  }
  const keyFiles = files.filter((file) => /(^|\/)(pom\.xml|build\.gradle|package\.json|openapi.*\.(ya?ml|json)|.*\.proto|.*\.avsc|docker-compose.*|readme.*)$/i.test(file.path)).slice(0, 40).map((file) => file.path);
  return { repository: repository.id, name: repository.name, path: repository.root, branch, ref: ref || "working-tree", remote, fileCount: files.length, languages: languageCounts, keyFiles };
}

async function searchRepository(repository, rawQueries, rawLimit = 80, ref = "") {
  const queries = [...new Set((rawQueries || []).map((item) => String(item).trim()).filter(Boolean))].slice(0, 20);
  const index = await buildIndex(repository, false, ref);
  const matches = [];
  const maxResults = Math.min(Number(rawLimit || 80), 200);
  for (const document of index.documents) {
    let best = null;
    for (let lineIndex = 0; lineIndex < document.lines.length; lineIndex++) {
      const line = document.lines[lineIndex];
      const normalized = line.toLowerCase();
      const matched = queries.filter((query) => normalized.includes(query.toLowerCase()));
      if (matched.length && (!best || matched.length > best.matched.length)) best = { repository: repository.id, path: document.path, line: lineIndex + 1, text: line.trim().slice(0, 500), matched };
    }
    if (best) matches.push(best);
  }
  matches.sort((a, b) => b.matched.length - a.matched.length || a.path.localeCompare(b.path));
  return { repository: repository.id, queries, matches: matches.slice(0, maxResults), matchedFiles: matches.length, truncated: matches.length > maxResults || index.truncated, indexedFiles: index.documents.length, skippedFiles: index.skippedFiles, errors: index.failedReads.map((item) => `${item.path}: ${item.message}`) };
}

async function readCodeowners(repository, ref = "") {
  const candidates = [".github/CODEOWNERS", "docs/CODEOWNERS", "CODEOWNERS"];
  const tracked = ref ? new Set((await walk(repository.root, { ref, maxFiles: 10000 })).map((file) => file.path)) : null;
  for (const candidate of candidates) {
    if (tracked && !tracked.has(candidate)) continue;
    try {
      const content = await readSource(repository, candidate, ref);
      const rules = content.split(/\r?\n/).map((line, index) => ({ text: line.trim(), line: index + 1 })).filter((entry) => entry.text && !entry.text.startsWith("#")).map((entry) => {
        const [pattern, ...owners] = entry.text.split(/\s+/);
        return { pattern, owners, line: entry.line };
      }).filter((rule) => rule.pattern && rule.owners.length);
      return { repository: repository.id, path: candidate, rules };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return { repository: repository.id, path: "", rules: [] };
}

async function callTool(name, args) {
  if (name === "repo_list") {
    const repositories = await discoverRepositories();
    return { repositories: await Promise.all(repositories.map(async (repo) => ({ id: repo.id, name: repo.name, path: repo.root, git: await isDirectory(path.join(repo.root, ".git")) }))) };
  }
  if (name === "repo_catalog") {
    const repositories = await discoverRepositories();
    if (args.refresh) repositoryIndexes.clear();
    return { generatedAt: new Date().toISOString(), repositories: await Promise.all(repositories.map((repository) => inspectRepository(repository))) };
  }
  if (name === "repo_search_all") {
    const repositories = await discoverRepositories();
    const requested = new Set((args.repositories || []).map(String));
    const selected = requested.size ? repositories.filter((repo) => requested.has(repo.id) || requested.has(repo.name)) : repositories;
    const results = await Promise.all(selected.map((repository) => searchRepository(repository, args.queries, args.maxResultsPerRepository || 40).catch((error) => ({ repository: repository.id, queries: args.queries, matches: [], error: error.message }))));
    return { queries: args.queries, repositories: results.map((result) => ({ repository: result.repository, matchCount: result.matches.length, error: result.error || "" })), matches: results.flatMap((result) => result.matches) };
  }
  const repository = await getRepository(args.repository);
  const ref = args.ref ? await resolveRef(repository, args.ref) : "";
  if (name === "repo_tree") {
    const files = await walk(repository.root, { maxFiles: args.maxFiles, ref });
    return { repository: repository.id, ref: ref || "working-tree", files, truncated: files.length >= Number(args.maxFiles || 2000) };
  }
  if (name === "repo_inspect") {
    return inspectRepository(repository, ref);
  }
  if (name === "repo_index") {
    const index = await buildIndex(repository, Boolean(args.force), ref);
    return { repository: repository.id, indexedFiles: index.documents.length, discoveredFiles: index.fileCount, indexedBytes: index.indexedBytes, truncated: index.truncated, refreshedAt: new Date(index.createdAt).toISOString() };
  }
  if (name === "repo_search") {
    return searchRepository(repository, args.queries, args.maxResults, ref);
  }
  if (name === "repo_read_file") {
    const content = await readSource(repository, args.path, ref);
    const contentLines = content.split(/\r?\n/);
    const start = Math.max(1, Number(args.startLine || 1));
    const end = Math.min(contentLines.length, Number(args.endLine || Math.min(start + 199, contentLines.length)));
    const excerpt = contentLines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n");
    return { repository: repository.id, ref: ref || "working-tree", path: args.path.replaceAll("\\", "/"), startLine: start, endLine: end, totalLines: contentLines.length, content: excerpt };
  }
  if (name === "repo_git_diff") {
    const commandArgs = ["diff", "--no-ext-diff", "--no-textconv", "--unified=40"];
    if (Boolean(args.base) !== Boolean(args.head)) throw new Error("Provide both base and head for a comparison.");
    const base = args.base ? await resolveRef(repository, args.base) : "";
    const head = args.head ? await resolveRef(repository, args.head) : "";
    if (base && head) commandArgs.push(`${base}...${head}`);
    if (args.path) commandArgs.push("--", args.path);
    const diff = await git(repository.root, commandArgs);
    return { repository: repository.id, base: base || "working-tree", head, diff: diff.slice(0, 750_000), truncated: diff.length > 750_000 };
  }
  if (name === "repo_codeowners") return readCodeowners(repository, ref);
  throw new Error(`Unsupported tool: ${name}`);
}

startMcpServer({ name: "impactlens-local-repositories", version: "3.0.0", tools, callTool });
