import test from "node:test";
import assert from "node:assert/strict";
import { validateEvidence } from "../server/ai/openai.mjs";

test("citation guard accepts cross-repository evidence and removes invented dependencies", () => {
  const context = {
    repository: "collaboration-service",
    primaryRepository: "collaboration-service",
    repositories: [
      { repository: "collaboration-service", files: [{ repository: "collaboration-service", path: "src/Delete.java", startLine: 1, endLine: 20, content: "1: publish RecordDeleted\n2: delete record" }], search: { matches: [] } },
      { repository: "data-mapping-service", files: [{ repository: "data-mapping-service", path: "src/Consumer.java", startLine: 1, endLine: 20, content: "1: on RecordDeleted\n2: remove mapping" }], search: { matches: [] } }
    ]
  };
  const analysis = {
    evidence: [
      { id: "E1", repository: "collaboration-service", path: "src/Delete.java", startLine: 1, endLine: 2, excerpt: "", relevance: "producer" },
      { id: "E2", repository: "data-mapping-service", path: "src/Consumer.java", startLine: 1, endLine: 2, excerpt: "", relevance: "consumer" }
    ],
    risks: [], unknowns: [], ownership: [],
    blastRadius: [{ id: "source", label: "delete", componentType: "code", directness: "source", impact: "high", repository: "collaboration-service", path: "src/Delete.java", reason: "source", evidenceIds: ["E1"] }],
    dependencies: [
      { fromRepository: "collaboration-service", toRepository: "data-mapping-service", type: "event", contract: "RecordDeleted", impact: "high", confidence: 95, reason: "consumer", evidenceIds: ["E1", "E2"] },
      { fromRepository: "collaboration-service", toRepository: "data-mapping-service", type: "api", contract: "Unproven producer", impact: "high", confidence: 95, reason: "consumer only", evidenceIds: ["E2"] },
      { fromRepository: "collaboration-service", toRepository: "collaboration-service", type: "code", contract: "Not cross-repository", impact: "high", confidence: 95, reason: "self link", evidenceIds: ["E1"] },
      { fromRepository: "collaboration-service", toRepository: "invented-service", type: "api", contract: "none", impact: "high", confidence: 95, reason: "invented", evidenceIds: ["E1"] }
    ],
    scope: { primaryRepository: "", analyzedRepositories: [], affectedRepositories: ["collaboration-service", "data-mapping-service", "invented-service"], unaffectedRepositories: [] },
    testPlan: { existingTests: [], proposedTests: [], suites: [], coverageGaps: [], commands: [] }
  };
  const result = validateEvidence(analysis, context);
  assert.equal(result.evidence.length, 2);
  assert.equal(result.dependencies.length, 1);
  assert.deepEqual(result.scope.analyzedRepositories.sort(), ["collaboration-service", "data-mapping-service"]);
  assert.ok(result.unknowns.some((item) => item.includes("removed")));
});

test("citations cannot fill holes in retained excerpts or cite an empty truncated file", () => {
  const context = { repository: "repo", repositories: [{ repository: "repo", files: [
    { path: "sparse.js", startLine: 1, endLine: 10, content: "1: source\n10: other source" },
    { path: "empty.js", startLine: 1, endLine: 1, content: "" }
  ] }] };
  const result = validateEvidence({
    evidence: [
      { id: "valid", repository: "repo", path: "sparse.js", startLine: 10, endLine: 10 },
      { id: "gap", repository: "repo", path: "sparse.js", startLine: 2, endLine: 3 },
      { id: "spanning", repository: "repo", path: "sparse.js", startLine: 1, endLine: 10 },
      { id: "empty", repository: "repo", path: "empty.js", startLine: 1, endLine: 1 }
    ]
  }, context);
  assert.deepEqual(result.evidence.map((item) => item.id), ["valid"]);
});

