import { blastRadiusMarkup, dependencyMapMarkup, initializeDependencyMaps } from "./graphs.js";

const state = {
  health: null,
  servers: [],
  sourceMode: "local",
  activeJob: null,
  inputType: "requirement",
  analysis: null,
  graphFilter: "all",
  outcomeVerdict: "confirmed"
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const inputMeta = {
  requirement: ["requirement.txt", "Describe the behavior you want to introduce or change."],
  diff: ["change.diff", "Paste a unified Git diff or patch."],
  api: ["contract.yaml", "Paste OpenAPI, JSON Schema, or request/response payloads."],
  database: ["migration.sql", "Paste DDL, a migration, query, or schema change."],
  event: ["event-schema.json", "Paste Avro, Protobuf, Kafka, or JSON event schema."],
  document: ["product-brief.md", "Paste an RFC, product brief, or implementation proposal."]
};

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#039;", '"': "&quot;" }[character]));
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const contentType = response.headers.get("content-type") || "";
  const body = contentType.includes("json") ? await response.json() : await response.text();
  if (!response.ok) {
    const error = new Error(body?.error?.message || body || `Request failed with status ${response.status}.`);
    error.code = body?.error?.code || "REQUEST_FAILED";
    error.status = response.status;
    throw error;
  }
  return body;
}

let toastTimer;
function toast(message, isError = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", isError);
  element.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("show"), 3500);
}

function setStatus(element, online, text) {
  element.className = `status-pill ${online ? "online" : "error"}`;
  element.innerHTML = `<i></i>${escapeHTML(text)}`;
}

async function loadRuntime() {
  try {
    const [health, connectionData] = await Promise.all([api("/api/health"), api("/api/mcp/servers")]);
    state.health = health;
    state.servers = connectionData.servers || [];
    setStatus($("#aiStatus"), health.ai.configured, health.ai.configured ? `OpenAI · ${health.ai.model} (key configured)` : "OpenAI not configured");
    const connected = state.servers.filter((server) => server.status === "connected").length;
    setStatus($("#mcpStatus"), connected > 0, `${connected}/${state.servers.length} MCP connected`);
    $("#connectionCount").textContent = connected;
    $("#configurationWarning").classList.toggle("hidden", health.ai.configured);
    renderConnectionCards();
    await updateSourceServerOptions();
  } catch (error) {
    setStatus($("#aiStatus"), false, "Backend unavailable");
    setStatus($("#mcpStatus"), false, "MCP unavailable");
    toast(error.message, true);
  }
}

async function updateSourceServerOptions() {
  const select = $("#mcpServer");
  const wanted = state.sourceMode === "local" ? "repository" : "github";
  const available = state.servers.filter((server) => server.capability === wanted);
  select.innerHTML = available.map((server) => `<option value="${escapeHTML(server.id)}">${escapeHTML(server.name)} · ${escapeHTML(server.status)}</option>`).join("");
  if (!available.length) select.innerHTML = `<option value="">No compatible MCP server</option>`;
  if (state.sourceMode === "local") await loadRepositories();
}

async function loadRepositories() {
  const select = $("#repositorySelect");
  const serverId = $("#mcpServer").value;
  if (!serverId) { select.innerHTML = `<option value="">No MCP server</option>`; return; }
  select.innerHTML = `<option value="">Loading repositories…</option>`;
  try {
    const data = await api(`/api/repositories?serverId=${encodeURIComponent(serverId)}`);
    const repositories = data.repositories || [];
    select.innerHTML = repositories.map((repository) => `<option value="${escapeHTML(repository.id)}">${escapeHTML(repository.name)}${repository.git ? " · Git" : ""}</option>`).join("");
    if (!repositories.length) {
      select.innerHTML = `<option value="">No repository configured</option>`;
      $("#repoInspection").classList.remove("loaded");
      $("#repoInspection").querySelector("p").textContent = "Set REPOSITORY_ROOTS in .env to your local repository paths and restart, or select GitHub repository / pull request.";
    }
    if (repositories.length) inspectRepository(false);
  } catch (error) {
    select.innerHTML = `<option value="">Repository MCP error</option>`;
    toast(error.message, true);
  }
}

function sourceRepository() {
  if (state.sourceMode === "local") return $("#repositorySelect").value;
  if (state.sourceMode === "pr") {
    const match = $("#prUrl").value.match(/github\.com\/([^/]+)\/([^/]+)\/pull/i);
    return match ? `${match[1]}/${match[2]}` : "";
  }
  return $("#githubRepository").value.trim();
}

async function inspectRepository(notify = true) {
  const repository = sourceRepository();
  const serverId = $("#mcpServer").value;
  if (!repository || !serverId) {
    if (notify) toast("Select or enter a repository first.", true);
    return;
  }
  const panel = $("#repoInspection");
  panel.classList.remove("loaded");
  panel.querySelector("p").textContent = "Asking the repository MCP server for metadata…";
  try {
    const [data, catalog] = await Promise.all([
      api("/api/repositories/inspect", { method: "POST", body: JSON.stringify({ serverId, repository }) }),
      api(`/api/catalog?serverId=${encodeURIComponent(serverId)}`)
    ]);
    const languages = Object.entries(data.languages || {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name]) => name).join(", ") || data.language || "Detected by repository";
    panel.classList.add("loaded");
    panel.querySelector("p").innerHTML = `<strong>${escapeHTML(data.name || data.repository || repository)}</strong>${escapeHTML(languages)} · ${escapeHTML(data.branch || data.defaultBranch || "default branch")} · ${Number(data.fileCount || data.size || 0).toLocaleString()} searchable files · ${Number(catalog.repositories?.length || 1)} connected repositories`;
    if (notify) toast("Repository metadata loaded through MCP.");
  } catch (error) {
    panel.querySelector("p").textContent = error.message;
    if (notify) toast(error.message, true);
  }
}

async function setSourceMode(mode) {
  if (state.sourceMode !== mode) {
    for (const id of ["repositoryRef", "baseRef", "headRef", "relatedRepositories"]) $(`#${id}`).value = "";
  }
  state.sourceMode = mode;
  $$(".source-tabs button").forEach((button) => button.classList.toggle("active", button.dataset.source === mode));
  $("#localRepoField").classList.toggle("hidden", mode !== "local");
  $("#githubRepoField").classList.toggle("hidden", mode !== "github");
  $("#prUrlField").classList.toggle("hidden", mode !== "pr");
  $("#refField").classList.toggle("hidden", mode === "pr");
  $("#compareField").classList.toggle("hidden", mode === "pr");
  $("#relatedReposField").classList.toggle("hidden", mode === "local");
  $("#repositoryRef").placeholder = mode === "local" ? "Current working tree if empty" : "Default branch if empty";
  $("#repoInspection").classList.remove("loaded");
  $("#repoInspection").querySelector("p").textContent = mode === "pr" ? "Enter a PR URL; the GitHub MCP server will identify the repository and changed files." : "Select a repository to inspect its languages, branch, and key contracts.";
  await updateSourceServerOptions();
}

function setInputType(type, keepText = true) {
  state.inputType = type;
  $$(".input-tabs button").forEach((button) => button.classList.toggle("active", button.dataset.input === type));
  $("#inputFilename").textContent = inputMeta[type][0];
  $("#inputHint").textContent = inputMeta[type][1];
  if (!keepText) $("#changeInput").value = "";
  updateCharacterCount();
}

function updateCharacterCount() { $("#characterCount").textContent = `${$("#changeInput").value.length.toLocaleString()} characters`; }

function sourcePayload() {
  const isPr = state.sourceMode === "pr";
  const base = isPr ? "" : $("#baseRef").value.trim();
  const head = isPr ? "" : $("#headRef").value.trim();
  return {
    serverId: $("#mcpServer").value,
    repository: sourceRepository(),
    ref: isPr || head ? "" : $("#repositoryRef").value.trim(),
    base,
    head,
    prUrl: isPr ? $("#prUrl").value.trim() : "",
    scope: $("#analysisScope").value,
    relatedRepositories: state.sourceMode === "local" ? [] : $("#relatedRepositories").value.split(/[\r\n,;]+/).map((item) => item.trim()).filter(Boolean)
  };
}

async function analyze() {
  if ($("#analyzeButton").disabled) return;
  const content = $("#changeInput").value.trim();
  const source = sourcePayload();
  if (!source.serverId) { toast("Select an MCP server.", true); return; }
  if (!source.repository && !source.prUrl) { toast("Select a repository or enter a pull-request URL.", true); return; }
  if (Boolean(source.base) !== Boolean(source.head)) { toast("Provide both base and head for a comparison.", true); return; }
  if (!content && !source.prUrl && !source.base) { toast("Provide a proposed change, a PR URL, or both comparison refs.", true); $("#changeInput").focus(); return; }
  const button = $("#analyzeButton");
  button.disabled = true;
  button.innerHTML = `<span>◌</span> Analyzing…`;
  $("#results").classList.add("hidden");
  $("#analysisProgress").classList.remove("hidden");
  try {
    const job = await api("/api/analyze", {
      method: "POST",
      body: JSON.stringify({ source, change: { type: state.inputType, title: "", content } })
    });
    state.activeJob = job.id;
    const record = await waitForJob(job.id);
    $("#progressBar").style.width = "100%";
    $("#progressTitle").textContent = "Grounded analysis complete";
    $("#progressDetail").textContent = "The report passed cross-repository evidence validation.";
    state.analysis = record;
    renderAnalysis(record);
    setTimeout(() => $("#analysisProgress").classList.add("hidden"), 700);
    toast("Cross-repository AI analysis completed with MCP-grounded evidence.");
  } catch (error) {
    $("#analysisProgress").classList.add("hidden");
    if (error.code === "AI_NOT_CONFIGURED") $("#configurationWarning").classList.remove("hidden");
    toast(error.message, true);
  } finally {
    state.activeJob = null;
    button.disabled = false;
    button.innerHTML = `<span>✦</span> Analyze with AI`;
  }
}

function renderAnalysis(record) {
  const analysis = record.analysis;
  $("#resultTitle").textContent = analysis.title;
  $("#analysisMeta").textContent = `· ${record.retrieval.repositoryCount || 1} repositories · ${record.ai.model}${record.ai.callCount ? ` · ${record.ai.callCount} AI calls` : ""}`;
  $("#scoreValue").textContent = analysis.score.overall;
  $("#scoreRing").style.setProperty("--score", analysis.score.overall);
  $("#scoreLevel").textContent = `${analysis.score.level.toUpperCase()} IMPACT`;
  $("#scoreExplanation").textContent = analysis.score.explanation;
  const levelColors = { low: ["var(--mint)", "var(--teal2)"], medium: ["var(--amberp)", "#b77b19"], high: ["var(--coralp)", "#d76555"], critical: ["#fce4e2", "#b94133"] };
  const colors = levelColors[analysis.score.level] || levelColors.medium;
  $("#scoreLevel").style.background = colors[0]; $("#scoreLevel").style.color = colors[1];
  $("#scoreRing").style.background = `conic-gradient(${analysis.score.level === "low" ? "var(--teal)" : analysis.score.level === "medium" ? "var(--amber)" : "var(--coral)"} calc(var(--score)*1%),#edf1f3 0)`;
  $("#dimensions").innerHTML = Object.entries(analysis.score.dimensions).map(([name, value]) => `<div class="dimension"><span>${escapeHTML(name)}</span><strong>${value}</strong><div><i style="width:${value}%"></i></div></div>`).join("");
  $("#resultSummary").textContent = analysis.summary;
  const direct = analysis.blastRadius.filter((item) => item.directness === "direct").length;
  const indirect = analysis.blastRadius.filter((item) => item.directness === "indirect").length;
  $("#metrics").innerHTML = [[analysis.scope?.affectedRepositories?.length ?? 0,"Affected repos"],[analysis.dependencies?.length || 0,"Dependencies"],[analysis.risks.length,"Risks"],[analysis.evidence.length,"Citations"]].map(([value,label]) => `<div class="metric"><strong>${value}</strong><span>${label}</span></div>`).join("");
  const repositoryNames = (record.retrieval.repositories || []).map((item) => item.repository).join(", ") || record.retrieval.repository;
  $("#retrievalNote").innerHTML = `⌁ Repository scope: <strong>${record.retrieval.repositoryCount || 1}</strong> repositories with <strong>${record.retrieval.evidenceFiles}</strong> source excerpts. <span title="${escapeHTML(repositoryNames)}">${escapeHTML(repositoryNames)}</span><br>Primary revision: <code>${escapeHTML(record.retrieval.ref || "not recorded")}</code>`;
  if (record.retrieval.coverage) {
    const details = document.createElement("details"); details.className = "coverage-details";
    const title = document.createElement("summary"); title.textContent = "Analysis coverage and evidence gaps";
    const body = document.createElement("pre"); body.textContent = JSON.stringify(record.retrieval.coverage, null, 2);
    details.append(title, body); $("#retrievalNote").append(details);
  }
  const statuses = { impacted: "Predicted impact", "no-impact-found": "No impact found in retrieved evidence (not proven unaffected)", uncertain: "Uncertain - more evidence needed", inaccessible: "Inaccessible - not reviewed by AI" };
  const assessments = record.repositoryAssessments || [];
  $("#repositoryAssessments").innerHTML = assessments.length
    ? `<h4>Repository-by-repository review</h4>${assessments.map((item) => `<article class="repository-assessment status-${item.status === "impacted" ? "impacted" : "other"}"><strong>${escapeHTML(item.repository)}</strong><small>${escapeHTML(statuses[item.status] || "Uncertain")}</small><p>${escapeHTML(item.summary)}</p>${item.impactChain ? `<p>${escapeHTML(item.impactChain)}</p>` : ""}${item.missingEvidence.length ? `<details><summary>Evidence gaps</summary>${item.missingEvidence.map((gap) => `<p>${escapeHTML(gap)}</p>`).join("")}</details>` : ""}</article>`).join("")}`
    : "<p>Older report: rerun the analysis for independent reviews of every repository.</p>";
  renderRisks(analysis.risks);
  renderDependencies(analysis.dependencies || []);
  renderTestPlan(analysis.testPlan || {});
  renderOwnership(analysis.ownership || []);
  renderRollout(analysis.rollout || {});
  renderEvidence(analysis.evidence);
  renderRecommendation(analysis.recommendation);
  $("#unknowns").innerHTML = (analysis.unknowns.length ? analysis.unknowns : ["No unresolved evidence gaps were reported."]).map((item) => `<li>${escapeHTML(item)}</li>`).join("");
  state.graphFilter = "all";
  $$(".graph-filters button").forEach((button) => {
    button.classList.toggle("active", button.dataset.graph === "all");
    button.setAttribute("aria-pressed", String(button.dataset.graph === "all"));
  });
  renderGraph(analysis);
  $("#answer").classList.add("hidden");
  state.outcomeVerdict = record.outcome?.verdict || "confirmed";
  $$(".feedback-actions button").forEach((button) => button.classList.toggle("active", button.dataset.verdict === state.outcomeVerdict));
  $("#outcomeNotes").value = record.outcome?.notes || "";
  $("#results").classList.remove("hidden");
  $("#results").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderRisks(risks) {
  $("#riskCount").textContent = `${risks.length} scenarios`;
  $("#riskList").innerHTML = risks.map((risk, index) => `<div class="risk-item"><div class="risk-head"><i>${index + 1}</i><strong>${escapeHTML(risk.title)}</strong><span>${escapeHTML(risk.severity.toUpperCase())} · ${risk.confidence}%</span></div><div class="confidence"><i style="width:${risk.confidence}%"></i></div><p>${escapeHTML(risk.scenario)}</p><p><b>Consequence:</b> ${escapeHTML(risk.consequence)}</p><p><b>Mitigation:</b> ${escapeHTML(risk.mitigation)}</p></div>`).join("");
}

function renderDependencies(dependencies) {
  $("#dependencyCount").textContent = `${dependencies.length} cited`;
  $("#dependencyList").innerHTML = dependencies.length ? dependencies.map((item) => `<div class="dependency-row"><div><span>${escapeHTML(item.type)}</span><strong>${escapeHTML(item.fromRepository)} <i>→</i> ${escapeHTML(item.toRepository)}</strong></div><b class="impact-${escapeHTML(item.impact)}">${escapeHTML(item.impact.toUpperCase())} · ${item.confidence}%</b><p><em>${escapeHTML(item.contract || "Shared behavior")}</em>${escapeHTML(item.reason)}</p></div>`).join("") : `<div class="history-empty">No cross-repository dependency was proven by the retrieved evidence.</div>`;
}

function renderTestPlan(plan) {
  const existing = plan.existingTests || [];
  const proposed = plan.proposedTests || [];
  $("#testCount").textContent = `${existing.length + proposed.length} tests`;
  const existingMarkup = existing.map((test) => `<li><b>${escapeHTML(test.priority.toUpperCase())}</b><div><strong>${escapeHTML(test.repository)}/${escapeHTML(test.path)}</strong><span>${escapeHTML(test.reason)}</span></div></li>`).join("");
  const proposedMarkup = proposed.map((test) => `<li><b>NEW</b><div><strong>${escapeHTML(test.name)} · ${escapeHTML(test.level)}</strong><span>${escapeHTML(test.scenario)}</span></div></li>`).join("");
  const suites = (plan.suites || []).map((suite) => `<span title="${escapeHTML(suite.reason)}">${escapeHTML(suite.repository)} · ${escapeHTML(suite.name)}</span>`).join("");
  const gaps = (plan.coverageGaps || []).map((gap) => `<p>! ${escapeHTML(gap)}</p>`).join("");
  $("#testPlan").innerHTML = `<h4>Verified existing tests</h4><ul>${existingMarkup || "<li><div><span>No existing test was verified.</span></div></li>"}</ul><h4>Tests to add</h4><ul>${proposedMarkup || "<li><div><span>No new test proposed.</span></div></li>"}</ul><div class="suite-list">${suites}</div><div class="coverage-gaps">${gaps}</div>`;
}

function renderOwnership(ownership) {
  $("#ownershipList").innerHTML = ownership.length ? ownership.map((item) => `<div class="owner-row"><strong>${escapeHTML(item.repository)}</strong><span>${item.owners.map(escapeHTML).join(", ")}</span><small>${escapeHTML(item.reason)}</small></div>`).join("") : `<div class="history-empty compact">No CODEOWNERS evidence was available.</div>`;
}

function renderRollout(rollout) {
  $("#rolloutStrategy").textContent = rollout.strategy || "No special rollout strategy was established";
  const groups = [
    ["Feature flags", rollout.featureFlags || []],
    ["Observability", rollout.observability || []],
    ["Rollback", rollout.rollback || []],
    ["Migration", rollout.migrationNotes || []]
  ];
  $("#rolloutDetails").innerHTML = groups.map(([title, items]) => `<div><strong>${title}</strong>${items.length ? `<ul>${items.map((item) => `<li>${escapeHTML(item)}</li>`).join("")}</ul>` : "<span>None evidenced</span>"}</div>`).join("");
}

function renderEvidence(evidence) {
  $("#evidenceCount").textContent = `${evidence.length} verified`;
  $("#evidenceList").innerHTML = evidence.length ? evidence.map((item) => `<div class="evidence-item"><span class="evidence-id">${escapeHTML(item.id)}</span><div><div class="evidence-path"><strong>${escapeHTML(item.repository)}/${escapeHTML(item.path)}</strong><span>L${item.startLine}–${item.endLine}</span></div><p>${escapeHTML(item.relevance)}</p><pre>${escapeHTML(item.excerpt)}</pre></div></div>`).join("") : `<div class="history-empty">No model citation survived source validation. Review the unknowns before relying on this result.</div>`;
}

function renderRecommendation(recommendation) {
  $("#recommendationTitle").textContent = recommendation.title;
  $("#recommendationRationale").textContent = recommendation.rationale;
  $("#recommendationSteps").innerHTML = recommendation.steps.map((step) => `<li>${escapeHTML(step)}</li>`).join("");
  $("#alternatives").innerHTML = recommendation.alternatives.map((alternative) => `<div class="alternative"><div><strong>${escapeHTML(alternative.name)}</strong><b>${alternative.score}/100</b></div><p>${escapeHTML(alternative.description)}</p></div>`).join("");
}

let disposeImpactMap = () => {}, disposeOrganizationMap = () => {};
function renderGraph(analysis) {
  disposeImpactMap();
  $("#impactGraph").innerHTML = blastRadiusMarkup(analysis, state.graphFilter);
  disposeImpactMap = initializeDependencyMaps($("#impactGraph"));
}

async function askQuestion() {
  if (!state.analysis) return;
  const question = $("#questionInput").value.trim();
  if (!question) { toast("Enter a question about the analysis.", true); return; }
  const button = $("#askQuestion"); const answer = $("#answer");
  button.disabled = true; button.textContent = "Asking…"; answer.classList.remove("hidden"); answer.textContent = "ImpactLens is checking the saved evidence…";
  try {
    const result = await api("/api/chat", { method: "POST", body: JSON.stringify({ analysisId: state.analysis.id, question }) });
    answer.textContent = result.answer;
  } catch (error) { answer.textContent = error.message; toast(error.message, true); }
  finally { button.disabled = false; button.textContent = "Ask AI"; }
}

async function saveOutcomeFeedback() {
  if (!state.analysis) return;
  const notes = $("#outcomeNotes").value.trim();
  const affected = notes.split(/[\r\n,;]+/).map((item) => item.trim()).filter((item) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(item));
  try {
    const record = await api(`/api/analyses/${encodeURIComponent(state.analysis.id)}/outcome`, {
      method: "POST",
      body: JSON.stringify({ verdict: state.outcomeVerdict, notes, actualAffectedRepositories: affected, failedTests: [], missedImpacts: state.outcomeVerdict === "missed" && notes ? [notes] : [] })
    });
    state.analysis = record;
    toast("Outcome saved to the ImpactLens learning history.");
  } catch (error) { toast(error.message, true); }
}

function renderOrganizationGraph(data) {
  disposeOrganizationMap();
  const nodes = (data.nodes || []).map((node) => ({ ...node, kind: "Repository", detail: `${node.analyses} analyses · ${node.affected} predicted affected · ${node.primary} as primary` }));
  $("#organizationGraph").innerHTML = dependencyMapMarkup(nodes, data.edges || []);
  disposeOrganizationMap = initializeDependencyMaps($("#organizationGraph"));
}

async function loadOrganizationGraph() {
  $("#organizationGraph").innerHTML = `<div class="history-empty">Loading organization graph…</div>`;
  try {
    const data = await api("/api/graph");
    $("#organizationSummary").innerHTML = [[data.nodes.length,"Repositories examined"],[data.edges.length,"Directed relationships"],[data.analyses,"Historical analyses"]].map(([value, label]) => `<article class="card"><strong>${value}</strong><span>${label}</span></article>`).join("");
    renderOrganizationGraph(data);
    $("#organizationEdges").innerHTML = data.edges.length ? data.edges.map((edge) => `<div class="edge-row"><strong>${escapeHTML(edge.source)} → ${escapeHTML(edge.target)}</strong><span>${escapeHTML(edge.type)}</span><span>${edge.observations} report${edge.observations === 1 ? "" : "s"}</span><b title="Maximum model-reported confidence, not measured accuracy">${edge.maxConfidence}% model confidence</b></div>`).join("") : `<div class="history-empty">No verified cross-repository relationships have been saved yet.</div>`;
  } catch (error) { $("#organizationGraph").innerHTML = `<div class="history-empty">${escapeHTML(error.message)}</div>`; }
}

async function loadMetrics() {
  const grid = $("#metricCards");
  grid.innerHTML = `<div class="history-empty card">Loading metrics…</div>`;
  try {
    const data = await api("/api/metrics");
    const values = [[data.analyses,"Analyses"],[data.crossRepositoryAnalyses,"Cross-repo"],[data.repositoriesObserved,"Repositories"],[data.dependenciesObserved,"Dependencies"],[data.reviewed,"Reviewed"],[data.confirmationRate == null ? "—" : `${data.confirmationRate}%`,"Outcome accuracy"]];
    grid.innerHTML = values.map(([value, label]) => `<article class="card"><strong>${value}</strong><span>${label}</span></article>`).join("");
  } catch (error) { grid.innerHTML = `<div class="history-empty card">${escapeHTML(error.message)}</div>`; }
}

function renderConnectionCards() {
  const grid = $("#connectionGrid");
  if (!state.servers.length) { grid.innerHTML = `<div class="history-empty card">No MCP servers are configured.</div>`; return; }
  grid.innerHTML = state.servers.map((server) => `<article class="card connection-card"><div class="connection-top"><div class="connection-icon">◈</div><span class="connection-state ${escapeHTML(server.status)}">${escapeHTML(server.status.toUpperCase())}</span></div><h3>${escapeHTML(server.name)}</h3><p>${escapeHTML(server.description || "Runtime MCP connection")}</p><div class="connection-meta"><span>${escapeHTML(server.transport)}</span><span>${escapeHTML(server.capability || "custom")}</span><span>${server.tools.length} tools</span></div><div class="tool-list">${server.tools.map((tool) => `<span title="${escapeHTML(tool.description)}">${escapeHTML(tool.name)}</span>`).join("") || "<span>No tools available</span>"}</div>${server.error ? `<div class="connection-error">${escapeHTML(server.error)}</div>` : ""}</article>`).join("");
}

async function loadHistory() {
  const list = $("#historyList");
  list.innerHTML = `<div class="history-empty">Loading saved analyses…</div>`;
  try {
    const data = await api("/api/history");
    if (!data.analyses.length) { list.innerHTML = `<div class="history-empty">No analyses yet. Run your first grounded simulation.</div>`; return; }
    list.innerHTML = data.analyses.map((item) => `<div class="history-row" data-id="${escapeHTML(item.id)}"><div><strong>${escapeHTML(item.title)}</strong><small>${escapeHTML(item.repository)} · ${item.repositories?.length || 1} repositories${item.outcome ? ` · ${escapeHTML(item.outcome)}` : ""}</small></div><span>${new Date(item.createdAt).toLocaleString()}</span><span>${escapeHTML(item.level.toUpperCase())}</span><b>${item.score}</b></div>`).join("");
  } catch (error) { list.innerHTML = `<div class="history-empty">${escapeHTML(error.message)}</div>`; }
}

async function openHistory(id) {
  try {
    const record = await api(`/api/analyses/${encodeURIComponent(id)}`);
    state.analysis = record;
    switchView("simulator");
    renderAnalysis(record);
  } catch (error) { toast(error.message, true); }
}

function switchView(view) {
  $$(".view").forEach((element) => element.classList.toggle("active", element.id === `view-${view}`));
  $$(".nav-item").forEach((button) => button.classList.toggle("active", button.dataset.view === view));
  $("#breadcrumb").textContent = ({ simulator: "Change simulator", connections: "MCP connections", organization: "Dependency graph", history: "Analysis history", metrics: "Prediction metrics", architecture: "How it works" })[view] || view;
  if (view === "history") loadHistory();
  if (view === "organization") loadOrganizationGraph();
  if (view === "metrics") loadMetrics();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function reset() {
  if ($("#analyzeButton").disabled) { toast("Cancel or finish the active analysis before resetting.", true); return; }
  $("#changeInput").value = "";
  updateCharacterCount();
  state.analysis = null;
  $("#results").classList.add("hidden");
  $("#analysisProgress").classList.add("hidden");
  $("#questionInput").value = "";
  toast("Analysis workspace reset.");
}

function bindEvents() {
  $$(".nav-item").forEach((button) => button.addEventListener("click", () => switchView(button.dataset.view)));
  $$(".source-tabs button").forEach((button) => button.addEventListener("click", () => setSourceMode(button.dataset.source)));
  $$(".input-tabs button").forEach((button) => button.addEventListener("click", () => setInputType(button.dataset.input)));
  $("#mcpServer").addEventListener("change", () => { if (state.sourceMode === "local") loadRepositories(); });
  $("#repositorySelect").addEventListener("change", () => {
    for (const id of ["repositoryRef", "baseRef", "headRef"]) $(`#${id}`).value = "";
    inspectRepository(false);
  });
  $("#githubRepository").addEventListener("input", () => {
    for (const id of ["repositoryRef", "baseRef", "headRef"]) $(`#${id}`).value = "";
  });
  $("#inspectButton").addEventListener("click", () => inspectRepository(true));
  $("#changeInput").addEventListener("input", updateCharacterCount);
  $("#analyzeButton").addEventListener("click", analyze);
  $("#resetButton").addEventListener("click", reset);
  $("#askQuestion").addEventListener("click", askQuestion);
  $$(".feedback-actions button").forEach((button) => button.addEventListener("click", () => {
    state.outcomeVerdict = button.dataset.verdict;
    $$(".feedback-actions button").forEach((item) => item.classList.toggle("active", item === button));
  }));
  $("#saveOutcome").addEventListener("click", saveOutcomeFeedback);
  $("#questionInput").addEventListener("keydown", (event) => { if (event.key === "Enter") askQuestion(); });
  $("#exportJson").addEventListener("click", () => { if (state.analysis) window.location.href = `/api/reports/${state.analysis.id}`; });
  $("#exportMarkdown").addEventListener("click", () => { if (state.analysis) window.location.href = `/api/reports/${state.analysis.id}?format=markdown`; });
  $("#reloadConnections").addEventListener("click", async () => {
    try { const data = await api("/api/mcp/reload", { method: "POST", body: "{}" }); state.servers = data.servers; renderConnectionCards(); updateSourceServerOptions(); toast("MCP configuration reloaded."); } catch (error) { toast(error.message, true); }
  });
  $("#refreshHistory").addEventListener("click", loadHistory);
  $("#refreshGraph").addEventListener("click", loadOrganizationGraph);
  $("#refreshMetrics").addEventListener("click", loadMetrics);
  $("#historyList").addEventListener("click", (event) => { const row = event.target.closest(".history-row"); if (row) openHistory(row.dataset.id); });
  $$(".graph-filters button").forEach((button) => button.addEventListener("click", () => {
    state.graphFilter = button.dataset.graph;
    $$(".graph-filters button").forEach((item) => {
      item.classList.toggle("active", item === button);
      item.setAttribute("aria-pressed", String(item === button));
    });
    if (state.analysis) renderGraph(state.analysis.analysis);
  }));
  $("#fileUpload").addEventListener("change", (event) => {
    const file = event.target.files[0]; if (!file) return;
    const extension = file.name.split(".").pop().toLowerCase();
    const type = ["diff","patch"].includes(extension) ? "diff" : extension === "sql" ? "database" : ["yaml","yml"].includes(extension) ? "api" : ["avsc","proto","json"].includes(extension) ? "event" : "document";
    if (file.size > 4 * 1024 * 1024) { toast("Choose a text file smaller than 4 MB.", true); return; }
    const reader = new FileReader();
    reader.onerror = () => toast("The selected file could not be read.", true);
    reader.onload = () => { setInputType(type); $("#changeInput").value = reader.result; $("#inputFilename").textContent = file.name; updateCharacterCount(); toast(`${file.name} loaded as ${type} input.`); };
    reader.readAsText(file);
  });
  document.addEventListener("keydown", (event) => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); analyze(); } });
}

async function waitForJob(id) {
  while (true) {
    const job = await api(`/api/jobs/${id}`);
    $("#progressTitle").textContent = job.stage;
    $("#progressDetail").textContent = job.detail || "";
    $("#progressBar").style.width = `${({queued:5,retrieval:25,review:50,reasoning:65,synthesis:80,validation:90,completed:100})[job.stage] || 10}%`;
    if (job.status === "completed") return api(`/api/analyses/${job.analysisId}`);
    if (["failed", "cancelled", "interrupted"].includes(job.status)) throw Object.assign(new Error(job.error?.message || `Analysis ${job.status}. You may start it again.`), { code: job.error?.code });
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}
async function bootstrap() {
  bindEvents(); setInputType("requirement");
  $("#cancelAnalysis").addEventListener("click", async () => {
    try { if (state.activeJob) await api(`/api/jobs/${state.activeJob}/cancel`, { method: "POST", body: "{}" }); }
    catch (error) { toast(error.message, true); }
  });
  await loadRuntime();
  const { jobs } = await api("/api/jobs");
  const pending = jobs.find((j) => ["running", "queued"].includes(j.status));
  if (pending) { state.activeJob = pending.id; $("#analysisProgress").classList.remove("hidden"); $("#analyzeButton").disabled = true; try { const record = await waitForJob(pending.id); state.analysis = record; renderAnalysis(record); } catch (error) { toast(error.message, true); } finally { state.activeJob = null; $("#analyzeButton").disabled = false; $("#analysisProgress").classList.add("hidden"); } }
}
bootstrap().catch((error) => { toast(error.message, true); });
