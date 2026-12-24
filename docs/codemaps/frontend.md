# Frontend Codemap

> Last verified: 2026-08-25
> Scope: current Cloud UI implementation, not historical performance analysis

## Product boundary

The frontend is a Next.js App Router application deployed on Vercel. It owns
the browser experience and small session-aware BFF routes. Postgres remains
the task-state authority and Supabase Realtime remains the only live task
transport.

Public metadata, JSON-LD, sitemap and robots use the production origin in
`src/lib/seo.ts` independently of authentication settings. Explore and topic
pages share `libraryCanonicalPath` for unfiltered pagination. Searches, filters
and page one point to the collection root.

The data flow is intentionally singular:

```text
Browser
  ├── HTTP command ──> Next.js BFF ──> FastAPI ──> Postgres transaction + PGMQ
  └── Realtime subscription <──────────────────── committed task/output changes
```

The browser never polls task status. `frontend/src/lib/task-live.ts` owns the
Supabase Realtime subscription, while Postgres remains the source of truth.

Task result pages use `TaskContentDisclosure` to show short summaries and key ideas
in full. Disclosure controls appear only when rendered content exceeds the section's
line-height budget and the preview plus control saves at least two body lines.
Resizing remeasures both body and preview without resetting an explicit
expansion. The full digest follows the same rule. Long sections use native closed
`details` with a short text excerpt, hiding the full body from assistive technology
and avoiding clipped text lines. Server-rendered disclosures work without JavaScript;
client measurement opens short sections and removes their controls.

`frontend/src/lib/pending-handoff.ts` owns browser input continuity through login.
Landing and chat store a versioned receipt bound to destination, scope, task and
explicit thread. Chat consumes it only after authentication and interaction
readiness, on the matching destination. Locale and task-slug changes preserve
source identity; legacy plain text may resume only in a fresh workspace. This
local input receipt does not replace committed conversation or task state.

`src/lib/agent/source-index.ts` owns versioned internal source segments. Search
returns lexical matches; `read_source` includes adjacent passages to retain the
subject and qualifications of a match. Unknown/stale IDs cannot expand into
context, and all returned text shares the existing per-read and per-turn budgets.
Only projected answer text, source links and task receipts reach the UI.

## Stack

| Concern | Implementation |
| --- | --- |
| Framework | Next.js 16 App Router, React 19, TypeScript |
| Styling | Tailwind CSS 4 |
| UI primitives | shadcn-style local components backed by granular Radix packages |
| Chat | Vercel AI SDK UI |
| Auth/data | Supabase SSR and browser clients |
| Server state | TanStack Query |
| Unit tests | Vitest + Testing Library |
| Browser tests | Playwright |

Exact versions belong to `frontend/package.json` and
`frontend/package-lock.json`, not this codemap.

## Route map

```text
src/app/
├── (root)/layout.tsx, page.tsx       # static English shell for `/` redirect
├── global-not-found.tsx              # locale-aware full-document 404
├── manifest.ts, robots.ts, sitemap.ts
├── [lang]/
│   ├── layout.tsx                    # locale root; owns `<html lang>`
│   ├── page.tsx                      # landing page
│   ├── chat/                         # primary chat workspace
│   ├── explore/                      # public task discovery
│   ├── login/ and auth/callback/     # authentication
│   ├── policies/                    # public refund and payment terms
│   ├── (main)/
│   │   ├── tasks/[id]/               # task result
│   │   └── settings/                 # account and pricing
│   └── about, faq, privacy, terms
└── api/
    ├── process-video/                # authenticated FastAPI proxy
    ├── chat/                         # streamed AI chat and tools
    ├── tasks/[id]/transcript/        # retired public endpoint; returns 404
    ├── threads/                      # thread persistence
    ├── image-proxy/                  # constrained media proxy
    └── health/backend-origin/        # deployment diagnostic
```

## Component and state ownership

| Area | Owner | Notes |
| --- | --- | --- |
| Chat workspace | `src/components/chat/` | Conversation UI and task data parts |
| Task presentation | `src/components/tasks/` | Source overview, insights, player and source-scoped follow-up; no public transcript surface |
| Public podcast library | `src/components/templates/ServerCommunityTemplates.tsx` + `CommunityTemplates.tsx` | Server-filtered 18-item pages, source aggregation, projected card data, responsive editorial/compact layout |
| Inline knowledge blocks | `src/components/chat/KnowledgeUiBlocks.tsx` | Whitelisted table, chart, and steps renderers for validated V5 summary data |
| App shell | `src/components/layout/` | Navigation, sidebar, feedback |
| Shared primitives | `src/components/ui/` | Check here before creating a component; use CVA for variants |
| Server-state hooks | `src/hooks/` | Query keys, tasks, threads, auth-derived behavior |
| Account session state | `src/components/providers.tsx` + `src/hooks/useAccountQueries.ts` | One auth listener updates the shared current-user/profile query cache |
| Backend commands | `src/lib/api.ts` | Typed browser-facing API client |
| Live task events | `src/lib/task-live.ts` | Supabase Realtime only |
| Supabase clients | `src/lib/supabase*.ts` | Browser/public and server credential boundaries |

Public policy pages render outside `MainShell`. Protected-route redirects and
all authentication methods preserve the localized return path, query, and anchor
through `locale-navigation.ts`.

The landing uses an in-flow `LandingNav` home variant; library and content pages
retain their floating navigation shells. Its centered URL composer uses the
opt-in `ChatInput` landing variant, preserving the existing auth handoff.
The hero digest presents a source strip, summary and key ideas, then a
source-grounded follow-up link in one reading surface; phones stack these in
the same order. Home navigation includes the capability overview anchor.
The public preview shows up to 8/6/4 episodes at desktop/narrow desktop/mobile
widths, with compact horizontal cards on phones. The homepage presents a compact three-column feature overview between the digest
and podcast library, omits Topics, keeps support under FAQ, and renders Basic/Pro
pricing with a monthly/yearly display toggle from the customer plan catalog.
FAQ structured data shares the visible copy; the capability overview has no HowTo schema.

The landing digest pins one public example in `src/lib/landing-demo.ts`. Its CTA
opens `/[lang]/chat?task=...`; the existing chat page verifies public availability
before showing the task, and retains that task through the sign-in handoff.
The CTA is offered only for the pinned episode's supported summary languages.
Its original episode cover is bundled as `public/landing-openclaw.jpg` and served
through Next's responsive image optimizer, avoiding an external image fetch at
page render time.
Small landing, compact library, and chat cards serve standard YouTube covers directly at 320 px. If the CDN fails in the browser, they retry the original cover through Next Image. Featured covers keep responsive optimization.
Optimized images use the cache minimum in `frontend/next.config.ts` to avoid
frequently reprocessing stable covers. Replacing an image at the same URL can
leave its old optimized version cached; use a new versioned source URL when an
update must appear immediately. Card `sizes` must match their layout's displayed
width, including the landing preview's four-column grid and fixed compact rows.
Direct entry freshly validates a completed summary in the route language. A
missing, withdrawn, or unreachable example shows a retry/new-chat recovery state
instead of entering private thread initialization; existing conversations retain
their authenticated restoration path. The inline pinned digest never substitutes
another summary language, including while changing locales.
The local visual demo uses the complete published English/Chinese summary snapshot
in `src/lib/fixtures/landing-demo-summaries.json` for this episode; production still
reads persisted task outputs. Inline digests render the overview, every key point,
its significance, and all sections, with source evidence available in a disclosure.
A standalone completed digest opens at the beginning; sending a follow-up resumes
conversation scrolling.
When its first follow-up receives a thread ID, the finished messages seed the
workspace remount so the digest and new answer remain visible.

Public task details pair the real source cover with the title and locale-matched
summary, then show three expandable key-point previews beside validated summary
`uiBlocks` when available. No illustration is inferred from episode titles; absent
blocks collapse the layout to one reading column. The existing source-scoped
follow-up appears before the full-digest disclosure. Long lead summaries remain
fully available through a native disclosure, and missing covers retain the source link.

Task URL paths are owned by `src/lib/task-path.ts`; metadata, social URLs,
sitemap and discovery cards share that builder, including its title punctuation.
Published, locale-matched digest slug aliases use permanent redirects (HTTP 308
before streaming; an immediate meta refresh after streaming starts). Private or
language-unavailable aliases retain temporary redirects. Canonical URLs omit
navigation query state; both ID-only and slug aliases retain validated return and
conversation parameters through `src/lib/task-navigation.ts`.

Library navigation keeps filters and pagination in the URL. Detail links retain
the validated originating library path and episode anchor, including when the
digest is in another language. `TaskDetailRefresh` refreshes the server projection
after Realtime task/summary changes and subscription recovery; it never polls.
The shared inline-task subscription also re-reads on reconnect and ignores older
row versions so a stale read cannot replace a newer result.
| Durable chat schema | `src/lib/chat-message-boundary.ts` | Validate request, replay, and persistence boundaries |
| Follow-up context budget | `src/app/api/chat/context-budget.ts` | Keep recent complete UI messages within message and character limits |
| Task Agent | `src/lib/agent/` | Shared intent/tools/runner, signed backend client, source index and citations |
| Chat updates | `src/components/chat/useChatRealtime.ts` | INSERT/UPDATE subscription, reconnect snapshot, buffered merge during streaming; no HTTP polling |
| Locale content | `src/lib/i18n.ts` | `en` and `zh` |

Transient loading UI must not be persisted as an empty assistant message. Chat
messages cross the single `chat-message-boundary.ts` validation boundary.
The Agent chooses when to read a locale-matched summary, search or read source
evidence. Source content is untrusted. A public projection strips all native tool
results from streaming/persistence. Continuations use the same runner and tool
definitions, but no action tools. Durable metadata drives answer retry/cancel UI.

## Rendering rules

- Landing library previews show at most two rows: 2 items on phones, 4 from
  640px, 6 from 1024px, and 8 from 1280px. The server selects from bounded recent
  candidates, prioritizing the route language and then distinct shows before
  repeated shows. This selection does not change full-library ordering.
- The chat shell owns the dynamic viewport height. Its workspace and sidebar
  inherit that height; messages scroll in the remaining flex space above the
  composer. Do not reserve a fixed message padding block for the composer.
- Welcome examples use their content container width: two columns below 36rem,
  three from 36rem, and four from 48rem. Sidebar expansion must affect the grid
  through available space, without a separate viewport-based column rule.
- Prefer Server Components for static or server-owned reads.
- Keep localized document language in the `[lang]` root layout from route
  params. Request headers may localize the global 404, but must not make the
  public locale tree dynamic.
- Add `"use client"` only for browser APIs, Realtime, state, or interaction.
- Keep command routes thin: authenticate, validate, forward, normalize errors.
- Do not reproduce backend workflow or provider fallback logic in Next.js.
- Keep task loading calm and explicit; avoid decorative skeletons, shimmer, and
  redundant progress surfaces.
- Keep browser-visible errors sanitized through `safe-error.ts`.
- Keep public-library filtering in URL state and Server Components. Load more on
  the same route; do not send every card's complete summary payload to the client.
- Fetch only summary outputs for the first task-detail render. Public task
  details never fetch/render transcripts; evidence reaches the Agent privately.
- Treat model-selected UI as data, not markup: `summary-contract.ts` validates
  `ui_blocks` again in the browser and `KnowledgeUiBlocks.tsx` renders only the
  approved table, bar-chart, and steps shapes. Malformed blocks disappear while
  the text summary remains readable.

## Validation

```bash
cd frontend
npm run lint
npm run test -- --run
npm run build
```

Run these under Node 24, the runtime declared by `.nvmrc` and
`package.json#engines`.

### Editorial public pages and Rare UI

The landing page retains its complete content and live submission, account,
pricing and support flows. `components/landing/landing-design.css` owns the
homepage composition. `components/tasks/TaskReadingNav.tsx` and
`task-reading.module.css` supply document-scrolling navigation for the actual
sections available in each task, including nested key ideas; the mobile view
uses section anchors. Data loading, evidence, disclosure and follow-up contracts
remain unchanged.

`components/ui/rare/` contains Rare UI FAQ, Rail TOC and Theme Selector with
license/provenance notices. `layout/AppearanceSelector.tsx` preserves the user's
light/dark choice locally; the locale layout initializes it before paint, and
`globals.css` owns both semantic palettes. FAQ and Rail TOC respect reduced
motion. Full homepage and task footer credits retain the required attribution.
