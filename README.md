# ImpactLens

Local AI-powered change-impact analysis using the OpenAI Responses API and MCP repository evidence.

## Start

Requires Node.js 22.13 or newer and Git on `PATH`. Use a supported Node.js LTS release.

```powershell
npm.cmd ci
# Only for first-time setup. Do not overwrite an existing .env.
Copy-Item .env.example .env
```

Set `OPENAI_API_KEY` in `.env`. Optionally set `OPENAI_MODEL` to a model available to your API project that supports structured outputs; the default is `gpt-5.4`. Configure your repository sources as described below; no demo repositories are bundled.

```powershell
npm.cmd start
```

Open http://localhost:8000. No GitHub App, OAuth registration, or Copilot subscription is needed.
AI calls use the configured OpenAI API key and incur OpenAI API charges, not Copilot usage.
The status indicator confirms that a key is configured, not that billing or model access has been verified.

## Repository sources

- **Local:** set `REPOSITORY_ROOTS` to semicolon-separated absolute Windows paths, for example `REPOSITORY_ROOTS=C:\work\orders;C:\work\billing`, then restart. Use the OS path separator (`:`) on Linux/macOS. Directories under `data/repositories` are also cataloged. Without configured repositories the catalog is empty and the UI explains setup. Repository contents are read-only; ImpactLens does not check out branches or modify source files.
- **GitHub:** enter an `owner/repository`, repository URL, or pull-request URL. Set `GITHUB_TOKEN` for code search, private repository access, and higher GitHub API limits. For a fine-grained token, grant access to the repositories with read-only Contents and Pull requests permissions; your organization may also require SSO approval. Without a token, public PR/tree/file reads may work but authenticated code search will be reported as a coverage gap.
- **Cross-repository review:** use **All connected repositories**. Every repository in the selected MCP server's catalog is combined with the primary repository and additional repositories entered in the UI; none are excluded by a discovery score or repository-count budget. For GitHub, configure `GITHUB_REPOSITORIES=owner/repo-a;owner/repo-b` or enter related repositories. This does not automatically enumerate all repositories in a GitHub organization.

GitHub credentials are only used for repository access, never for model inference.
Only analyze source code that you are authorized to send to OpenAI. Use your own synthetic repository if company-data approval is unavailable.

## Supported workflows

| UI selection | Required input | Evidence used |
| --- | --- | --- |
| Local repository | Select a configured directory and describe/paste/upload the change | Current working-tree files, including uncommitted changes |
| Local branch, tag or commit | Enter the ref and proposed change | Files, searches and CODEOWNERS at the resolved commit, not the working tree |
| GitHub repository | Enter repository and proposed change; optionally a branch, tag or commit | The selected ref, resolved to a commit; default branch when omitted |
| GitHub pull request | Full PR URL; extra text is optional | PR metadata, patches and head source, including fork PRs |
| Local or GitHub compare refs | Both base and head; extra text is optional | Head source plus the changes from the merge base to head |

For a comparison, head takes precedence over the separate branch/tag/commit field. A ref alone selects a snapshot, not an implicit change: provide the proposal or use a comparison. Local refs must already exist in your clone; fetch them yourself if necessary. Missing refs, inaccessible sources, and provider errors are shown explicitly rather than replaced with fake reports.

Change input tabs support requirements, unified Git diffs, OpenAPI/JSON API contracts, SQL/database changes, event schemas, and briefs. Upload accepts text files up to 4 MB and infers a tab from the extension; change the tab manually when needed (for example JSON can be either an API or an event contract).

Click **Analyze with AI**. The app retrieves source evidence, generates a structured report, and rejects unsupported citations. Reports include dependencies, risks, impacted tests, ownership, rollout guidance, and explicit unknowns. Follow-up questions use the saved evidence. JSON and Markdown exports download the saved report; outcome feedback updates local history and metrics.

Each accessible repository receives a separate OpenAI assessment, followed by one synthesis call (N accessible repositories = N+1 calls). This is slower and costs more than a single prompt. Token totals include all these calls. Repository outcomes distinguish predicted impact, no impact found in the retrieved evidence, uncertainty, and inaccessible repositories. No matches never means proven unaffected.

Retrieval is still bounded: primary GitHub PRs retain up to 32 changed/search-result files and 32 patches, other repositories up to 16 candidate files, with line-numbered excerpts capped at 12,000 characters each. GitHub PR file metadata is paginated up to GitHub's 3,000-file limit; comparisons have a 300-file API limit. Missing/truncated patches and omitted files appear in coverage. GitHub search requires authentication and indexes the default branch even when file reads use another ref. The analysis is not a full static call graph or executed test suite, and citation validation does not prove a model's reasoning. Validate important conclusions against real PRs and tests.
GitHub code searches are paced using the remaining quota and reset headers, so reviewing many repositories can take several minutes. Cancellation also interrupts these waits. An already exhausted quota or other API errors are reported as evidence gaps, not as evidence of no impact.
Discovery prioritizes production-patch payload keys and event identifiers rather than common language tokens such as `String` and `import` or unrelated test-fixture literals. Test patches remain in the analysis evidence; test-only PRs also supply discovery terms. Repository-name aliases help locate differently named downstream consumers. Relevant consumer, payload, handler, contract and application-configuration paths are ranked alongside search hits before excerpt limits are applied; matching names alone still do not establish impact.

## Storage and boundaries

- Reports and outcome feedback are JSON files under `data/analyses`. Existing reports remain available; JSON and Markdown exports are supported.
- The dependency graph and prediction metrics are derived from saved reports.
- Circular graphs place full wrapping names outside the circles, with scrolling rather than tiny labels. Blast-radius filters change the visible component nodes, retaining the source. They do not invent component dependency arrows. Historical repository arrows require retained citations at both endpoints. Saved reports are revalidated against stored evidence when read without rewriting files. Observations count distinct reports per directed repository pair and dependency type. These are historical model predictions, not a live or semantically proven architecture graph.
- Existing reports are preserved. Rerun an analysis to obtain the new per-repository assessments; reading an old report cannot improve its original evidence.
- Analysis jobs persist in `data/local/impactlens.sqlite`. Refreshing reconnects to queued/running jobs; restarting marks unfinished jobs interrupted. Cancellation aborts the OpenAI request, although an in-flight repository read may finish first.
- Up to two pending analyses are accepted. `MAX_CONCURRENT_JOBS` controls workers (default 2); `OPENAI_TIMEOUT_MS` controls each model request (default 300000). Invalid numeric configuration stops startup with an error.
- Old company-mode data, if present under `data/enterprise`, is preserved but not imported into this local workspace.
- The service binds to `127.0.0.1`, restricts Host headers to loopback names, and rejects cross-origin requests. It has **no user authentication or per-user isolation**. Do not expose it through a public tunnel or deploy it as a shared service.
- API keys stay on the backend. Model requests use `store: false`; retrieved repository excerpts are still sent to OpenAI.
- No automatic PR webhooks or CI execution are enabled. The generated test plan is advisory.

MCP server definitions are in `mcp.config.json`. Optional read-only knowledge MCP sources can supply discovery hints; source claims still require repository evidence.

## Checks

```powershell
npm.cmd test
```

Tests use synthetic data and mocked OpenAI responses; they do not consume API credits. Live inference still requires a valid key, billing, and model access.

## Team handover

1. Use an organization-approved **private Git repository**. Review the files to include, commit the source, tests, lockfile, `.env.example`, MCP configuration, and documentation, then push and give the receiving team access. No remote is configured automatically.
2. Never include `.env`, API tokens, `node_modules`, cloned repositories, `data/local`, or saved analyses in the source handover. They are ignored by Git. Inspect `mcp.config.json` for hard-coded secrets before committing custom MCP definitions; use environment placeholders instead.
3. Each recipient clones the project, runs `npm.cmd ci`, copies `.env.example` to `.env` once, and supplies their own approved credentials and repository paths. Run `npm.cmd test`, then `npm.cmd start`.
4. Before signing off, use authorized data to run a requirement, a selected ref, a base/head comparison, and a real PR. Check the retrieved revision, citations and coverage; refresh during a job, cancel another, reopen history, download both exports, and ask a follow-up question. Live runs incur API charges and are not part of the automated suite.
5. To share findings only, use the Markdown export after reviewing it for confidential content. JSON exports contain retained source excerpts, change text and repository metadata. Transfer historical reports only through an approved channel; stop the app before backing up its local data.

The application is a single-user local tool. Each team member runs their own instance. A shared hosted deployment needs authentication, user/data isolation and deployment hardening; do not expose this service through a tunnel or change its loopback binding as a substitute.

### Troubleshooting

- **PowerShell blocks npm:** use `npm.cmd`, as shown above; no execution-policy change is needed.
- **No local repositories:** check paths in `REPOSITORY_ROOTS`, ensure directories exist, and restart. A plain directory supports proposed changes; branch/ref comparisons require a Git repository with those commits.
- **GitHub 401/403/404 or search gaps:** check token permissions, repository access, SSO and rate limits. Large workspace reviews can take several minutes.
- **OpenAI error:** verify key, billing, model access and structured-output support. A green configuration indicator only checks that a key is present. Timeouts and invalid provider output fail the job explicitly; correct the issue and rerun.
- **Port occupied:** set a free `PORT` in `.env` and restart; do not stop an unrelated process. Use one server process per workspace/database.
