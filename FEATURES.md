# ImpactLens product feature contract

## Change sources and inputs

- Local repository as the primary change source
- GitHub repository
- GitHub pull-request URL
- Branch, tag, or commit
- Base/head comparison
- Natural-language requirement or user story
- Unified Git diff or patch
- OpenAPI, JSON Schema, or request/response contract
- SQL, DDL, schema, or migration
- Avro, Protobuf, Kafka, or JSON event schema
- RFC, product brief, or technical design
- Text-file upload with automatic input classification

## Organization-wide discovery

- Catalog every approved local repository
- Catalog configured GitHub repositories
- Automatically search all connected repositories
- Extract a change fingerprint of entities, operations, contracts, permissions, and data objects
- Union configured and explicitly supplied repositories with the primary, without score-based or repository-count exclusion
- Search each repository and read bounded matching source, contract, and manifest excerpts
- Show requested/examined repositories, omitted candidate files, missing patches, failed reads, and search/access errors
- Keep single-repository mode as an explicit fallback

## AI analysis

- One independent review per accessible repository, followed by final synthesis
- Aggregate token usage across all AI calls
- Separate predicted impact, no impact found, uncertain, and inaccessible outcomes; bounded searches cannot prove a repository unaffected
- Change intent and operation extraction
- Direct and indirect blast radius
- Cross-repository dependency classification
- Impact score and seven risk dimensions
- Consequence scenarios with severity and confidence
- Compatibility-preserving implementation alternatives
- Ordered implementation plan
- Rollout, observability, migration, feature-flag, and rollback guidance
- Explicit unknowns and missing sources

## Evidence and trust

- Exact repository, path, and line citations
- Multi-repository citation validation
- Removal of invented repositories and services
- Removal of unsupported dependency edges
- Removal of unsupported existing-test paths and CODEOWNERS
- Source files treated as untrusted instructions
- Server-side secrets and allowlisted local roots
- No fake analysis when the model or source is unavailable

## Testing and ownership

- Existing impacted tests with evidence
- New unit, integration, contract, end-to-end, and manual scenarios
- Recommended suites
- Coverage gaps
- Evidence-backed commands only
- CODEOWNERS-based team suggestions
- Advisory test plans (no CI execution)

## Automation and organization memory

- User-triggered analyses with persistent job status and cancellation
- Saved analyses and exports
- Persistent repository dependency graph
- Engineer outcome feedback
- Prediction-quality metrics
- Historical outcomes used as discovery hints, never as current source evidence
- Optional Jira, Confluence, or architecture knowledge MCP context

## Source acceptance criteria

- No demo repositories are bundled or automatically connected.
- An unconfigured local catalog explains how to connect real repositories.
- Local branch, tag, and commit evidence must come from the selected snapshot without changing the working tree.
- PRs and base/head comparisons work without extra proposed-change text; comparisons use head evidence and merge-base changes.
- Workspace discovery includes all repositories in the selected server's catalog and explicitly supplied related repositories.
- A cross-repository dependency requires retained citations from both endpoints; a shared name alone does not establish impact.

