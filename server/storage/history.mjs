import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.mjs";
import { applyRepositoryAssessments, validateEvidence } from "../ai/openai.mjs";

function validId(id) {
  if (!/^[a-f0-9-]{36}$/i.test(String(id))) throw Object.assign(new Error("Invalid analysis ID."), { status: 400 });
  return String(id);
}

export async function saveAnalysis(payload, { signal } = {}) {
  const record = { ...payload, id: randomUUID(), createdAt: new Date().toISOString() };
  await fs.mkdir(config.analysesDir, { recursive: true });
  await writeRecord(record, signal);
  return record;
}

async function writeRecord(record, signal) {
  const filename = path.join(config.analysesDir, `${record.id}.json`);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    signal?.throwIfAborted();
    await fs.writeFile(temporary, JSON.stringify(record), { flag: "wx" });
    signal?.throwIfAborted();
    await fs.rename(temporary, filename);
    renamed = true;
    if (signal?.aborted) {
      await fs.unlink(filename);
      signal.throwIfAborted();
    }
  } finally { if (!renamed) await fs.rm(temporary, { force: true }); }
}

export async function readAnalysis(id) {
  const filename = path.join(config.analysesDir, `${validId(id)}.json`);
  try {
    const record = JSON.parse(await fs.readFile(filename, "utf8"));
    record.analysis = validateEvidence(record.analysis, record.context);
    applyRepositoryAssessments(record.analysis, record.repositoryAssessments);
    return record;
  }
  catch (error) {
    if (error.code === "ENOENT") throw Object.assign(new Error("Analysis not found."), { status: 404 });
    throw error;
  }
}

async function readAllRecords() {
  await fs.mkdir(config.analysesDir, { recursive: true });
  const files = (await fs.readdir(config.analysesDir)).filter((file) => /^[a-f0-9-]{36}\.json$/i.test(file));
  const records = await Promise.all(files.map((file) => readAnalysis(file.slice(0, -5))));
  return records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function saveOutcome(id, outcome) {
  const record = await readAnalysis(id);
  const allowedVerdicts = new Set(["confirmed", "partial", "missed", "not-reviewed"]);
  record.outcome = {
    recordedAt: new Date().toISOString(),
    verdict: allowedVerdicts.has(outcome.verdict) ? outcome.verdict : "not-reviewed",
    actualAffectedRepositories: [...new Set((outcome.actualAffectedRepositories || []).map(String).map((item) => item.trim()).filter(Boolean))].slice(0, 50),
    failedTests: [...new Set((outcome.failedTests || []).map(String).map((item) => item.trim()).filter(Boolean))].slice(0, 100),
    missedImpacts: [...new Set((outcome.missedImpacts || []).map(String).map((item) => item.trim()).filter(Boolean))].slice(0, 100),
    notes: String(outcome.notes || "").slice(0, 5000)
  };
  await writeRecord(record);
  return record;
}

export async function listAnalyses() {
  return (await readAllRecords()).map((record) => ({
    id: record.id, createdAt: record.createdAt, title: record.analysis?.title || "Untitled analysis",
    score: record.analysis?.score?.overall ?? 0, level: record.analysis?.score?.level || "unknown",
    repository: record.context?.repository || "", repositories: record.analysis?.scope?.analyzedRepositories || [record.context?.repository].filter(Boolean),
    outcome: record.outcome?.verdict || ""
  })).slice(0, 100);
}

export async function getOrganizationGraph() {
  const records = await readAllRecords();
  const nodes = new Map();
  const edges = new Map();
  for (const record of records) {
    const repositories = [...new Set(record.analysis?.scope?.analyzedRepositories || [record.context?.repository].filter(Boolean))];
    for (const repository of repositories) {
      const existing = nodes.get(repository) || { id: repository, analyses: 0, affected: 0, primary: 0 };
      existing.analyses += 1;
      if (record.analysis?.scope?.affectedRepositories?.includes(repository)) existing.affected += 1;
      if (repository === (record.context?.primaryRepository || record.context?.repository)) existing.primary += 1;
      nodes.set(repository, existing);
    }
    const observed = new Set();
    for (const dependency of record.analysis?.dependencies || []) {
      const key = JSON.stringify([dependency.fromRepository, dependency.toRepository, dependency.type]);
      const existing = edges.get(key) || { source: dependency.fromRepository, target: dependency.toRepository, type: dependency.type, observations: 0, maxConfidence: 0, maxImpact: "low" };
      if (!observed.has(key)) existing.observations += 1;
      observed.add(key);
      existing.maxConfidence = Math.max(existing.maxConfidence, Number(dependency.confidence || 0));
      const levels = ["low", "medium", "high", "critical"];
      if (levels.indexOf(dependency.impact) > levels.indexOf(existing.maxImpact)) existing.maxImpact = dependency.impact;
      edges.set(key, existing);
    }
  }
  return { generatedAt: new Date().toISOString(), nodes: [...nodes.values()], edges: [...edges.values()], analyses: records.length };
}

export async function getMetrics() {
  const records = await readAllRecords();
  const reviewed = records.filter((record) => record.outcome?.verdict && record.outcome.verdict !== "not-reviewed");
  const confirmed = reviewed.filter((record) => record.outcome.verdict === "confirmed").length;
  const partial = reviewed.filter((record) => record.outcome.verdict === "partial").length;
  const missed = reviewed.filter((record) => record.outcome.verdict === "missed").length;
  return {
    analyses: records.length,
    crossRepositoryAnalyses: records.filter((record) => (record.analysis?.scope?.analyzedRepositories?.length || 1) > 1).length,
    repositoriesObserved: new Set(records.flatMap((record) => record.analysis?.scope?.analyzedRepositories || [record.context?.repository].filter(Boolean))).size,
    dependenciesObserved: records.reduce((total, record) => total + (record.analysis?.dependencies?.length || 0), 0),
    reviewed: reviewed.length, confirmed, partial, missed,
    confirmationRate: reviewed.length ? Math.round(((confirmed + partial * 0.5) / reviewed.length) * 100) : null
  };
}

export async function getOrganizationMemory() {
  const graph = await getOrganizationGraph();
  const records = await readAllRecords();
  return {
    observedDependencies: graph.edges.sort((a, b) => b.observations - a.observations).slice(0, 40),
    reviewedOutcomes: records.filter((record) => record.outcome?.verdict && record.outcome.verdict !== "not-reviewed").slice(0, 20).map((record) => ({
      change: record.analysis?.change?.intent || record.analysis?.title,
      predictedRepositories: record.analysis?.scope?.affectedRepositories || [],
      verdict: record.outcome.verdict,
      actualAffectedRepositories: record.outcome.actualAffectedRepositories,
      missedImpacts: record.outcome.missedImpacts
    }))
  };
}

export function analysisToMarkdown(record) {
  const analysis = record.analysis;
  const dimensions = Object.entries(analysis.score.dimensions).map(([name, value]) => `- ${name}: ${value}/100`).join("\n");
  const risks = analysis.risks.map((risk, index) => `${index + 1}. **${risk.title}** (${risk.severity}, ${risk.confidence}% confidence)\n   ${risk.scenario}\n   Consequence: ${risk.consequence}\n   Mitigation: ${risk.mitigation}`).join("\n\n");
  const evidence = analysis.evidence.map((item) => `- **${item.id}** — \`${item.repository}/${item.path}:${item.startLine}-${item.endLine}\`\n  ${item.relevance}`).join("\n");
  const steps = analysis.recommendation.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const dependencies = (analysis.dependencies || []).map((item) => `- **${item.fromRepository} → ${item.toRepository}** (${item.type}, ${item.impact}, ${item.confidence}%) — ${item.reason}`).join("\n");
  const existingTests = (analysis.testPlan?.existingTests || []).map((item) => `- \`${item.repository}/${item.path}\` (${item.priority}) — ${item.reason}`).join("\n");
  const proposedTests = (analysis.testPlan?.proposedTests || []).map((item) => `- **${item.name}** (${item.level}, ${item.repository}) — ${item.scenario} → ${item.expectedOutcome}`).join("\n");
  const owners = (analysis.ownership || []).map((item) => `- **${item.repository}:** ${item.owners.join(", ")} — ${item.reason}`).join("\n");
  const assessments = (record.repositoryAssessments || []).map((item) => `- **${item.repository}: ${item.status}** — ${item.summary}\n  Impact chain: ${item.impactChain || "Not established."}\n  Gaps: ${item.missingEvidence.join("; ") || "Bounded retrieval; absence of impact is not proven."}`).join("\n");
  const assessmentSection = assessments ? `## Repository assessments\n\n${assessments}\n\n` : "";
  return `# ${analysis.title}\n\nGenerated: ${record.createdAt}\n\nPrimary repository: ${record.context.repository}\n\nAnalyzed repositories: ${(analysis.scope?.analyzedRepositories || []).join(", ")}\n\n${assessmentSection}## Summary\n\n${analysis.summary}\n\n## Impact score: ${analysis.score.overall}/100 (${analysis.score.level})\n\n${analysis.score.explanation}\n\n${dimensions}\n\n## Cross-repository dependencies\n\n${dependencies || "No cross-repository dependency was proven."}\n\n## Predicted consequences\n\n${risks}\n\n## Test impact\n\n### Existing tests\n\n${existingTests || "No existing tests were verified."}\n\n### Proposed tests\n\n${proposedTests || "No new tests proposed."}\n\n### Coverage gaps\n\n${(analysis.testPlan?.coverageGaps || []).map((item) => `- ${item}`).join("\n") || "- None reported"}\n\n## Ownership\n\n${owners || "No CODEOWNERS evidence was available."}\n\n## Rollout and rollback\n\n${analysis.rollout?.strategy || "Not provided"}\n\n${(analysis.rollout?.rollback || []).map((item) => `- ${item}`).join("\n")}\n\n## Evidence\n\n${evidence || "No source-grounded evidence was retained."}\n\n## Unknowns\n\n${analysis.unknowns.map((item) => `- ${item}`).join("\n") || "- None reported"}\n\n## Recommended path\n\n### ${analysis.recommendation.title}\n\n${analysis.recommendation.rationale}\n\n${steps}\n`;
}
