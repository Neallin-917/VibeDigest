# VibeDigest Cloud Runbook

This file owns deployment, monitoring, rollback, and incident handling. It does
not own local setup or dependency versions.

## Production topology

| Surface | Platform | Repository config |
| --- | --- | --- |
| Frontend | Vercel | `frontend/` |
| Command API | Railway | `.railway/railway.ts` |
| Task worker | Railway, separate service | `.railway/railway.ts` |
| Podcast discovery | Railway cron, separate service | `.railway/railway.ts` |
| Catalog supply worker | Trusted private runner | `make process-podcast-supply` |
| Auth/data/realtime/queue | Supabase | `supabase/migrations/` |

Railway Infrastructure as Code is the single owner for all three services.
Preview changes with `npx railway config plan` and apply the reviewed plan with
`npx railway config apply --yes`. All three services use the same backend image
but different start commands. The trusted catalog runner is not deployed to
Railway and never stores ChatGPT-managed Codex authentication there.

The repository contains no local “production” deployment path. Docker Compose
is development-only. Its worker uses `--agent-only` and can consume only a
developer-scoped continuation queue, never the hosted video or catalog queues.

## Caption-only rollout

Apply `20261028081449_caption_only_submission_refunds.sql` before deploying the
API and workers. Readiness requires its refund function and private debit table.
The migration records new submission debits; it does not guess historical
charges or refund old tasks. No new audio API key is required. Supadata native
caption retrieval still uses its configured allowance, but never requests AI
transcription. Deploy both hosted and trusted catalog code so neither keeps the
retired audio fallback. Deploy the frontend/plugin with matching source limits.
Do not run the full migration directory blindly; follow the target/schema checks below.

Verify a captioned YouTube task completes, and a missing-caption task fails once,
returns its recorded debit once and offers no retry. Check guest, monthly and
purchased credits separately. No-caption failures must not invoke a transcription
provider or trigger paid fallback. Historical tasks remain readable; fresh tasks
for non-YouTube sources must be rejected before quota/queue submission.

## Release order

1. Confirm the Supabase target explicitly. Prefer an isolated development branch;
   an explicitly authorized main-project rollout is allowed after checking a
   readable backup, the existing schema and a targeted application rollback.
   A main project is not a disposable test database: never reset it or run
   destructive integration fixtures against it.
   Compare the actual schema as well as migration names: historical remote
   versions do not all match the local filenames. Do not blindly push/replay
   the whole directory or mark unapplied files as applied. In particular,
   `20260401_reset_chat_history_for_data_parts_cutover.sql` deletes historical
   chats; it is not a prerequisite to rerun for the Agent upgrade. Review and
   apply only the genuinely pending changes against the confirmed target.
2. Apply the reviewed pending migrations in `supabase/migrations/`, including
   `20260825160000_add_workload_execution_routing.sql` before enabling either
   worker profile and `20260828052805_agent_task_turns.sql` before deploying
   the unified conversation Agent. Do not infer a development database from a
   localhost frontend; confirm the Supabase project/branch explicitly.
3. Deploy/update the Railway `hosted_api` Worker and verify it polls only
   `video_processing` plus `agent_answers` with API runtime. Before enabling the
   Agent callback, provision the shared `AGENT_INTERNAL_SECRET` in Next/API/worker
   and the fixed HTTPS `AGENT_CONTINUATION_URL`; see the configuration codemap.
4. Deploy the Railway API. Its `/health/ready` endpoint must return `200`;
   it rejects traffic when either canonical submission function, workload
   classification, retry routing, `podcast_supply`, publication state, podcast
   tables, output intent, monthly quota, Agent turn contract or INSERT/UPDATE
   publication of `public.chat_messages` in `supabase_realtime` is absent.
5. Run `make sync-podcast-sources`, then verify the expected discovery and
   backfill-enabled source rows.
6. Deploy the podcast cron with `DATABASE_URL`, `PODCAST_TASK_QUEUE_NAME`, and
   `VIBEDIGEST_DEMO_USER_ID`. It does not need an LLM API key. Run it once
   manually before enabling the schedule.
7. On the trusted runner, run `make preflight-podcast-supply`,
   then run `PODCAST_MAX_JOBS=1 make process-podcast-supply`. Startup must fail
   for API-key Codex authentication or a queue/profile mismatch.

   The preflight pins `WORKER_PROFILE=trusted_codex` and `LLM_RUNTIME=codex_local`
   exactly as the batch entry point does. It checks the resolved runtime/provider,
   rejects Railway execution, requires an existing ChatGPT login, and verifies
   `MODEL_SMART` / `MODEL_FAST` against the Codex model catalog (including hidden
   models). `MODEL_ALIAS_SMART` / `MODEL_ALIAS_FAST` overrides are respected;
   defaults come from `config/llm-provider-defaults.json`. Run `codex login` on
   the trusted runner if ChatGPT authentication is missing.

   It needs no database or Supabase credentials, never imports the worker,
   connects to a database, or reads/consumes a queue, and makes no inference
   request or paid-provider fallback. It reads account/model metadata through
   the local Codex SDK; catalog membership does not prove inference success or
   remaining quota. Success prints JSON with profile, provider, plan and both
   models; any failed check exits nonzero. `CODEX_LOCAL_TIMEOUT_SECONDS` bounds
   the check (default 120 seconds). Database/queue readiness is checked only
   when the separate batch command is run.
8. Deploy the Vercel frontend.
9. Submit one controlled user video and one controlled catalog video and confirm:
   task/output transaction, PGMQ claim, heartbeat, progress writes, Realtime
   delivery, terminal state, archive, and completed handoff.
10. For an Agent-created video, close the page before completion and reopen the
    thread. Verify a single persisted continuation addresses the original private
    goal, duplicate delivery does not add a second answer, cancellation does not
    cancel the video, and answer retry does not consume video quota again.

Do not reverse steps 2 and 4: an API that calls missing private queue functions
will return `503`.

An unavailable callback must leave its delivery retryable, not archived as
completed. Inspect `vibedigest_private.agent_turns` and `task_queue_handoffs`
server-side; never expose execution tokens or raw source outputs in diagnostics.
After bounded retries, the existing chat receipt projects `agentState=failed`
and the user may retry the same input. A local continuation queue must not be
consumed by a hosted worker. During rollback, stop new Agent acceptance and drain
or deliberately cancel pending turns before removing callback configuration;
retain private state and prefer a roll-forward migration over dropping it.

## Required pre-release checks

Before running the commands below, confirm `DEV_AUTH_BYPASS=false` and
`MOCK_MODE=false`. Railway production startup fails closed if either developer
bypass is enabled.

```bash
uv sync --locked --group dev
make lint
make test-backend
cd frontend && npm run build
```

CI additionally runs the real PGMQ lifecycle test against
`ghcr.io/pgmq/pg16-pgmq:v1.5.1`. Local Docker validation is optional, but a
release must not proceed unless that CI job passes.

For frontend releases, run `cd frontend && npm run test:artifact` after the
production build. After deployment, POST empty JSON (`{}`) without credentials
to `/api/chat` and `/api/internal/agent/continue`; expect 400 and 401 respectively.
These probes must not create tasks or invoke a model. A 500 blocks acceptance:
inspect function initialization and runtime logs even if the deployment is Ready.
For changes to Agent behavior, also verify one authenticated source follow-up
against an existing completed task and inspect its answer and timestamp link;
report this separately from the credential-free route checks.

## Updating direct OpenAI models

Edit the OpenAI entries in `config/llm-provider-defaults.json`, regenerate the
frontend mirror with `cd frontend && npm run models:sync`, and check for
`MODEL_ALIAS_SMART` / `MODEL_ALIAS_FAST` overrides on every hosted consumer.
Keep other providers and the trusted catalog runtime independently configured.
Run the opt-in hosted continuation evaluation described in `docs/testing/README.md`
and a real backend JSON/guard probe before rollout; a model catalog listing alone
does not establish adapter compatibility. Verify the actual response model in
production chat metadata and a completed video task after deployment.

## Database TLS

Production Supabase must keep database SSL enforcement enabled. Application
traffic uses Supavisor transaction mode; migrations, backup/restore, and other
single-session administration should use the direct connection when IPv6 is
available, or Supavisor session mode on IPv4-only networks.

All remote `pg8000` connections verify both the certificate chain and hostname.
The Supabase production root is versioned at
`backend/certs/supabase-prod-ca-2021.crt`; its expected SHA-256 fingerprint is
`80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`
and it expires on 2031-04-26. `DATABASE_SSL_ROOT_CERT` may override the CA for a
different remote Postgres provider. Never use `CERT_NONE`, disable hostname
verification, or commit a private credential alongside the public CA.

Before and after a database-connection release:

1. Compare the bundled CA fingerprint with the certificate downloaded from the
   Supabase project Database Settings page.
2. Confirm a credential-free TLS handshake verifies the pooler hostname.
3. Run `backend/scripts/db/check_connection.py` and `/health/ready` using the
   candidate image.
4. Confirm Supabase reports database SSL enforcement enabled.
5. Monitor API, worker, podcast cron, and trusted runner logs for TLS/connection
   errors before considering the release complete.

Review the Supabase changelog and certificate expiry at least quarterly. For a
CA rotation, add the new trusted CA, validate every client, deploy the compatible
image, and only then remove the retiring CA. If an incident blocks all clients,
temporarily disabling server-side enforcement is the reversible platform
rollback; do not “fix” it by shipping a client that skips certificate checks.

## Podcast discovery schedule

The cron runs daily at 12:00 UTC (20:00 Beijing time). Each pass looks back seven days and
enqueues at most four recent episodes, then advances one resumable historical
window and enqueues at most one older episode. `config/podcast-sources.json` is
the reviewed source of truth; recent discovery requires
`discovery_enabled=true`, while historical import requires
`backfill_enabled=true`.
The job must exit after one pass. Railway skips a scheduled invocation while a
previous invocation is still running, so repeated long executions are an
incident rather than a reason to add an overlapping scheduler.

Monitor `podcast_sources.last_checked_at`, `last_success_at`, `last_error`,
`backfill_cursor`, `backfill_last_checked_at`, and `backfill_completed_at`, plus
`podcast_episodes.discovery_status`. A queue submission failure remains
retryable: the episode ledger is retained and the canonical task submission is
idempotent. Do not delete episode rows to force retries.

The cron never runs ASR or LLM work. Schedule
`PODCAST_MAX_JOBS=4 make process-podcast-supply` separately on the trusted
machine. Each invocation verifies the existing ChatGPT-managed Codex session and both
configured models against the session model catalog before database or queue access,
drains at most the configured number of `podcast_supply` jobs, then exits. Do
not copy `auth.json` into Railway. If the trusted machine is offline, leave the
durable queue intact; do not redirect catalog work to `video_processing`.

### Trusted batch receipts and lease recovery

The trusted CLI takes an exclusive file lock in the checkout's
`.reports/podcast-supply-runs/` directory. It cannot exclude consumers running
in other checkouts or on other machines. Each invocation creates a Markdown
receipt with a JSON block, written by atomic replacement. It records each claim
before dispatch and reads back the batch after each processed delivery in a
read-only, repeatable-read transaction. Empty runs record queue counts.

Check the final exit code, status and `terminal_verified` together. A successful
nonempty run requires matching job and message IDs, completed handoffs and tasks,
valid completed English and Chinese summaries, archive entries and no remaining
live queue entries for those messages. `verified_completed` counts distinct
messages, including separate retries for different outputs on the same task.
Check publication separately against `publication_status` and the block reason.
Configured model names do not establish the actual model. Missing actual model
data stays unverified and an explicit mismatch fails verification.

Interruption or an incomplete readback exits nonzero. Preserve partial results.
A hard kill may leave a running receipt. Reconcile against Postgres before
reporting success. Never manually replay a task or archive from a receipt.

The trusted CLI opens fresh database connections (15-second pg8000 socket
timeout). Only transient heartbeat connection failures use exponential backoff
capped at 10 seconds. Recovery stops within 120 seconds or earlier to reserve
10% of the visibility timeout, capped at 30 seconds. Lease timing starts before
the claim or renewal, including for scoped backfills. Renewal, retry deferral
and normal archival lock the original queue row and check its job ID, read
count and unexpired lease. A lost lease stops the batch. Claims, task writes
and archives are never automatically replayed by the recovery loop.

## Health and queue checks

- API `/health` returns `200`.
- Worker logs show polling without repeated lease or SQL errors.
- `video_processing` and `podcast_supply` depth and oldest message age are bounded.
- `vibedigest_private.task_queue_handoffs` has no growing set of stale
  `queued` records.
- Failed tasks have a terminal sanitized error after the configured maximum
  attempts.
- A controlled failed task can be retried once without a second guest-usage
  debit, then returns to `pending` with exactly one new `process:` handoff.
- Realtime task/output/chat-message changes reach the browser without HTTP
  polling. `chat_messages` must be in the `supabase_realtime` publication, with
  its existing owner-scoped RLS intact; private Agent tables must not be published.
- Podcast source checks advance on schedule without exceeding the per-run cap.
- Catalog summary provenance reports `catalog_supply`, `trusted_codex`,
  `codex_local`, and `chatgpt_subscription`.
- Public queries return only `publication_status='published'` tasks whose
  database projection reports a valid V4+ summary, takeaway, three sourced key
  points, transcript, title, and thumbnail.

Never log queue message payloads, signed media URLs, access tokens, or service
credentials.

## Incident: queue submission returns 503

1. Stop promoting new API versions.
2. Verify the migration exists on the target Supabase project.
3. Verify API `DATABASE_URL` can execute only the required private submission
   functions.
4. Confirm PGMQ extension/queue existence.
5. Retry a controlled request. Atomic rollback means a failed submission must
   not leave a new task, quota debit, or placeholder rows.

Do not fall back to FastAPI `BackgroundTasks` or in-process execution.

## Incident: growing queue / stuck jobs

1. Identify the queue. For `video_processing`, check the Railway Worker; for
   `podcast_supply`, check the trusted runner and Codex login.
2. Inspect visibility timeout, heartbeat failures, and execution timeouts.
3. Check provider rate limits and database connectivity.
4. Scale worker replicas only after confirming jobs are idempotent at the
   current stage.
5. Do not manually archive a message until terminal task/output state is
   confirmed.

## Rollback

### Frontend

Promote the last known-good Vercel deployment.

### API

Redeploy the last known-good Railway API image/revision. If its queue contract
differs, stop request traffic until API and migration compatibility is clear.

### Worker

Scale the Worker service to zero before changing an incompatible message or
database contract, then deploy the last compatible revision and resume one
replica first.

### Podcast cron and catalog worker

Disable Railway discovery before changing its rules, and stop the trusted
catalog schedule before changing its capability profile. Existing jobs remain
in `podcast_supply`; roll back code/config without moving or deleting task,
episode-ledger, handoff, or PGMQ rows.

### Database

Prefer roll-forward migrations. PGMQ extension/table/function rollback can
destroy delivery state and requires an explicit backup plus human approval.
Never delete the queue as an automatic rollback step.

## Secrets

Deployment and CI secrets are managed outside Git. Verify migrations and
deployments by names, counts, permissions, and redacted mappings only. Never
print or paste secret values into reports or logs.

### Billing consistency release (Issue #133)

Apply `20260919171942_fix_subscription_quota_lifecycle.sql` before deploying the API
and frontend; both now reference its nullable profile columns. Run the billing lifecycle
suite through `make test-queue-integration` against an isolated database first. No live
subscription backfill or historical allowance reset is part of this migration.

After deployment verify the retired charge endpoint returns 410 for an authenticated
request, profile reads include the new columns, and an existing account displays the
correct plan. Audit Creem product amounts/currency/intervals against the customer plan
catalog without charging a card. Historical rows remain unknown for billing interval
and renewal status until a matching provider event arrives; do not guess or bulk-fill.
Keep Coinbase webhook verification configured while historical orders need reconciliation.
The existing refund eligibility rule is unchanged; any broader refund policy requires
an explicit business decision. Search engine indexing remains a separate acceptance step.

### Operations engagement collection

`20261110071756_ops_engagement_events.sql` adds private minimal engagement events and an authenticated RPC. Apply the migration and deploy the frontend collector before enabling collection. The config table is intentionally empty: after checking the production collector, insert its actual enablement timestamp into `vibedigest_private.ops_engagement_config(singleton, started_at)`. Do not backdate it. Verify with an authorized external-account test and read back events; internal excluded accounts must produce no rows. No production migration or activation is performed by the daily report script.

The collector rejects nonproduction hosts, preview/E2E traffic, anonymous users, and task events for another owner, guest/catalog/Demo/deleted/incomplete tasks. The reviewed nonempty exclusion list is required. Events contain only user/task IDs, event name, server timestamp and Shanghai date. Visits deduplicate per user/day; result events per user/task/type. No emails, IPs, message text or page URLs are stored. Reading is a browser-reported proxy: at least 20 cumulative seconds with summary in viewport and tab visible, not proof of comprehension.

Daily view/read rates use tasks created and completed by that Shanghai day's end, and events received before that day's end. Cross-day reads are not counted in these same-day rates. Completion cutoff uses the existing task `updated_at` proxy. Seven-day revisit uses users registered seven days before the report date, with any authenticated visible visit on days 1–7. Missing schema/config, incomplete tracking coverage and empty cohorts are unavailable/no-sample, never zero. Coverage requires a full Shanghai day and, for revisit, the full cohort window. Collection outages must be investigated before interpreting zero events; deployment alone does not prove continuous delivery.
