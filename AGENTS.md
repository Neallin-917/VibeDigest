# AGENTS.md — VibeDigest

> **AI Agents**: This is the Single Source of Truth. Before writing code, READ this file. If you make architectural changes, UPDATE this file.

## Project

VibeDigest — AI agent for understanding YouTube videos with existing captions and generating source-grounded knowledge.

## Product Positioning

- VibeDigest is an AI agent that helps users watch and understand podcasts and long-form video. The primary promise is the agent output: summaries, key ideas, evidence, and source-grounded follow-up.
- The public podcast library is a ready-made gallery of mature agent output. It helps users experience and trust the product before submitting their own link, while naturally creating a community content surface.
- Tracked shows and ingestion frequency are supply-side implementation details, not the product promise. Do not position VibeDigest as a closed AI-podcast directory or foreground source counts and refresh cadence in acquisition copy.
- Landing pages explain and activate the agent. The public library proves the output. Task detail pages deliver the value. Keep this hierarchy consistent in navigation, copy, and calls to action.
- English is the primary acquisition and default product language; Simplified Chinese is the only other product locale. Explicit user locale choices always override defaults, and public pages must not silently render summary content in a different language from the active route. Source captions may be in other languages, but product UI, routes, and newly requested output locales are limited to `en` and `zh`.

## Core Rules

1. **Verify before declaring success** — Run checks appropriate to the affected scope and all repository-required checks; inspect the results before claiming success. Once checks pass, broaden or repeat them only when new changes, failures, or unresolved risks justify it. Do not add tests that merely mirror reversible, low-impact changes.
2. **Explain before changing** — When the user requests a fix or implementation, briefly explain the diagnosis or intended change, then continue through implementation and verification without asking for the same authorization again. For diagnosis-only requests, report findings without editing. Resolve routine details using available context; ask only when missing information materially affects the result or the next action exceeds the authorized scope.
3. **Cross-boundary validation** — After any refactor touching both frontend and backend, run: `cd frontend && npm run build` AND `make test-backend`

## Documentation Ownership (SSOT)

Use one owner per fact. Refer to the owning file instead of copying facts into multiple docs.

| Fact | Owner |
| --- | --- |
| AI rules, repo guardrails, validation rules | `AGENTS.md` |
| User-facing experience requirements and UI iteration acceptance | [Product experience](docs/product-experience.md) |
| Development setup and core commands | `README.md` |
| Development workflow and PR expectations | `CONTRIBUTING.md` |
| Deployment, rollback, monitoring | `docs/RUNBOOK.md` |
| Architecture and directory mapping | `docs/codemaps/*.md` |
| Testing strategy and coverage policy | `docs/testing/README.md` |
| Customer-visible plans, prices, quotas, and top-ups | `config/customer-plan-catalog.json` |

## Quick Reference

For UI changes, select the affected journeys in [Product experience](docs/product-experience.md) and verify their observable outcomes.

| Command                | Purpose                  |
| ---------------------- | ------------------------ |
| `make start-frontend`  | Start frontend (Next.js) |
| `make start-backend`   | Start backend (FastAPI)  |
| `make start-worker`    | Start durable task worker |
| `make process-podcast-supply` | Run a bounded Codex subscription supply batch |
| `make backfill-podcasts` | Advance one bounded historical discovery batch |
| `make test-frontend`   | Run frontend unit tests  |
| `make test-backend`    | Run backend tests        |
| `make start-dev`       | Start API + worker against the dev Cloud DB |

## Architecture (TL;DR)

- **Primary Product**: Cloud SaaS — Next.js on Vercel, FastAPI on Railway, Supabase Auth/Postgres/Realtime.
- **Task Execution**: FastAPI validates commands; private Postgres transactions persist `workload_kind`, deduplicate/create state, and enqueue an ID-only PGMQ job. The Railway `hosted_api` worker consumes only `user_submission` from `video_processing`.
- **Podcast Supply**: A bounded Railway cron syncs `config/podcast-sources.json`, discovers recent episodes, advances a durable historical cursor, and atomically submits `catalog_supply` tasks to `podcast_supply`. Each catalog task owns separate `en` and `zh` summary outputs over one shared transcript/evidence source. A bounded trusted private `trusted_codex` worker reuses the canonical pipeline with ChatGPT-managed Codex authentication. Only completed tasks that pass the database-owned public quality projection can become public.
- **Product Boundary**: The product remains Vercel UI + Railway API/hosted Worker + Supabase. ADR 0001 explicitly adds a replaceable trusted private runner for internal catalog supply; it is not a user-facing runtime or an alternative state/queue path.
- **Agent Plugin Incubator**: `agent-plugin/` packages Codex Skill + MCP; credentialed video extraction lives in `backend/services/video_intake/`, never in Skill files.
- **Task Agent**: Every conversation input enters Next's `POST /api/chat`. The shared Agent owns clarification, creation, and source-grounded follow-up. Its `create_video_task` tool calls a signed internal FastAPI command and the existing canonical Postgres submission transaction; request handlers never execute the video pipeline.
- **Durable continuation**: Accept user input before inference. A private turn and one idempotent create receipt bind the existing task to its conversation. Terminal task/output writes enqueue an ID-only `agent_answers` job; the hosted worker dispatches one signed callback to the same read-only Agent and archives only after a terminal database write. Superseded/cancelled execution tokens cannot commit. Local Compose uses `worker.py --agent-only` with a developer-scoped continuation queue; it must never consume hosted video or continuation queues. Production keeps the normal combined entrypoint.
- **Personal digest languages**: User submissions default to the UI locale and preserve an explicit digest language. An owner can request another full English or Simplified Chinese version through the current task Agent. Owned completed tasks without an explicit preference may fill a missing interface locale on view. Locale outputs reuse the saved transcript and the existing output queue without a new task or submission debit.
- **Data Plane**: Supabase Realtime watches committed Postgres task/output changes (`supabase.channel`).
- **Rule**: Frontend NEVER polls HTTP. It subscribes to database changes.

## Source Support

New processing accepts only individual YouTube videos with existing manual or automatic captions. Supadata uses `native` mode; neither hosted/catalog workers nor the Agent plugin generate audio transcription or download audio as a fallback. Historical tasks and evidence remain readable. Unsupported links are rejected before submission. Caption acquisition failure is terminal; the canonical database transaction fails outputs/task and idempotently refunds the recorded submission debit. Historical tasks without a debit receipt are never guessed/refunded. Refunded caption failures cannot be retried; a fresh submission can try again if captions become available.

## Critical Rules

1. **Python**: Always use `uv` (never raw `pip`)
2. **Dependencies**: `pyproject.toml` is the only Python dependency manifest; `uv.lock` is the only resolved lock. Use dependency groups for dev/test tools and install with `uv sync --locked`.
3. **Models**: Never hardcode LLM model names — use `settings.MODEL_SMART` / `settings.MODEL_FAST` and `utils.llm_router.resolve_model_for_intent`
4. **Text runtime routing**: Railway product services use `LLM_RUNTIME=api` with explicit `LLM_PROVIDER` (`openai`, `openrouter`, or `custom`); provider inference remains `custom` when `OPENAI_BASE_URL` is present and `openrouter` otherwise. `codex_local` is allowed only on trusted developer machines and the `trusted_codex` catalog worker. Local chat uses the official pinned Python Codex SDK/App Server with a turn-scoped MCP server; disable global tools, skills, plugins, shell and web access. Hosted chat uses AI SDK `ToolLoopAgent` with the configured API provider: direct OpenAI uses stateless Responses (`store=false`), while compatible providers use Chat Completions. Both call the same business functions, not the same harness. Local launchers default to Codex unless `LLM_RUNTIME=api` is explicit. Persist runtime, provider, requested/actual model, smart tier, reasoning effort and available usage. Do not route by request length or silently fall back to a paid provider. Continuation configuration must match the persisted runtime; video workers retain their existing API/catalog execution profiles.
5. **Model defaults SSOT**: edit provider default model names only in `config/llm-provider-defaults.json`. Run `cd frontend && npm run models:sync` to regenerate the bundled frontend mirror; build, lint and test hooks reject a stale mirror. Never read repository-relative model config files at function runtime.
6. **Components**: Use CVA for variants, check `src/components/ui/` first
7. **Tests**: Never call paid APIs in CI (mock everything)
8. **Reporting**: Lead with the conclusion and use concise, plain language. Completion reports state what changed, how it was verified, and any remaining blockers or material limitations. Omit preambles, repeated summaries, stock phrases, and implementation details unrelated to the user's decision.
9. **Language Alignment**: Strictly provide the final explanation and summary in Chinese.
10. **Design Decisions**: Compare alternatives when there is a meaningful design tradeoff. Follow project conventions and established framework practices, prefer the simplest solution that meets the requirements, and explain only the reasoning that affects the decision.
11. **Design Principle**: VibeDigest defaults to minimal design across visual style, interaction, copy, information architecture, and loading states. Prefer fewer UI surfaces, fewer decisions, shorter copy, and less visual noise. Avoid decorative complexity, skeleton screens, shimmer effects, multi-step transitional UI, and redundant status messaging unless a clear usability need justifies them.
12. **UI Copy Principle**: Show only text required to act, choose, understand state, recover from an error, or meet a legal/accessibility requirement. Delete explanatory subtitles, helper text, repeated labels, decorative eyebrows, and redundant status copy when the interface or adjacent control already communicates the meaning. Do not replace removed copy with shorter filler. Keep error, billing, permission, destructive-action, and irreversible-action copy specific enough for users to decide or recover.
13. **Motion Principle**: Minimal design does not imply low motion. Use motion when it improves comprehension, feedback, continuity, or delight; choose its amount, pacing, and complexity based on the interaction rather than an arbitrary low-motion preference. It must remain purposeful, performant, and respectful of `prefers-reduced-motion`.
14. **Minimalism Heuristic**: When multiple valid UI solutions exist, prefer the one with the least visual noise, the fewest transient states, and the smallest cognitive load while preserving clarity and speed. Do not treat animation quantity as a proxy for visual simplicity.
15. **Cloud-only Guardrail**: Development and tests may use localhost, but must keep the production Postgres, Supabase Auth/Realtime, queue semantics, and API contracts; do not introduce an alternative storage or event path. The ADR-approved trusted catalog runner changes only execution location and still uses the canonical Cloud queue and task state.
16. **Queue Integrity**: Task/output state changes, persisted `workload_kind`, and PGMQ submission must share one Postgres transaction. `user_submission` routes to `video_processing`; `catalog_supply` routes to `podcast_supply`, including retries. Queue messages contain entity IDs only, workers are capability-locked, workers must renew visibility leases, and archive is allowed only after a confirmed terminal write.
17. **Current Product Stage**: VibeDigest is still a small product. Prioritize user experience, frontend responsiveness, perceived and measured performance, and user-facing reliability. Keep baseline protections for credentials, ownership, paid usage, and data loss, but defer heavy defense-in-depth, multi-worker coordination, dedicated security infrastructure, and complex operational consoles until scale, incidents, sensitive-data requirements, or measured load justify them.
18. **Complexity Budget**: A technical-debt fix must solve a current user problem, a production blocker, or a measured reliability/performance issue. Otherwise document the trigger for revisiting it instead of adding code now.
19. **Public Transcript Guardrail**: Transcripts are internal processing and retrieval artifacts. Public task details and public HTTP endpoints must not render or return verbatim transcripts. Public surfaces provide summaries, key ideas, evidence, original-source links, and source-grounded follow-up instead.
20. **Agent tool boundary**: Source tools return internal evidence to the model only. Project public streams and persisted parts explicitly to answer text, source links and task receipts; never forward native tool-result streams. Tool schemas contain no user IDs, credentials or execution tokens. Creation URLs must originate in authenticated user messages. Keep one bounded task-level continuation, not an in-house general workflow engine.
21. **Local instruction boundary**: Trusted application and isolation policies are developer context in the local SDK runner. User conversation and retrieved evidence must never be inserted into developer instructions. Evidence reads may include adjacent source passages within existing budgets to preserve attribution; this does not authorize public transcript output.

## Codex Delegation

- Users describe the task normally and do not need to select a model or request delegation.
- The primary agent owns intent, risk classification, acceptance criteria, architectural decisions, and the final verified result.
- Delegate concrete, bounded tasks when they can run independently alongside useful work and materially improve speed or quality. Use available agents for these responsibilities:
  - Exploration: read-only code-path tracing, log triage, diff mapping, and evidence gathering.
  - Testing: deterministic unit/offline replay tests, mocks, fixtures, and test-only repairs.
  - Targeted UI changes: small frontend, copy, styling, accessibility, type, lint, and component fixes after expected behavior is clear.
- Prefer parallel delegation for independent read-heavy work. Assign explicit file ownership to each write-capable agent; use at most one at a time unless ownership is provably disjoint. Agents must preserve others' edits and coordinate shared dependencies.
- The primary agent retains responsibility for architecture, cross-boundary contracts, authentication or ownership, queue transactions or leases, database migrations or production data, paid-provider validation, secrets, deployment, rollback, security-sensitive decisions, and final high-risk review. These are outside the delegated responsibilities above.
- A delegated agent must stop and return evidence when scope becomes ambiguous, validation requires a live or paid service, or the task crosses a prohibited boundary. The primary agent then continues within the authorized scope.
- The primary agent reviews delegated changes and runs the repository-required verification before declaring success.
- Keep model selection and reasoning effort in Codex settings or custom agent configuration; this file defines responsibilities and boundaries. Selecting a development model does not change VibeDigest's product runtime or provider defaults.
- If a suitable agent is unavailable, the primary agent completes the task without blocking on delegation.

## Coverage Policy

- Repo enforcement: backend global coverage gate is `65%`
- Engineering target: new or materially changed code should reach `80%+` coverage in the touched area
- If docs, CI, and local config disagree, fix the docs or config so they match before declaring success

## Detailed Guidelines

| Topic        | Guide                                      |
| ------------ | ------------------------------------------ |
| Architecture | [docs/codemaps/architecture.md](docs/codemaps/architecture.md) |
| Frontend     | [docs/codemaps/frontend.md](docs/codemaps/frontend.md) |
| Backend      | [docs/codemaps/backend.md](docs/codemaps/backend.md) |
| Database     | [docs/codemaps/data.md](docs/codemaps/data.md) |
| Deployment   | [docs/RUNBOOK.md](docs/RUNBOOK.md)         |
| Testing      | [docs/testing/README.md](docs/testing/README.md) |
| Release      | [CHANGELOG.md](CHANGELOG.md)               |
| Secrets      | [SECURITY.md](SECURITY.md)                 |
| Commands     | [CONTRIBUTING.md](CONTRIBUTING.md)         |
| Git          | [CONTRIBUTING.md](CONTRIBUTING.md)         |

## Version History

See [docs/changelog.md](docs/changelog.md) for version history (v3.0 → v3.4).

<!-- NEXT-AGENTS-MD-START -->[Next.js Docs Index]|root: ./.next-docs|STOP. What you remember about Next.js is WRONG for this project. Always search docs and read before any task.|If docs missing, run this command first: npx @next/codemod agents-md --output AGENTS.md|01-app:{04-glossary.mdx}|01-app/01-getting-started:{01-installation.mdx,02-project-structure.mdx,03-layouts-and-pages.mdx,04-linking-and-navigating.mdx,05-server-and-client-components.mdx,06-fetching-data.mdx,07-mutating-data.mdx,08-caching.mdx,09-revalidating.mdx,10-error-handling.mdx,11-css.mdx,12-images.mdx,13-fonts.mdx,14-metadata-and-og-images.mdx,15-route-handlers.mdx,16-proxy.mdx,17-deploying.mdx,18-upgrading.mdx}|01-app/02-guides:{ai-agents.mdx,analytics.mdx,authentication.mdx,backend-for-frontend.mdx,caching-without-cache-components.mdx,cdn-caching.mdx,ci-build-caching.mdx,content-security-policy.mdx,css-in-js.mdx,custom-server.mdx,data-security.mdx,debugging.mdx,deploying-to-platforms.mdx,draft-mode.mdx,environment-variables.mdx,forms.mdx,how-revalidation-works.mdx,incremental-static-regeneration.mdx,instant-navigation.mdx,instrumentation.mdx,internationalization.mdx,json-ld.mdx,lazy-loading.mdx,local-development.mdx,mcp.mdx,mdx.mdx,memory-usage.mdx,migrating-to-cache-components.mdx,multi-tenant.mdx,multi-zones.mdx,open-telemetry.mdx,package-bundling.mdx,ppr-platform-guide.mdx,prefetching.mdx,preserving-ui-state.mdx,preventing-flash-before-hydration.mdx,production-checklist.mdx,progressive-web-apps.mdx,public-static-pages.mdx,redirecting.mdx,rendering-philosophy.mdx,sass.mdx,scripts.mdx,self-hosting.mdx,server-actions.mdx,single-page-applications.mdx,static-exports.mdx,streaming.mdx,tailwind-v3-css.mdx,third-party-libraries.mdx,videos.mdx,view-transitions.mdx}|01-app/02-guides/migrating:{app-router-migration.mdx,from-create-react-app.mdx,from-vite.mdx}|01-app/02-guides/testing:{cypress.mdx,jest.mdx,playwright.mdx,vitest.mdx}|01-app/02-guides/upgrading:{codemods.mdx,version-14.mdx,version-15.mdx,version-16.mdx}|01-app/03-api-reference:{07-edge.mdx,08-turbopack.mdx}|01-app/03-api-reference/01-directives:{use-cache-private.mdx,use-cache-remote.mdx,use-cache.mdx,use-client.mdx,use-server.mdx}|01-app/03-api-reference/02-components:{font.mdx,form.mdx,image.mdx,link.mdx,script.mdx}|01-app/03-api-reference/03-file-conventions/01-metadata:{app-icons.mdx,manifest.mdx,opengraph-image.mdx,robots.mdx,sitemap.mdx}|01-app/03-api-reference/03-file-conventions/02-route-segment-config:{dynamicParams.mdx,instant.mdx,maxDuration.mdx,preferredRegion.mdx,runtime.mdx}|01-app/03-api-reference/03-file-conventions:{default.mdx,dynamic-routes.mdx,error.mdx,forbidden.mdx,instrumentation-client.mdx,instrumentation.mdx,intercepting-routes.mdx,layout.mdx,loading.mdx,mdx-components.mdx,not-found.mdx,page.mdx,parallel-routes.mdx,proxy.mdx,public-folder.mdx,route-groups.mdx,route.mdx,src-folder.mdx,template.mdx,unauthorized.mdx}|01-app/03-api-reference/04-functions:{after.mdx,cacheLife.mdx,cacheTag.mdx,catchError.mdx,connection.mdx,cookies.mdx,draft-mode.mdx,fetch.mdx,forbidden.mdx,generate-image-metadata.mdx,generate-metadata.mdx,generate-sitemaps.mdx,generate-static-params.mdx,generate-viewport.mdx,headers.mdx,image-response.mdx,next-request.mdx,next-response.mdx,not-found.mdx,permanentRedirect.mdx,redirect.mdx,refresh.mdx,revalidatePath.mdx,revalidateTag.mdx,unauthorized.mdx,unstable_cache.mdx,unstable_noStore.mdx,unstable_rethrow.mdx,updateTag.mdx,use-link-status.mdx,use-params.mdx,use-pathname.mdx,use-report-web-vitals.mdx,use-router.mdx,use-search-params.mdx,use-selected-layout-segment.mdx,use-selected-layout-segments.mdx,userAgent.mdx}|01-app/03-api-reference/05-config/01-next-config-js:{adapterPath.mdx,allowedDevOrigins.mdx,appDir.mdx,assetPrefix.mdx,authInterrupts.mdx,basePath.mdx,cacheComponents.mdx,cacheHandlers.mdx,cacheLife.mdx,compress.mdx,crossOrigin.mdx,cssChunking.mdx,deploymentId.mdx,devIndicators.mdx,distDir.mdx,env.mdx,expireTime.mdx,exportPathMap.mdx,generateBuildId.mdx,generateEtags.mdx,headers.mdx,htmlLimitedBots.mdx,httpAgentOptions.mdx,images.mdx,incrementalCacheHandlerPath.mdx,inlineCss.mdx,logging.mdx,mdxRs.mdx,onDemandEntries.mdx,optimizePackageImports.mdx,output.mdx,pageExtensions.mdx,poweredByHeader.mdx,productionBrowserSourceMaps.mdx,proxyClientMaxBodySize.mdx,reactCompiler.mdx,reactMaxHeadersLength.mdx,reactStrictMode.mdx,redirects.mdx,rewrites.mdx,sassOptions.mdx,serverActions.mdx,serverComponentsHmrCache.mdx,serverExternalPackages.mdx,staleTimes.mdx,staticGeneration.mdx,taint.mdx,trailingSlash.mdx,transpilePackages.mdx,turbopack.mdx,turbopackFileSystemCache.mdx,turbopackIgnoreIssue.mdx,turbopackLocalPostcssConfig.mdx,typedRoutes.mdx,typescript.mdx,urlImports.mdx,useLightningcss.mdx,useTypeScriptCli.mdx,viewTransition.mdx,webVitalsAttribution.mdx,webpack.mdx}|01-app/03-api-reference/05-config:{02-typescript.mdx,03-eslint.mdx}|01-app/03-api-reference/06-cli:{create-next-app.mdx,next.mdx}|01-app/03-api-reference/07-adapters:{01-configuration.mdx,02-creating-an-adapter.mdx,03-api-reference.mdx,04-testing-adapters.mdx,05-routing-with-next-routing.mdx,06-implementing-ppr-in-an-adapter.mdx,07-runtime-integration.mdx,08-invoking-entrypoints.mdx,09-output-types.mdx,10-routing-information.mdx,11-use-cases.mdx}|02-pages/01-getting-started:{01-installation.mdx,02-project-structure.mdx,04-images.mdx,05-fonts.mdx,06-css.mdx,11-deploying.mdx}|02-pages/02-guides:{analytics.mdx,authentication.mdx,babel.mdx,ci-build-caching.mdx,content-security-policy.mdx,css-in-js.mdx,custom-server.mdx,debugging.mdx,draft-mode.mdx,environment-variables.mdx,forms.mdx,incremental-static-regeneration.mdx,instrumentation.mdx,internationalization.mdx,lazy-loading.mdx,mdx.mdx,multi-zones.mdx,open-telemetry.mdx,package-bundling.mdx,post-css.mdx,preview-mode.mdx,production-checklist.mdx,redirecting.mdx,sass.mdx,scripts.mdx,self-hosting.mdx,static-exports.mdx,tailwind-v3-css.mdx,third-party-libraries.mdx}|02-pages/02-guides/migrating:{app-router-migration.mdx,from-create-react-app.mdx,from-vite.mdx}|02-pages/02-guides/testing:{cypress.mdx,jest.mdx,playwright.mdx,vitest.mdx}|02-pages/02-guides/upgrading:{codemods.mdx,version-10.mdx,version-11.mdx,version-12.mdx,version-13.mdx,version-14.mdx,version-9.mdx}|02-pages/03-building-your-application/01-routing:{01-pages-and-layouts.mdx,02-dynamic-routes.mdx,03-linking-and-navigating.mdx,05-custom-app.mdx,06-custom-document.mdx,07-api-routes.mdx,08-custom-error.mdx}|02-pages/03-building-your-application/02-rendering:{01-server-side-rendering.mdx,02-static-site-generation.mdx,04-automatic-static-optimization.mdx,05-client-side-rendering.mdx}|02-pages/03-building-your-application/03-data-fetching:{01-get-static-props.mdx,02-get-static-paths.mdx,03-get-server-side-props.mdx,05-client-side.mdx}|02-pages/03-building-your-application/06-configuring:{12-error-handling.mdx}|02-pages/04-api-reference:{06-edge.mdx,08-turbopack.mdx}|02-pages/04-api-reference/01-components:{font.mdx,form.mdx,head.mdx,image-legacy.mdx,image.mdx,link.mdx,script.mdx}|02-pages/04-api-reference/02-file-conventions:{instrumentation.mdx,proxy.mdx,public-folder.mdx,src-folder.mdx}|02-pages/04-api-reference/03-functions:{get-initial-props.mdx,get-server-side-props.mdx,get-static-paths.mdx,get-static-props.mdx,next-request.mdx,next-response.mdx,use-params.mdx,use-report-web-vitals.mdx,use-router.mdx,use-search-params.mdx,userAgent.mdx}|02-pages/04-api-reference/04-config/01-next-config-js:{adapterPath.mdx,allowedDevOrigins.mdx,assetPrefix.mdx,basePath.mdx,bundlePagesRouterDependencies.mdx,compress.mdx,crossOrigin.mdx,deploymentId.mdx,devIndicators.mdx,distDir.mdx,env.mdx,exportPathMap.mdx,generateBuildId.mdx,generateEtags.mdx,headers.mdx,httpAgentOptions.mdx,images.mdx,logging.mdx,onDemandEntries.mdx,optimizePackageImports.mdx,output.mdx,pageExtensions.mdx,poweredByHeader.mdx,productionBrowserSourceMaps.mdx,proxyClientMaxBodySize.mdx,reactStrictMode.mdx,redirects.mdx,rewrites.mdx,serverExternalPackages.mdx,trailingSlash.mdx,transpilePackages.mdx,turbopack.mdx,typescript.mdx,urlImports.mdx,useLightningcss.mdx,useTypeScriptCli.mdx,webVitalsAttribution.mdx,webpack.mdx}|02-pages/04-api-reference/04-config:{01-typescript.mdx,02-eslint.mdx}|02-pages/04-api-reference/05-cli:{create-next-app.mdx,next.mdx}|02-pages/04-api-reference/06-adapters:{01-configuration.mdx,02-creating-an-adapter.mdx,03-api-reference.mdx,04-testing-adapters.mdx,05-routing-with-next-routing.mdx,06-implementing-ppr-in-an-adapter.mdx,07-runtime-integration.mdx,08-invoking-entrypoints.mdx,09-output-types.mdx,10-routing-information.mdx,11-use-cases.mdx}|03-architecture:{accessibility.mdx,fast-refresh.mdx,nextjs-compiler.mdx,supported-browsers.mdx}|04-community:{01-contribution-guide.mdx,02-rspack.mdx}<!-- NEXT-AGENTS-MD-END -->

## Operations engagement boundary

First-party engagement uses `/api/engagement` and the authenticated `record_ops_engagement` RPC into private Cloud Postgres tables. Preserve user ownership checks, reviewed account exclusions, production-only collection, and explicit tracking-start coverage. Browser visibility is a reading proxy, not proof of comprehension. Never backfill unobserved views or report missing tracking as zero. See `docs/RUNBOOK.md` for metric definitions and activation.
