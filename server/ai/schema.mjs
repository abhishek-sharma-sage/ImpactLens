const stringArray = { type: "array", items: { type: "string" } };
const evidenceIds = { type: "array", items: { type: "string" } };
const impactLevel = { type: "string", enum: ["low", "medium", "high", "critical"] };

export const impactAnalysisSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "summary", "change", "scope", "score", "dependencies", "blastRadius", "risks", "testPlan", "ownership", "rollout", "evidence", "unknowns", "recommendation"],
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    change: {
      type: "object", additionalProperties: false,
      required: ["type", "intent", "entities", "operations", "contracts", "permissions", "dataObjects"],
      properties: {
        type: { type: "string" }, intent: { type: "string" }, entities: stringArray, operations: stringArray,
        contracts: stringArray, permissions: stringArray, dataObjects: stringArray
      }
    },
    scope: {
      type: "object", additionalProperties: false,
      required: ["primaryRepository", "analyzedRepositories", "affectedRepositories", "unaffectedRepositories"],
      properties: {
        primaryRepository: { type: "string" }, analyzedRepositories: stringArray,
        affectedRepositories: stringArray, unaffectedRepositories: stringArray
      }
    },
    score: {
      type: "object", additionalProperties: false, required: ["overall", "level", "explanation", "dimensions"],
      properties: {
        overall: { type: "integer", minimum: 0, maximum: 100 }, level: impactLevel, explanation: { type: "string" },
        dimensions: {
          type: "object", additionalProperties: false,
          required: ["technical", "api", "data", "business", "security", "integration", "testing"],
          properties: {
            technical: { type: "integer", minimum: 0, maximum: 100 }, api: { type: "integer", minimum: 0, maximum: 100 },
            data: { type: "integer", minimum: 0, maximum: 100 }, business: { type: "integer", minimum: 0, maximum: 100 },
            security: { type: "integer", minimum: 0, maximum: 100 }, integration: { type: "integer", minimum: 0, maximum: 100 },
            testing: { type: "integer", minimum: 0, maximum: 100 }
          }
        }
      }
    },
    dependencies: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["fromRepository", "toRepository", "type", "contract", "impact", "confidence", "reason", "evidenceIds"],
        properties: {
          fromRepository: { type: "string" }, toRepository: { type: "string" },
          type: { type: "string", enum: ["code", "api", "event", "data", "permission", "configuration", "business", "test"] },
          contract: { type: "string" }, impact: impactLevel, confidence: { type: "integer", minimum: 0, maximum: 100 },
          reason: { type: "string" }, evidenceIds
        }
      }
    },
    blastRadius: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "label", "componentType", "directness", "impact", "repository", "path", "reason", "evidenceIds"],
        properties: {
          id: { type: "string" }, label: { type: "string" }, componentType: { type: "string" },
          directness: { type: "string", enum: ["source", "direct", "indirect", "unaffected"] }, impact: impactLevel,
          repository: { type: "string" }, path: { type: "string" }, reason: { type: "string" }, evidenceIds
        }
      }
    },
    risks: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["title", "severity", "confidence", "scenario", "consequence", "mitigation", "evidenceIds"],
        properties: {
          title: { type: "string" }, severity: impactLevel, confidence: { type: "integer", minimum: 0, maximum: 100 },
          scenario: { type: "string" }, consequence: { type: "string" }, mitigation: { type: "string" }, evidenceIds
        }
      }
    },
    testPlan: {
      type: "object", additionalProperties: false,
      required: ["existingTests", "proposedTests", "suites", "coverageGaps", "commands"],
      properties: {
        existingTests: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["repository", "path", "priority", "reason", "evidenceIds"],
            properties: { repository: { type: "string" }, path: { type: "string" }, priority: impactLevel, reason: { type: "string" }, evidenceIds }
          }
        },
        proposedTests: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["name", "level", "repository", "scenario", "expectedOutcome"],
            properties: { name: { type: "string" }, level: { type: "string", enum: ["unit", "integration", "contract", "end-to-end", "manual"] }, repository: { type: "string" }, scenario: { type: "string" }, expectedOutcome: { type: "string" } }
          }
        },
        suites: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["name", "repository", "reason"],
            properties: { name: { type: "string" }, repository: { type: "string" }, reason: { type: "string" } }
          }
        },
        coverageGaps: stringArray,
        commands: stringArray
      }
    },
    ownership: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["repository", "owners", "sourcePath", "reason", "evidenceIds"],
        properties: { repository: { type: "string" }, owners: stringArray, sourcePath: { type: "string" }, reason: { type: "string" }, evidenceIds }
      }
    },
    rollout: {
      type: "object", additionalProperties: false, required: ["strategy", "featureFlags", "observability", "rollback", "migrationNotes"],
      properties: { strategy: { type: "string" }, featureFlags: stringArray, observability: stringArray, rollback: stringArray, migrationNotes: stringArray }
    },
    evidence: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "repository", "path", "startLine", "endLine", "excerpt", "relevance"],
        properties: {
          id: { type: "string" }, repository: { type: "string" }, path: { type: "string" },
          startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 },
          excerpt: { type: "string" }, relevance: { type: "string" }
        }
      }
    },
    unknowns: stringArray,
    recommendation: {
      type: "object", additionalProperties: false, required: ["title", "rationale", "steps", "alternatives"],
      properties: {
        title: { type: "string" }, rationale: { type: "string" }, steps: stringArray,
        alternatives: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["name", "description", "score", "tradeoffs"],
            properties: { name: { type: "string" }, description: { type: "string" }, score: { type: "integer", minimum: 0, maximum: 100 }, tradeoffs: stringArray }
          }
        }
      }
    }
  }
};

export const repositoryReviewSchema = {
  type: "object", additionalProperties: false,
  required: ["status", "summary", "impactChain", "evidence", "risks", "missingEvidence"],
  properties: {
    status: { type: "string", enum: ["impacted", "no-impact-found", "uncertain"] },
    summary: { type: "string" },
    impactChain: { type: "string" },
    evidence: { ...impactAnalysisSchema.properties.evidence, maxItems: 12 },
    risks: stringArray,
    missingEvidence: stringArray
  }
};
