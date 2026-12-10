import { setTimeout as delay } from "node:timers/promises";

const treeCache = new Map();
const githubSearchSchedule = new WeakMap();
const CACHE_TTL_MS = 5 * 60 * 1000;
const stopWords = new Set(["about", "above", "after", "again", "also", "and", "before", "being", "change", "changing", "could", "from", "have", "into", "must", "should", "system", "that", "their", "then", "there", "these", "this", "through", "update", "when", "where", "which", "with", "without", "would", "want", "will", "make", "code", "field", "value", "type", "using", "something"]);
const languageWords = new Set(["string", "strings", "integer", "boolean", "long", "double", "float", "void", "public", "private", "protected", "static", "final", "return", "class", "new", "import", "package", "var", "const", "let", "function", "export", "null", "true", "false", "context", "override", "list", "map", "set", "optional", "lombok", "java", "util", "org", "com"]);

export function extractKeywords(text) {
  const content = String(text);
  const identifiers = content.match(/\b[A-Za-z_][A-Za-z0-9_.-]{2,}\b/g) || [];
  const literals = new Set([...content.matchAll(/(["'`])([A-Za-z_][A-Za-z0-9_.-]{2,80})\1/g)].map((match) => match[2]));
  const discriminators = new Set([...content.matchAll(/\b(?:setEventType|setTopicName|eventType|event_type|event-type|topicName|topic_name|topic-name|topic)["'`]?\s*(?:\(\s*|[:=]\s*)(?:\w+\.)*["'`]?([A-Za-z_][A-Za-z0-9_.-]{2,80})/g)].map((match) => match[1]));
  const fieldKeys = new Set([...content.matchAll(/\bput\s*\(\s*["'`]([A-Za-z_][A-Za-z0-9_]{2,80})["'`]\s*,|["'`]([A-Za-z_][A-Za-z0-9_]{2,80})["'`]\s*:/g)].map((match) => match[1] || match[2]));
  const counts = new Map();
  for (const identifier of identifiers) {
    const token = identifier.replace(/^[.-]+|[.-]+$/g, "");
    for (const term of new Set([token, token.split(".").at(-1)])) {
      if (term.length < 3 || stopWords.has(term.toLowerCase()) || languageWords.has(term.split(".").at(-1).toLowerCase()) || /^https?$/.test(term)) continue;
      counts.set(term, (counts.get(term) || 0) + 1);
    }
  }
  const scored = new Map();
  for (const [term, count] of counts) {
    let score = Math.min(count, 4);
    if (/[A-Z_]/.test(term)) score += 3;
    if (/^[A-Z][A-Z0-9_]+$/.test(term)) score += 4;
    if (literals.has(term)) score += 8;
    if (discriminators.has(term)) score += 16;
    if (fieldKeys.has(term)) score += 12;
    if (/permission|access|event|api|schema|contract|policy/i.test(term)) score += 2;
    scored.set(term, score);
  }
  return [...scored.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, 12).map(([value]) => value);
}

export function buildPullRequestFingerprint(change = {}, pullRequest = null) {
  if (!pullRequest) return `${change.content || ""}\n${change.title || ""}`;
  const files = pullRequest.files || [];
  const production = files.filter((file) => !/(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|(?:\.test|\.spec)\.[^.]+$|(?:Test|Tests|Spec)\.[^.]+$/.test(file.path));
  const discoveryFiles = production.length ? production : files;
  return [
    change.title || "",
    change.content || "",
    pullRequest.title || "",
    pullRequest.body || "",
    files.map((file) => file.path).join("\n"),
    discoveryFiles.map((file) => String(file.patch || "").slice(0, 6000)).join("\n")
  ].filter(Boolean).join("\n");
}

function changedPathsFromText(text) {
  const paths = new Set();
  for (const match of String(text).matchAll(/^(?:diff --git a\/[^\s]+ b\/([^\s]+)|\+\+\+ b\/([^\s]+)|--- a\/([^\s]+))/gm)) paths.add(match[1] || match[2] || match[3]);
  return [...paths].filter(Boolean).slice(0, 40);
}

function changedFilesFromText(text, repository) {
  return String(text).split(/(?=^diff --git )/m).flatMap((patch) => changedPathsFromText(patch).map((path) => ({
    repository, path, patch, line: Number(patch.match(/@@ .*?\+(\d+)/)?.[1] || 1)
  })));
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  return items.filter((item) => { const key = keyFn(item); if (seen.has(key)) return false; seen.add(key); return true; });
}

function repositoryAliases(repository) {
  const leaf = repository.split("/").at(-1);
  const words = leaf.split(/[-_.]/).filter((word) => word.length > 2 && !["service", "services", "backend"].includes(word.toLowerCase()));
  return words.length ? [leaf, words.join("-"), words.map((word) => word[0].toUpperCase() + word.slice(1)).join("")] : [leaf];
}

function fileCandidates(matches, tree, keywords) {
  const normalize = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const terms = [...new Set(keywords.filter((term) => !languageWords.has(term.toLowerCase())).map(normalize))].filter((term) => term.length >= 3);
  const configuration = /(?:^|\/)(?:application[^/]*\.(?:ya?ml|properties)|[^/]*(?:Kafka|Event|Messaging)Properties\.java|pom\.xml|package\.json|build\.gradle)$/i;
  const contract = /consumer|producer|handler|payload|client|schema|contract|openapi|\.proto$|\.avsc$/i;
  const pathScore = (path) => {
    const name = normalize(path.split("/").at(-1));
    const full = normalize(path);
    return terms.reduce((sum, term) => sum + (name.includes(term) ? 20 : full.includes(term) ? 8 : 0), 0);
  };
  const supportingFiles = tree.filter((file) => pathScore(file.path) || configuration.test(file.path) || contract.test(file.path));
  return uniqueBy([...matches, ...supportingFiles], (item) => item.path)
    .map((item) => ({
      ...item,
      relevance: pathScore(item.path) + (configuration.test(item.path) ? 6 : 0) + (contract.test(item.path) ? 4 : 0)
        + 2 * new Set((item.matched || []).map(normalize).filter((term) => terms.includes(term))).size
    }))
    .sort((a, b) => b.relevance - a.relevance || a.path.localeCompare(b.path));
}

function githubRepository(value) {
  return String(value).trim().replace(/^.*github\.com[/:]/i, "").replace(/\.git\/?$/, "").replace(/\/$/, "").toLowerCase();
}

async function cached(key, loader) {
  if (treeCache.size > 100) treeCache.clear();
  const existing = treeCache.get(key);
  if (existing && Date.now() - existing.createdAt < CACHE_TTL_MS) return existing.value;
  const value = await loader();
  treeCache.set(key, { createdAt: Date.now(), value });
  return value;
}

async function optionalCall(manager, definition, mapKey, args, fallback = null) {
  const tool = definition.toolMap?.[mapKey];
  if (!tool) return fallback;
  try { return await manager.call(definition.id, tool, args); } catch (error) { return { ...fallback, error: error.message }; }
}

async function searchGitHub(manager, definition, args, signal) {
  const wait = Math.max(0, (githubSearchSchedule.get(manager) || 0) - Date.now());
  if (wait) await delay(wait, undefined, { signal });
  signal?.throwIfAborted();
  const result = await manager.call(definition.id, definition.toolMap.search, args);
  const rate = result.rateLimit;
  if (rate && Number.isFinite(rate.remaining) && Number.isFinite(rate.resetAt)) {
    const interval = Math.max(0, rate.resetAt - Date.now()) / Math.max(1, rate.remaining);
    githubSearchSchedule.set(manager, Date.now() + Math.ceil(interval) + 250);
  }
  return result;
}

async function retrieveLocalPrimary(manager, definition, source, change, keywords, signal) {
  const map = definition.toolMap;
  const repository = source.repository;
  if (!repository) throw new Error("Select the repository containing the proposed change.");
  let diff = null;
  if (source.base || source.head) {
    if (!map.diff) throw new Error("The selected MCP server does not support comparisons.");
    diff = await manager.call(definition.id, map.diff, { repository, base: source.base || "", head: source.head || "" });
  }
  const requestedRef = diff?.head || source.head || source.ref || "";
  const inspect = await manager.call(definition.id, map.inspect, { repository, ...(requestedRef ? { ref: requestedRef } : {}) });
  const ref = requestedRef ? inspect.ref || requestedRef : "";
  const target = { repository, ...(ref ? { ref } : {}) };
  signal?.throwIfAborted();
  const index = map.index ? await manager.call(definition.id, map.index, { ...target, force: false }) : null;
  signal?.throwIfAborted();
  const tree = await manager.call(definition.id, map.tree, { ...target, maxFiles: 10000 });
  signal?.throwIfAborted();
  if (diff?.diff) keywords = extractKeywords(`${change.content || ""}\n${change.title || ""}\n${diff.diff}`);
  const search = await manager.call(definition.id, map.search, { ...target, queries: keywords.length ? keywords : [repository], maxResults: 120 });
  signal?.throwIfAborted();
  const allCandidates = uniqueBy([
    ...changedFilesFromText(diff?.diff || "", repository),
    ...changedFilesFromText(change.content, repository),
    ...fileCandidates(search.matches || [], tree.files || [], keywords)
  ], (item) => item.path);
  const candidates = allCandidates.slice(0, 16);
  const files = [], readErrors = [];
  for (const item of candidates) {
    signal?.throwIfAborted();
    try { files.push(await manager.call(definition.id, map.read, { ...target, path: item.path, startLine: Math.max(1, Number(item.line || 1) - 35), endLine: Math.max(100, Number(item.line || 1) + 75) })); }
    catch (error) { readErrors.push({ path: item.path, message: error.message }); }
  }
  const owners = await optionalCall(manager, definition, "owners", target, { repository, path: "", rules: [] });
  return { sourceKind: "local", repository, ref: ref || "working-tree", inspect, index, owners, readErrors, candidateFilesOmitted: Math.max(0, allCandidates.length - candidates.length), tree: { fileCount: tree.files?.length || 0, truncated: tree.truncated, sample: (tree.files || []).slice(0, 400) }, diff, search, files, keywords };
}

async function retrieveGitHubPrimary(manager, definition, source, change, keywords, signal) {
  const map = definition.toolMap;
  let repository = source.repository;
  let ref = source.ref || "";
  let pullRequest = null;
  if (source.prUrl) {
    pullRequest = await manager.call(definition.id, map.pullRequest, { url: source.prUrl });
    repository = pullRequest.repository;
    ref = pullRequest.headSha || pullRequest.head;
  }
  let effectiveKeywords = pullRequest ? extractKeywords(buildPullRequestFingerprint(change, pullRequest)) : keywords;
  if (!repository) throw new Error("Enter a GitHub repository or pull-request URL.");
  const inspect = await manager.call(definition.id, map.inspect, { repository });
  signal?.throwIfAborted();
  repository = githubRepository(inspect.repository || repository);
  if (!ref) ref = inspect.defaultBranch;
  const searchErrors = [];
  if (!pullRequest && source.base && source.head) {
    if (!map.compare) throw new Error("The selected MCP server does not support comparisons.");
    try {
      const comparison = await manager.call(definition.id, map.compare, { repository, base: source.base, head: source.head });
      pullRequest = { ...comparison, repository, base: source.base, head: source.head, files: comparison.files || [] };
      ref = comparison.headSha || source.head;
      effectiveKeywords = extractKeywords(buildPullRequestFingerprint(change, pullRequest));
    } catch (error) { throw new Error(`Could not retrieve the requested comparison: ${error.message}`); }
  }
  const evidenceRepository = pullRequest?.headRepository || repository;
  const tree = await cached(`${manager.cacheNamespace || "local"}:${definition.id}:${evidenceRepository}:${ref}:tree`, () => manager.call(definition.id, map.tree, { repository: evidenceRepository, ref, maxFiles: 10000 }));
  ref = tree.ref || ref;
  const searchMatches = [];
  let searchTruncated = false;
  for (const keyword of effectiveKeywords) {
    signal?.throwIfAborted();
    try {
      const result = await searchGitHub(manager, definition, { repository, query: keyword, maxResults: 30 }, signal);
      searchTruncated ||= Boolean(result.truncated);
      searchMatches.push(...(result.matches || []));
    } catch (error) { searchErrors.push(error.message); break; }
  }
  signal?.throwIfAborted();
  const changedFiles = (pullRequest?.files || []).map((file) => ({ repository, path: file.path, line: 1, patch: file.patch, text: `Changed file: ${file.status || "modified"} +${file.additions || 0} -${file.deletions || 0}` }));
  const allCandidates = uniqueBy([...changedFiles, ...changedFilesFromText(change.content, repository), ...fileCandidates(searchMatches, tree.files || [], effectiveKeywords)], (item) => item.path);
  const candidates = allCandidates.slice(0, 32);
  const files = [];
  const readErrors = [];
  for (const item of candidates) {
    signal?.throwIfAborted();
    const changedLine = Number(String(item.patch || "").match(/@@ .*?\+(\d+)/)?.[1] || item.line || 1);
    try {
      const file = await manager.call(definition.id, map.read, { repository: evidenceRepository, path: item.path, ref, ...(item.patch ? { startLine: Math.max(1, changedLine - 35), endLine: Math.max(200, changedLine + 150) } : { queries: effectiveKeywords }) });
      files.push({ ...file, repository });
    } catch (error) { readErrors.push({ path: item.path, message: error.message }); }
  }
  const owners = await optionalCall(manager, definition, "owners", { repository: evidenceRepository, ref }, { repository, path: "", rules: [] });
  if (owners) owners.repository = repository;
  return { sourceKind: "github", repository, ref, inspect, owners, readErrors, candidateFilesOmitted: Math.max(0, allCandidates.length - candidates.length), changedFileCount: pullRequest?.changedFiles || pullRequest?.files?.length || 0, tree: { fileCount: tree.files?.length || 0, truncated: tree.truncated, sample: (tree.files || []).slice(0, 400) }, pullRequest, search: { queries: effectiveKeywords, matches: searchMatches, truncated: searchTruncated, errors: searchErrors }, files, keywords: effectiveKeywords };
}

async function retrieveCandidate(manager, definition, repository, keywords, primary, signal) {
  const result = { sourceKind: primary.sourceKind, repository, role: "candidate", files: [], readErrors: [], search: { queries: keywords, matches: [], errors: [] } };
  const map = definition.toolMap;
  signal?.throwIfAborted();
  try { result.inspect = await manager.call(definition.id, map.inspect, { repository }); }
  catch (error) { return { ...result, accessError: error.message }; }
  signal?.throwIfAborted();
  result.ref = definition.capability === "github" ? result.inspect.defaultBranch : "working-tree";
  let tree = { files: [] };
  try { tree = await manager.call(definition.id, map.tree, { repository, ...(definition.capability === "github" ? { ref: result.ref } : {}), maxFiles: 10000 }); }
  catch (error) { result.search.errors.push(`File listing: ${error.message}`); }
  signal?.throwIfAborted();
  if (definition.capability === "github" && tree.ref) result.ref = tree.ref;
  result.tree = { fileCount: tree.files?.length || 0, truncated: tree.truncated, sample: tree.files.slice(0, 200) };
  if (definition.capability === "github") {
    for (const keyword of keywords) {
      signal?.throwIfAborted();
      try {
        const found = await searchGitHub(manager, definition, { repository, query: keyword, maxResults: 30 }, signal);
        result.search.matches.push(...found.matches);
        result.search.truncated ||= Boolean(found.truncated);
      }
      catch (error) { result.search.errors.push(error.message); break; }
    }
  } else {
    try { result.search = { ...result.search, ...await manager.call(definition.id, map.search, { repository, queries: keywords, maxResults: 120 }) }; }
    catch (error) { result.search.errors.push(error.message); }
  }
  signal?.throwIfAborted();
  const candidates = fileCandidates(result.search.matches, tree.files, keywords);
  result.candidateFilesOmitted = Math.max(0, candidates.length - 16);
  for (const item of candidates.slice(0, 16)) {
    signal?.throwIfAborted();
    try {
      result.files.push(await manager.call(definition.id, map.read, {
        repository, path: item.path,
        ...(definition.capability === "github" ? { ref: result.ref, queries: keywords } : { startLine: Math.max(1, (item.line || 1) - 40), endLine: Math.max(200, (item.line || 1) + 150) })
      }));
    } catch (error) { result.readErrors.push({ path: item.path, message: error.message }); }
  }
  result.owners = await optionalCall(manager, definition, "owners", { repository, ...(definition.capability === "github" ? { ref: result.ref } : {}) }, { repository, path: "", rules: [] });
  return result;
}

async function retrieveKnowledge(manager, keywords, signal) {
  const findings = [];
  for (const definition of manager.getDefinitions().filter((item) => item.capability === "knowledge" && item.toolMap?.search)) {
    signal?.throwIfAborted();
    try {
      const result = await manager.call(definition.id, definition.toolMap.search, { query: keywords.join(" "), limit: 20 });
      findings.push({ serverId: definition.id, name: definition.name, result });
    } catch (error) { findings.push({ serverId: definition.id, name: definition.name, error: error.message }); }
  }
  return findings;
}

function capRepository(repository) {
  const clone = structuredClone(repository);
  if (clone.tree?.sample) clone.tree.sample = clone.tree.sample.slice(0, 180);
  if (clone.search?.matches) clone.search.matches = clone.search.matches.slice(0, clone.role === "primary" ? 55 : 28);
  clone.files = (clone.files || []).map((file) => {
    const lines = String(file.content || "").split(/\r?\n/);
    const retained = [];
    let length = 0;
    for (const line of lines) {
      if (length + line.length > 12000) break;
      retained.push(line); length += line.length + 1;
    }
    return { ...file, content: retained.join("\n"), endLine: retained.length ? Number(retained.at(-1)?.match(/^\s*(\d+):/)?.[1] || file.startLine) : Number(file.startLine || 1) - 1, excerptTruncated: retained.length < lines.length };
  });
  if (clone.pullRequest?.files) {
    const files = clone.pullRequest.files;
    clone.pullRequest = { ...clone.pullRequest, files: files.slice(0, 32).map((file) => ({ ...file, patch: String(file.patch || "").slice(0, 6000), patchTruncated: file.patchTruncated || String(file.patch || "").length > 6000 })), filesOmittedFromReview: Math.max(0, files.length - 32) };
  }
  if (clone.diff?.diff) clone.diff = { ...clone.diff, diff: clone.diff.diff.slice(0, 45000), truncated: clone.diff.truncated || clone.diff.diff.length > 45000 };
  if (clone.index) clone.index = { ...clone.index, documents: undefined };
  return clone;
}

export async function retrieveRepositoryContext({ manager, source, change, signal, onProgress = () => {} }) {
  signal?.throwIfAborted();
  const definition = manager.getDefinition(source.serverId);
  if (source.prUrl && definition.capability !== "github") throw new Error("Select a GitHub MCP server to analyze a pull request.");
  let keywords = extractKeywords(`${change.content || ""}\n${change.title || ""}`);
  const primary = definition.capability === "github"
    ? await retrieveGitHubPrimary(manager, definition, source, change, keywords, signal)
    : await retrieveLocalPrimary(manager, definition, source, change, keywords, signal);
  signal?.throwIfAborted();
  if (primary.keywords?.length) keywords = primary.keywords;
  primary.role = "primary";
  keywords = [...new Set([...keywords, ...repositoryAliases(primary.repository), ...extractKeywords(primary.files.map((file) => file.content).join("\n"))])].slice(0, 20);
  if (!keywords.length) keywords = [primary.repository.split("/").at(-1)];
  const catalogErrors = [];
  let catalog = [];
  if (source.scope !== "repository") {
    try {
      const result = await manager.call(definition.id, definition.toolMap.list, {});
      catalog = (result.repositories || []).map((item) => item.id || item.repository || item.name);
    } catch (error) {
      catalogErrors.push(error.message);
      if (!source.relatedRepositories?.length) throw new Error(`Cannot enumerate workspace repositories: ${error.message}`);
    }
  }
  const normalize = (value) => definition.capability === "github" ? githubRepository(value) : String(value).trim();
  const requested = source.scope === "repository" ? [primary.repository] : uniqueBy([primary.repository, ...(source.relatedRepositories || []), ...catalog].filter(Boolean).map(normalize), (item) => item.toLowerCase());
  const repositories = [capRepository(primary)];
  for (const [index, repository] of requested.entries()) {
    signal?.throwIfAborted();
    if (repository.toLowerCase() === primary.repository.toLowerCase()) continue;
    onProgress("retrieval", `Inspecting repository ${index + 1}/${requested.length}: ${repository}`);
    repositories.push(capRepository(await retrieveCandidate(manager, definition, repository, keywords, primary, signal)));
  }
  const knowledge = await retrieveKnowledge(manager, keywords, signal);
  const context = {
    sourceKind: primary.sourceKind,
    repository: primary.repository,
    ref: primary.ref,
    primaryRepository: primary.repository,
    inspect: primary.inspect,
    tree: repositories[0].tree,
    diff: repositories[0].diff,
    pullRequest: repositories[0].pullRequest,
    repositories,
    files: repositories.flatMap((repository) => repository.files || []),
    search: { queries: keywords, matches: repositories.flatMap((repository) => repository.search?.matches || []), errors: repositories.flatMap((repository) => repository.search?.errors || []) },
    catalog: { scope: source.scope || "workspace", requestedRepositories: requested, connectedRepositories: repositories.length, errors: catalogErrors },
    knowledge,
    keywords,
    retrievedAt: new Date().toISOString()
  };
  context.coverage = {
    exhaustive: false,
    repositoriesRequested: requested,
    repositoriesExamined: repositories.filter((r) => !r.accessError).map((r) => r.repository),
    repositoriesOmittedByContextBudget: 0,
    catalogErrors,
    pullRequest: primary.pullRequest ? {
      changedFiles: primary.changedFileCount,
      fileMetadataRetrieved: primary.pullRequest.files.length,
      filesInReview: repositories[0].pullRequest.files.length,
      filesOmittedFromReview: repositories[0].pullRequest.filesOmittedFromReview,
      fileListingTruncated: Boolean(primary.pullRequest.filesTruncated),
      missingPatches: primary.pullRequest.files.filter((file) => !file.patch).map((file) => file.path),
      truncatedPatches: repositories[0].pullRequest.files.filter((file) => file.patchTruncated).map((file) => file.path)
    } : null,
    searchErrors: context.search.errors,
    files: repositories.map((r) => ({ repository: r.repository, retrieved: r.files.length, sentToModel: r.files.length, accessError: r.accessError || "", searchErrors: r.search?.errors || [], searchTruncated: Boolean(r.search?.truncated), failedReads: r.readErrors || [], candidateFilesOmitted: r.candidateFilesOmitted || 0, changedFiles: r.changedFileCount || 0, treeTruncated: Boolean(r.tree?.truncated), excerptedFiles: r.files.filter((f) => f.excerptTruncated || f.totalLines > f.endLine || f.startLine > 1).map((f) => f.path) })),
    limitations: ["Every requested repository is inspected separately, but searches and source excerpts remain bounded; this is not an exhaustive code scan.", "A no-match result does not prove a repository is unaffected.", "GitHub code search indexes the default branch; PR file evidence uses its head ref. Missing patches, omitted files, failed reads and search errors reduce confidence."]
  };
  return context;
}
