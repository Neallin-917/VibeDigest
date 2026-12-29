import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import scoped_session, sessionmaker

from api.routes.system import TASK_SUBMISSION_READINESS_SQL
from db_client import DBClient
from services.catalog_backfill_scope import ScopedCatalogSummaryQueue
from services.catalog_supply_receipt import CatalogSupplyReceipt
from services.task_queue import (
    GuestQuotaExceededError,
    PostgresTaskQueue,
    QuotaExceededError,
)

pytestmark = [pytest.mark.integration, pytest.mark.pgmq]

PROJECT_ROOT = Path(__file__).resolve().parents[3]
MIGRATIONS_DIR = PROJECT_ROOT / "supabase" / "migrations"
AUTH_USER_ID = "00000000-0000-0000-0000-000000000001"
CHAT_TITLE_BACKFILL_MIGRATION = (
    MIGRATIONS_DIR / "20260730151823_backfill_default_chat_thread_titles.sql"
)


def _valid_public_summary() -> dict[str, object]:
    return {
        "version": 5,
        "language": "zh",
        "tl_dr": "这是一条已经通过质量门禁、可以直接展示在公开播客库中的核心结论。",
        "overview": (
            "This deliberately complete overview is longer than the publication threshold "
            "and represents a source-grounded summary produced by the canonical pipeline."
        ),
        "keypoints": [
            {
                "title": "Point one",
                "detail": "Detailed explanation one.",
                "evidence": "Evidence one.",
            },
            {
                "title": "Point two",
                "detail": "Detailed explanation two.",
                "evidence": "Evidence two.",
            },
            {
                "title": "Point three",
                "detail": "Detailed explanation three.",
                "evidence": "Evidence three.",
            },
        ],
    }


@pytest.fixture(scope="module")
def pgmq_db() -> DBClient:
    database_url = os.getenv(
        "TEST_DATABASE_URL",
        "postgresql://postgres:password@localhost:15432/langgraph",
    )
    engine = create_engine(database_url)
    try:
        with engine.begin() as connection:
            connection.execute(text("select 1"))
    except OperationalError as exc:
        pytest.fail(f"PGMQ integration database is not reachable: {exc}")

    platform_sql = """
    create extension if not exists "uuid-ossp";
    create schema if not exists auth;
    create table if not exists auth.users (
      id uuid primary key,
      email text
    );
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then
        create role anon;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role authenticated;
      end if;
    end
    $$;
    create or replace function auth.uid()
    returns uuid language sql stable as $$
      select null::uuid
    $$;
    insert into auth.users (id, email)
    values ('00000000-0000-0000-0000-000000000001', 'queue@example.com')
    on conflict (id) do nothing;
    """

    with engine.begin() as connection:
        connection.exec_driver_sql(platform_sql)
        connection.exec_driver_sql("""CREATE TABLE IF NOT EXISTS public._test_applied_migrations (
          name text primary key
        )""")
        raw_connection = connection.connection.driver_connection
        with raw_connection.cursor() as cursor:
            cursor.execute("SELECT name FROM public._test_applied_migrations")
            applied = {row[0] for row in cursor.fetchall()}
            for migration in sorted(MIGRATIONS_DIR.glob("*.sql")):
                if migration.name in applied:
                    continue
                # Execute migration files through psycopg directly. SQLAlchemy's
                # exec_driver_sql passes an empty mapping to psycopg2, which
                # misinterprets literal "%" characters in PL/pgSQL RAISE and
                # format expressions as DBAPI placeholders.
                cursor.execute(migration.read_text())
                cursor.execute(
                    "INSERT INTO public._test_applied_migrations(name) VALUES (%s)",
                    (migration.name,),
                )

    client = DBClient()
    client.db_url = database_url
    client.engine = engine
    client.Session = scoped_session(sessionmaker(bind=engine))
    return client


def _create_queue(db: DBClient, queue_name: str) -> None:
    db._execute_query(
        "select pgmq.create(:queue_name)",
        {"queue_name": queue_name},
    )


def test_task_submission_database_contract_is_ready_after_migrations(
    pgmq_db: DBClient,
):
    rows = pgmq_db._execute_query(TASK_SUBMISSION_READINESS_SQL)

    assert rows == [
        {
            "submission_function_ready": True,
            "queue_schema_ready": True,
            "task_intent_ready": True,
            "output_intent_ready": True,
            "output_provenance_ready": True,
            "monthly_quota_ready": True,
            "publication_status_ready": True,
            "podcast_sources_ready": True,
            "podcast_episodes_ready": True,
            "workload_kind_ready": True,
            "catalog_queue_ready": True,
            "retry_routing_ready": True,
            "agent_turns_ready": True,
            "chat_realtime_ready": True,
        }
    ]


@pytest.mark.parametrize("read_only_first", [False, True])
def test_atomic_submit_read_and_archive(pgmq_db: DBClient, read_only_first: bool):
    queue_name = f"video_processing_test_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, queue_name)
    queue = PostgresTaskQueue(pgmq_db, queue_name=queue_name)
    video_url = f"https://example.com/video/{uuid4()}"

    # Inject a real 25006 on the first transaction only, as a pooler can.
    if read_only_first:
        pgmq_db.Session().execute(text("SET TRANSACTION READ ONLY"))
    submission = queue.submit_process_video(
        video_url=video_url,
        user_id=AUTH_USER_ID,
        guest_id=None,
    )
    duplicate = queue.submit_process_video(
        video_url=video_url,
        user_id=AUTH_USER_ID,
        guest_id=None,
    )

    assert submission.resolution == "created"
    assert duplicate.resolution == "reused_inflight"
    assert duplicate.task_id == submission.task_id
    assert duplicate.message_id == submission.message_id

    task_rows = pgmq_db._execute_query(
        "select * from public.tasks where id = cast(:task_id as uuid)",
        {"task_id": submission.task_id},
    )
    output_rows = pgmq_db._execute_query(
        "select kind from public.task_outputs where task_id = cast(:task_id as uuid)",
        {"task_id": submission.task_id},
    )
    assert len(task_rows) == 1
    assert task_rows[0]["workload_kind"] == "user_submission"
    assert {row["kind"] for row in output_rows} == {
        "script",
        "summary",
    }

    if read_only_first:
        pgmq_db.Session().execute(text("SET TRANSACTION READ ONLY"))
    jobs = queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )
    assert len(jobs) == 1
    assert jobs[0].read_count == 1
    assert jobs[0].message == {
        "version": 1,
        "kind": "process_video",
        "job_id": jobs[0].job_id,
        "task_id": submission.task_id,
    }
    queue.archive(
        job_id=jobs[0].job_id,
        message_id=jobs[0].message_id,
        status="completed",
    )

    handoff = pgmq_db._execute_query(
        """
        select status
        from vibedigest_private.task_queue_handoffs
        where job_id = cast(:job_id as uuid)
        """,
        {"job_id": jobs[0].job_id},
    )
    assert handoff == [{"status": "completed"}]


def test_podcast_submission_uses_queue_and_publishes_only_after_quality_gate(
    pgmq_db: DBClient, tmp_path,
):
    user_queue_name = f"video_processing_user_{uuid4().hex[:12]}"
    catalog_queue_name = f"podcast_supply_test_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, user_queue_name)
    _create_queue(pgmq_db, catalog_queue_name)
    queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=user_queue_name,
        catalog_queue_name=catalog_queue_name,
    )
    user_id = str(uuid4())
    video_url = f"https://www.youtube.com/watch?v={uuid4().hex[:11]}"
    pgmq_db._execute_query(
        "insert into auth.users (id, email) values (cast(:id as uuid), :email)",
        {"id": user_id, "email": f"{user_id}@example.com"},
    )

    submission = queue.submit_catalog_video(
        video_url=video_url,
        user_id=user_id,
        output_intent={"target_locale": "zh"},
        publish_on_complete=True,
    )
    queued_task = pgmq_db.get_task(submission.task_id)

    assert submission.resolution == "created"
    assert queued_task is not None
    assert queued_task["is_demo"] is True
    assert queued_task["publication_status"] == "processing"
    assert queued_task["publish_on_complete"] is True
    assert queued_task["workload_kind"] == "catalog_supply"
    assert queued_task["output_intent"]["required_locales"] == ["en", "zh"]
    summary_locales = {
        output["locale"]
        for output in pgmq_db.get_task_outputs(submission.task_id)
        if output["kind"] == "summary"
    }
    assert summary_locales == {"en", "zh"}
    assert (
        PostgresTaskQueue(
            pgmq_db,
            queue_name=user_queue_name,
        ).read(visibility_timeout_seconds=30, max_poll_seconds=1)
        == []
    )
    catalog_jobs = PostgresTaskQueue(
        pgmq_db,
        queue_name=catalog_queue_name,
    ).read(visibility_timeout_seconds=30, max_poll_seconds=1)
    assert len(catalog_jobs) == 1

    source_slug = f"quality-source-{uuid4().hex[:10]}"
    source_rows = pgmq_db._execute_query(
        """
        insert into public.podcast_sources (slug, name, source_url, active, auto_publish)
        values (:slug, :name, :source_url, true, true)
        returning id
        """,
        {
            "slug": source_slug,
            "name": "Quality Source",
            "source_url": f"https://example.com/source/{source_slug}",
        },
    )
    pgmq_db._execute_query(
        """
        insert into public.podcast_episodes (
          source_id, external_id, video_url, title, task_id, discovery_status
        )
        values (
          cast(:source_id as uuid), :external_id, :video_url, :title,
          cast(:task_id as uuid), 'queued'
        )
        """,
        {
            "source_id": source_rows[0]["id"],
            "external_id": uuid4().hex,
            "video_url": video_url,
            "title": "A quality-gated podcast episode",
            "task_id": submission.task_id,
        },
    )
    pgmq_db.update_task_status(
        submission.task_id,
        status="processing",
        progress=90,
        video_title="A quality-gated podcast episode",
        thumbnail_url="https://i.ytimg.com/vi/quality/maxresdefault.jpg",
        author="Quality Source",
    )

    outputs = pgmq_db.get_task_outputs(submission.task_id)
    chinese_summary = next(
        output
        for output in outputs
        if output["kind"] == "summary" and output["locale"] == "zh"
    )
    english_summary = next(
        output
        for output in outputs
        if output["kind"] == "summary" and output["locale"] == "en"
    )
    script = next(output for output in outputs if output["kind"] == "script")
    pgmq_db.update_output_status(
        chinese_summary["id"],
        status="completed",
        progress=100,
        content=json.dumps(_valid_public_summary(), ensure_ascii=False),
        locale="zh",
    )
    pgmq_db.update_output_status(
        script["id"],
        status="completed",
        progress=100,
        content="A complete transcript is available for source-grounded reading.",
        locale="zh",
    )
    pgmq_db.update_task_status(
        submission.task_id,
        status="completed",
        progress=100,
    )
    single_locale_task = pgmq_db.get_task(submission.task_id)
    assert single_locale_task is not None
    assert single_locale_task["publication_status"] == "pending_review"
    assert single_locale_task["publication_block_reason"] == "bilingual_summary_missing"

    english_payload = _valid_public_summary()
    english_payload["language"] = "en"
    english_payload["tl_dr"] = (
        "This is a sufficiently complete public catalog takeaway in English."
    )
    pgmq_db.update_output_status(
        english_summary["id"],
        status="completed",
        progress=100,
        content=json.dumps(english_payload, ensure_ascii=False),
        locale="en",
    )

    published_task = pgmq_db.get_task(submission.task_id)
    duplicate = queue.submit_catalog_video(
        video_url=video_url,
        user_id=user_id,
        output_intent={"target_locale": "zh"},
        publish_on_complete=True,
    )
    profile = pgmq_db._execute_query(
        "select usage_count from public.profiles where id = cast(:id as uuid)",
        {"id": user_id},
    )

    assert published_task is not None
    assert published_task["publication_status"] == "published"
    assert published_task["published_at"] is not None
    assert published_task["publication_block_reason"] is None
    assert published_task["public_keypoint_count"] == 3
    assert published_task["public_quality_score"] == 100
    assert published_task["podcast_source_slug"] == source_slug
    assert duplicate.task_id == submission.task_id
    assert duplicate.resolution == "reused_completed"
    assert profile == [{"usage_count": 0}]

    pgmq_db.update_task_status(
        submission.task_id,
        status="processing",
        progress=50,
    )
    retrying_task = pgmq_db.get_task(submission.task_id)
    assert retrying_task is not None
    assert retrying_task["publication_status"] == "processing"
    assert retrying_task["published_at"] is None

    pgmq_db.update_task_status(
        submission.task_id,
        status="completed",
        progress=100,
    )
    republished_task = pgmq_db.get_task(submission.task_id)
    assert republished_task is not None
    assert republished_task["publication_status"] == "published"

    receipt = CatalogSupplyReceipt(tmp_path, 1)
    job = catalog_jobs[0]
    receipt.record_delivery(job)
    receipt.verify(pgmq_db.engine, "test", catalog_queue_name)
    assert not receipt.data["terminal_verified"]
    catalog = PostgresTaskQueue(pgmq_db, queue_name=catalog_queue_name)
    catalog.archive_delivery(job, "completed")
    receipt.verify(pgmq_db.engine, "test", catalog_queue_name)
    assert receipt.data["terminal_verified"]
    assert receipt.data["verified_completed"] == 1


def test_catalog_task_with_incomplete_summary_stays_out_of_public_library(
    pgmq_db: DBClient,
):
    queue_name = f"podcast_quality_reject_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, queue_name)
    user_id = str(uuid4())
    pgmq_db._execute_query(
        "insert into auth.users (id, email) values (cast(:id as uuid), :email)",
        {"id": user_id, "email": f"{user_id}@example.com"},
    )
    submission = PostgresTaskQueue(
        pgmq_db,
        catalog_queue_name=queue_name,
    ).submit_catalog_video(
        video_url=f"https://www.youtube.com/watch?v={uuid4().hex[:11]}",
        user_id=user_id,
        output_intent={"target_locale": "zh"},
        publish_on_complete=True,
    )
    pgmq_db.update_task_status(
        submission.task_id,
        status="processing",
        progress=90,
        video_title="Incomplete summary fixture",
        thumbnail_url="https://i.ytimg.com/vi/incomplete/maxresdefault.jpg",
    )
    outputs = pgmq_db.get_task_outputs(submission.task_id)
    for output in outputs:
        output_locale = output["locale"] or "zh"
        pgmq_db.update_output_status(
            output["id"],
            status="completed",
            progress=100,
            content=json.dumps({
                "version": 5,
                "language": output_locale,
                "overview": "too short",
                "keypoints": [],
            })
            if output["kind"] == "summary"
            else "Transcript exists, but the summary contract is incomplete.",
            locale=output_locale,
        )
    pgmq_db.update_task_status(
        submission.task_id,
        status="completed",
        progress=100,
    )

    task = pgmq_db.get_task(submission.task_id)
    assert task is not None
    assert task["publication_status"] == "pending_review"
    assert task["published_at"] is None
    assert task["publication_block_reason"] == "summary_contract_invalid"


def test_legacy_catalog_submission_cannot_route_to_user_queue(pgmq_db: DBClient):
    user_queue_name = f"legacy_user_queue_{uuid4().hex[:10]}"
    _create_queue(pgmq_db, user_queue_name)
    user_id = str(uuid4())
    pgmq_db._execute_query(
        "insert into auth.users (id, email) values (cast(:id as uuid), :email)",
        {"id": user_id, "email": f"{user_id}@example.com"},
    )

    rows = pgmq_db._execute_query(
        """
        select * from vibedigest_private.submit_video_task(
          cast(:user_id as uuid),
          :video_url,
          null,
          1,
          '{}'::jsonb,
          :legacy_queue_name,
          true,
          false
        )
        """,
        {
            "user_id": user_id,
            "video_url": f"https://example.com/legacy-catalog/{uuid4()}",
            "legacy_queue_name": user_queue_name,
        },
    )

    assert rows[0]["resolution"] == "created"
    assert (
        PostgresTaskQueue(
            pgmq_db,
            queue_name=user_queue_name,
        ).read(visibility_timeout_seconds=30, max_poll_seconds=1)
        == []
    )
    catalog_jobs = PostgresTaskQueue(
        pgmq_db,
        queue_name="podcast_supply",
    ).read(visibility_timeout_seconds=30, max_poll_seconds=1)
    assert len(catalog_jobs) == 1
    task = pgmq_db.get_task(str(rows[0]["task_id"]))
    assert task is not None
    assert task["workload_kind"] == "catalog_supply"


def test_retry_task_resets_terminal_state_and_reuses_the_process_message_contract(
    pgmq_db: DBClient,
):
    queue_name = f"video_processing_retry_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, queue_name)
    queue = PostgresTaskQueue(pgmq_db, queue_name=queue_name)

    submission = queue.submit_process_video(
        video_url=f"https://example.com/retry/{uuid4()}",
        user_id=AUTH_USER_ID,
        guest_id=None,
    )
    original_job = queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )[0]

    pgmq_db.update_task_status(
        submission.task_id,
        status="error",
        progress=100,
        error="temporary provider outage",
    )
    queue.archive(
        job_id=original_job.job_id,
        message_id=original_job.message_id,
        status="failed",
    )

    retry_message_id = queue.submit_retry_task(
        task_id=submission.task_id,
        user_id=AUTH_USER_ID,
        guest_id=None,
    )
    duplicate_retry_message_id = queue.submit_retry_task(
        task_id=submission.task_id,
        user_id=AUTH_USER_ID,
        guest_id=None,
    )

    assert duplicate_retry_message_id == retry_message_id
    retried_task = pgmq_db.get_task(submission.task_id)
    assert retried_task is not None
    assert retried_task["status"] == "pending"
    assert retried_task["progress"] == 0
    assert retried_task["error_message"] == ""

    retry_job = queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )[0]
    assert retry_job.message == {
        "version": 1,
        "kind": "process_video",
        "job_id": retry_job.job_id,
        "task_id": submission.task_id,
    }
    assert retry_job.message_id == retry_message_id


def test_catalog_task_retry_returns_to_catalog_queue(pgmq_db: DBClient):
    user_queue_name = f"video_processing_user_retry_{uuid4().hex[:10]}"
    catalog_queue_name = f"podcast_supply_retry_{uuid4().hex[:10]}"
    _create_queue(pgmq_db, user_queue_name)
    _create_queue(pgmq_db, catalog_queue_name)
    submitting_queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=user_queue_name,
        catalog_queue_name=catalog_queue_name,
    )
    catalog_worker_queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=catalog_queue_name,
    )
    user_id = str(uuid4())
    pgmq_db._execute_query(
        "insert into auth.users (id, email) values (cast(:id as uuid), :email)",
        {"id": user_id, "email": f"{user_id}@example.com"},
    )

    submission = submitting_queue.submit_catalog_video(
        video_url=f"https://example.com/catalog-retry/{uuid4()}",
        user_id=user_id,
        publish_on_complete=True,
    )
    original_job = catalog_worker_queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )[0]
    pgmq_db.update_task_status(
        submission.task_id,
        status="error",
        progress=100,
        error="temporary failure",
    )
    catalog_worker_queue.archive(
        job_id=original_job.job_id,
        message_id=original_job.message_id,
        status="failed",
    )

    retry_message_id = submitting_queue.submit_retry_task(
        task_id=submission.task_id,
        user_id=user_id,
        guest_id=None,
    )

    assert (
        PostgresTaskQueue(
            pgmq_db,
            queue_name=user_queue_name,
        ).read(visibility_timeout_seconds=30, max_poll_seconds=1)
        == []
    )
    retry_job = catalog_worker_queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )[0]
    assert retry_job.message_id == retry_message_id
    assert retry_job.message["task_id"] == submission.task_id


def test_catalog_output_retry_returns_to_catalog_queue(pgmq_db: DBClient):
    user_queue_name = f"video_processing_output_{uuid4().hex[:10]}"
    catalog_queue_name = f"podcast_supply_output_{uuid4().hex[:10]}"
    _create_queue(pgmq_db, user_queue_name)
    _create_queue(pgmq_db, catalog_queue_name)
    submitting_queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=user_queue_name,
        catalog_queue_name=catalog_queue_name,
    )
    catalog_worker_queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=catalog_queue_name,
    )
    user_id = str(uuid4())
    pgmq_db._execute_query(
        "insert into auth.users (id, email) values (cast(:id as uuid), :email)",
        {"id": user_id, "email": f"{user_id}@example.com"},
    )
    submission = submitting_queue.submit_catalog_video(
        video_url=f"https://example.com/catalog-output/{uuid4()}",
        user_id=user_id,
    )
    process_job = catalog_worker_queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )[0]
    catalog_worker_queue.archive(
        job_id=process_job.job_id,
        message_id=process_job.message_id,
        status="failed",
    )
    summary = next(
        output
        for output in pgmq_db.get_task_outputs(submission.task_id)
        if output["kind"] == "summary"
    )
    pgmq_db.update_output_status(summary["id"], status="error", progress=100)

    retry_message_id = submitting_queue.submit_retry_output(
        output_id=summary["id"],
        user_id=user_id,
        guest_id=None,
    )

    assert (
        PostgresTaskQueue(
            pgmq_db,
            queue_name=user_queue_name,
        ).read(visibility_timeout_seconds=30, max_poll_seconds=1)
        == []
    )
    retry_job = catalog_worker_queue.read(
        visibility_timeout_seconds=30,
        max_poll_seconds=1,
    )[0]
    assert retry_job.message_id == retry_message_id
    assert retry_job.message["output_id"] == str(summary["id"])


def test_default_chat_title_backfill_is_useful_and_idempotent(pgmq_db: DBClient):
    task_id = str(uuid4())
    task_thread_id = str(uuid4())
    url_thread_id = str(uuid4())
    descriptive_thread_id = str(uuid4())
    custom_thread_id = str(uuid4())
    empty_thread_id = str(uuid4())
    original_updated_at = "2026-01-02T03:04:05+00:00"
    thread_ids = [
        task_thread_id,
        url_thread_id,
        descriptive_thread_id,
        custom_thread_id,
        empty_thread_id,
    ]

    with pgmq_db.engine.begin() as connection:
        connection.execute(
            text(
                """
                insert into public.tasks (
                    id, user_id, video_url, video_title, status
                ) values (
                    cast(:task_id as uuid),
                    cast(:user_id as uuid),
                    :video_url,
                    :video_title,
                    'completed'
                )
                """
            ),
            {
                "task_id": task_id,
                "user_id": AUTH_USER_ID,
                "video_url": "https://youtube.com/watch?v=task-video",
                "video_title": "A real video title",
            },
        )
        connection.execute(
            text(
                """
                insert into public.chat_threads (
                    id, user_id, task_id, title, updated_at
                ) values
                    (cast(:task_thread_id as uuid), cast(:user_id as uuid), cast(:task_id as uuid), 'New Chat', cast(:updated_at as timestamptz)),
                    (cast(:url_thread_id as uuid), cast(:user_id as uuid), null, 'New Chat', cast(:updated_at as timestamptz)),
                    (cast(:descriptive_thread_id as uuid), cast(:user_id as uuid), null, 'New Chat', cast(:updated_at as timestamptz)),
                    (cast(:custom_thread_id as uuid), cast(:user_id as uuid), cast(:task_id as uuid), 'Keep my title', cast(:updated_at as timestamptz)),
                    (cast(:empty_thread_id as uuid), cast(:user_id as uuid), null, 'New Chat', cast(:updated_at as timestamptz))
                """
            ),
            {
                "task_thread_id": task_thread_id,
                "url_thread_id": url_thread_id,
                "descriptive_thread_id": descriptive_thread_id,
                "custom_thread_id": custom_thread_id,
                "empty_thread_id": empty_thread_id,
                "user_id": AUTH_USER_ID,
                "task_id": task_id,
                "updated_at": original_updated_at,
            },
        )
        connection.execute(
            text(
                """
                insert into public.chat_messages (
                    id, thread_id, role, content, created_at
                ) values
                    (:url_message_id, cast(:url_thread_id as uuid), 'user', cast(:url_content as jsonb), now()),
                    (:descriptive_message_id, cast(:descriptive_thread_id as uuid), 'user', cast(:descriptive_content as jsonb), now())
                """
            ),
            {
                "url_message_id": f"message-{uuid4()}",
                "url_thread_id": url_thread_id,
                "url_content": json.dumps(
                    [{"type": "text", "text": "https://youtu.be/hyqLNX3VExQ"}]
                ),
                "descriptive_message_id": f"message-{uuid4()}",
                "descriptive_thread_id": descriptive_thread_id,
                "descriptive_content": json.dumps(
                    [
                        {
                            "type": "text",
                            "text": "请总结这期访谈 https://youtu.be/hyqLNX3VExQ",
                        }
                    ]
                ),
            },
        )

        raw_connection = connection.connection.driver_connection
        with raw_connection.cursor() as cursor:
            cursor.execute(CHAT_TITLE_BACKFILL_MIGRATION.read_text())

        rows_after_first_run = connection.execute(
            text(
                """
                select id::text as id, title, updated_at
                from public.chat_threads
                where id = any(cast(:thread_ids as uuid[]))
                """
            ),
            {"thread_ids": thread_ids},
        ).mappings()
        first_run = {row["id"]: dict(row) for row in rows_after_first_run}

        assert first_run[task_thread_id]["title"] == "A real video title"
        assert first_run[url_thread_id]["title"] == "YouTube · hyqLNX3VExQ"
        assert first_run[descriptive_thread_id]["title"] == "请总结这期访谈"
        assert first_run[custom_thread_id]["title"] == "Keep my title"
        assert first_run[empty_thread_id]["title"] == "New Chat"
        assert {row["updated_at"].isoformat() for row in first_run.values()} == {
            original_updated_at
        }

        with raw_connection.cursor() as cursor:
            cursor.execute(CHAT_TITLE_BACKFILL_MIGRATION.read_text())

        rows_after_second_run = connection.execute(
            text(
                """
                select id::text as id, title, updated_at
                from public.chat_threads
                where id = any(cast(:thread_ids as uuid[]))
                """
            ),
            {"thread_ids": thread_ids},
        ).mappings()
        second_run = {row["id"]: dict(row) for row in rows_after_second_run}

        assert second_run == first_run


def test_submission_rolls_back_when_queue_send_fails(pgmq_db: DBClient):
    queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=f"missing_queue_{uuid4().hex[:12]}",
    )
    video_url = f"https://example.com/rollback/{uuid4()}"
    guest_id = f"guest-{uuid4()}"

    with pytest.raises(Exception):
        queue.submit_process_video(
            video_url=video_url,
            user_id=AUTH_USER_ID,
            guest_id=guest_id,
        )

    tasks = pgmq_db._execute_query(
        "select id from public.tasks where video_url = :video_url",
        {"video_url": video_url},
    )
    usage = pgmq_db._execute_query(
        "select usage_count from public.guest_usage where guest_id = :guest_id",
        {"guest_id": guest_id},
    )
    assert tasks == []
    assert usage == []


def test_guest_quota_is_enforced_inside_submission_transaction(pgmq_db: DBClient):
    queue_name = f"video_processing_quota_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, queue_name)
    queue = PostgresTaskQueue(
        pgmq_db,
        queue_name=queue_name,
        guest_quota_limit=1,
    )
    guest_id = f"guest-{uuid4()}"

    queue.submit_process_video(
        video_url=f"https://example.com/first/{uuid4()}",
        user_id=AUTH_USER_ID,
        guest_id=guest_id,
    )

    with pytest.raises(GuestQuotaExceededError):
        queue.submit_process_video(
            video_url=f"https://example.com/second/{uuid4()}",
            user_id=AUTH_USER_ID,
            guest_id=guest_id,
        )

    usage = pgmq_db._execute_query(
        "select usage_count from public.guest_usage where guest_id = :guest_id",
        {"guest_id": guest_id},
    )
    assert usage == [{"usage_count": 1}]


def test_authenticated_basic_quota_resets_atomically_each_calendar_month(
    pgmq_db: DBClient,
):
    queue_name = f"video_processing_account_quota_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, queue_name)
    queue = PostgresTaskQueue(pgmq_db, queue_name=queue_name)

    pgmq_db._execute_query(
        """
        insert into public.profiles (
          id, tier, usage_count, usage_limit, extra_credits, usage_reset_at
        ) values (
          cast(:user_id as uuid), 'free', 3, 3, 0, now() + interval '1 day'
        )
        on conflict (id) do update
          set tier = 'free',
              usage_count = 3,
              usage_limit = 3,
              extra_credits = 0,
              usage_reset_at = now() + interval '1 day'
        """,
        {"user_id": AUTH_USER_ID},
    )

    with pytest.raises(QuotaExceededError):
        queue.submit_process_video(
            video_url=f"https://example.com/account-over-limit/{uuid4()}",
            user_id=AUTH_USER_ID,
            guest_id=None,
        )

    pgmq_db._execute_query(
        """
        update public.profiles
           set usage_reset_at = now() - interval '1 second'
         where id = cast(:user_id as uuid)
        """,
        {"user_id": AUTH_USER_ID},
    )

    submission = queue.submit_process_video(
        video_url=f"https://example.com/account-reset/{uuid4()}",
        user_id=AUTH_USER_ID,
        guest_id=None,
    )
    profile = pgmq_db._execute_query(
        """
        select usage_count, usage_limit, usage_reset_at > now() as resets_in_future
          from public.profiles
         where id = cast(:user_id as uuid)
        """,
        {"user_id": AUTH_USER_ID},
    )

    assert submission.resolution == "created"
    assert profile == [{"usage_count": 1, "usage_limit": 3, "resets_in_future": True}]


def test_guest_quota_is_safe_under_concurrent_submissions(pgmq_db: DBClient):
    queue_name = f"video_processing_race_{uuid4().hex[:12]}"
    _create_queue(pgmq_db, queue_name)
    guest_id = f"guest-{uuid4()}"
    barrier = Barrier(2)

    def submit(video_suffix: str) -> str:
        queue = PostgresTaskQueue(
            pgmq_db,
            queue_name=queue_name,
            guest_quota_limit=1,
        )
        barrier.wait(timeout=5)
        try:
            queue.submit_process_video(
                video_url=f"https://example.com/concurrent/{video_suffix}",
                user_id=AUTH_USER_ID,
                guest_id=guest_id,
            )
        except GuestQuotaExceededError:
            return "rejected"
        return "created"

    with ThreadPoolExecutor(max_workers=2) as executor:
        outcomes = list(executor.map(submit, ("a", "b")))

    assert sorted(outcomes) == ["created", "rejected"]
    usage = pgmq_db._execute_query(
        "select usage_count from public.guest_usage where guest_id = :guest_id",
        {"guest_id": guest_id},
    )
    assert usage == [{"usage_count": 1}]


def _catalog_for_locale_backfill(db: DBClient, *, legacy: bool = False) -> str:
    task_id = str(uuid4())
    db._execute_query(
        """INSERT INTO public.tasks
          (id, user_id, video_url, video_title, thumbnail_url, workload_kind,
           is_demo, status, progress, publish_on_complete)
        VALUES (CAST(:id AS uuid), CAST(:user_id AS uuid), :url, 'Bilingual test',
                'https://example.com/test.jpg', 'catalog_supply', true, 'completed', 100, false)""",
        {"id": task_id, "user_id": AUTH_USER_ID, "url": f"https://example.com/{task_id}"},
    )
    if legacy:
        db._execute_query(
            "UPDATE public.tasks SET output_intent = '{}'::jsonb WHERE id = CAST(:id AS uuid)",
            {"id": task_id},
        )
    db.upsert_completed_task_output(task_id, AUTH_USER_ID, "script", "Shared transcript")
    english = _valid_public_summary()
    english["language"] = "en"
    english["tl_dr"] = "An English takeaway with enough context to pass the public quality gate."
    db.upsert_completed_task_output(task_id, AUTH_USER_ID, "summary", json.dumps(english), locale="en")
    return task_id


def _enqueue_locale(db: DBClient, task_id: str, locale: str):
    return db._execute_query(
        "SELECT * FROM vibedigest_private.enqueue_catalog_summary_locale(CAST(:id AS uuid), :locale)",
        {"id": task_id, "locale": locale},
    )[0]


def test_scoped_catalog_read_leaves_unrelated_delivery_and_lease_unchanged(pgmq_db):
    # Put the unrelated retry first so a read-then-filter implementation fails.
    unrelated_task = _catalog_for_locale_backfill(pgmq_db)
    target_task = _catalog_for_locale_backfill(pgmq_db)
    unrelated = _enqueue_locale(pgmq_db, unrelated_task, "zh")
    target = _enqueue_locale(pgmq_db, target_task, "zh")
    assert unrelated["resolution"] == target["resolution"] == "queued"
    assert unrelated["message_id"] < target["message_id"]

    def deliveries():
        return {
            row["msg_id"]: row
            for row in pgmq_db._execute_query(
                "SELECT msg_id, vt, read_ct, message FROM pgmq.q_podcast_supply"
            )
        }

    before = deliveries()
    queue = ScopedCatalogSummaryQueue(pgmq_db, task_ids=[target_task])
    jobs = queue.read(visibility_timeout_seconds=300)

    assert len(jobs) == 1
    delivery = jobs[0]
    assert delivery.message_id == target["message_id"]
    assert delivery.message["kind"] == "retry_output"
    assert delivery.message["output_id"] == str(target["output_id"])
    assert queue.validate_delivery(delivery)
    after_claim = deliveries()
    assert after_claim[delivery.message_id]["read_ct"] == before[delivery.message_id]["read_ct"] + 1
    assert after_claim[delivery.message_id]["vt"] > before[delivery.message_id]["vt"]
    assert after_claim[delivery.message_id]["message"] == before[delivery.message_id]["message"]
    assert {
        msg_id: row for msg_id, row in after_claim.items() if msg_id != delivery.message_id
    } == {
        msg_id: row for msg_id, row in before.items() if msg_id != delivery.message_id
    }

    # A second claim cannot bypass the lease or fall back to the unrelated job.
    assert queue.read(visibility_timeout_seconds=300) == []
    assert deliveries() == after_claim

    # The original delivery becomes retryable through the normal PGMQ VT API.
    assert delivery.lease_deadline is not None
    queue.renew_delivery(delivery, 600)
    assert deliveries()[delivery.message_id]["vt"] > after_claim[delivery.message_id]["vt"]
    queue.set_visibility(delivery.message_id, 0)
    with pytest.raises(RuntimeError, match="lease was lost"):
        queue.renew_delivery(delivery, 600)
    retried = queue.read(visibility_timeout_seconds=300)
    assert len(retried) == 1
    assert retried[0].message_id == delivery.message_id
    assert retried[0].read_count == delivery.read_count + 1
    assert retried[0].message == delivery.message
    before_stale = deliveries()
    with pytest.raises(RuntimeError, match="lease was lost"):
        queue.renew_delivery(delivery, 600)
    with pytest.raises(RuntimeError, match="lease was lost"):
        queue.archive_delivery(delivery, "completed")
    assert deliveries() == before_stale
    assert deliveries()[unrelated["message_id"]] == before[unrelated["message_id"]]



def test_scoped_catalog_read_uses_custom_queue(pgmq_db):
    queue_name = f"podcast_scope_{uuid4().hex[:10]}"
    _create_queue(pgmq_db, queue_name)
    task_id = _catalog_for_locale_backfill(pgmq_db)
    summary = next(
        output for output in pgmq_db.get_task_outputs(task_id)
        if output["kind"] == "summary"
    )
    pgmq_db.update_output_status(summary["id"], status="error", progress=100)
    message_id = PostgresTaskQueue(
        pgmq_db, catalog_queue_name=queue_name,
    ).submit_retry_output(
        output_id=summary["id"], user_id=AUTH_USER_ID, guest_id=None,
    )
    default_before = pgmq_db._execute_query(
        "SELECT msg_id, vt, read_ct, message FROM pgmq.q_podcast_supply ORDER BY msg_id"
    )

    queue = ScopedCatalogSummaryQueue(pgmq_db, task_ids=[task_id], queue_name=queue_name)
    jobs = queue.read(visibility_timeout_seconds=300)

    assert len(jobs) == 1
    assert jobs[0].message_id == message_id
    assert jobs[0].message["output_id"] == str(summary["id"])
    assert queue.validate_delivery(jobs[0])
    assert queue.read(visibility_timeout_seconds=300) == []
    assert pgmq_db._execute_query(
        "SELECT msg_id, vt, read_ct, message FROM pgmq.q_podcast_supply ORDER BY msg_id"
    ) == default_before


def test_scoped_catalog_read_skips_locked_candidate_and_claims_next(pgmq_db):
    first_task = _catalog_for_locale_backfill(pgmq_db)
    next_task = _catalog_for_locale_backfill(pgmq_db)
    first = _enqueue_locale(pgmq_db, first_task, "zh")
    following = _enqueue_locale(pgmq_db, next_task, "zh")
    queue = ScopedCatalogSummaryQueue(pgmq_db, task_ids=[first_task, next_task])
    first_before = pgmq_db._execute_query(
        "SELECT msg_id, vt, read_ct, message FROM pgmq.q_podcast_supply WHERE msg_id = :id",
        {"id": first["message_id"]},
    )

    # Hold the oldest candidate on a separate connection while this reader runs.
    with pgmq_db.engine.begin() as competing_reader:
        competing_reader.execute(
            text("SELECT msg_id FROM pgmq.q_podcast_supply WHERE msg_id = :id FOR UPDATE"),
            {"id": first["message_id"]},
        )
        jobs = queue.read(visibility_timeout_seconds=300)
        assert len(jobs) == 1
        assert jobs[0].message_id == following["message_id"]
        assert queue.validate_delivery(jobs[0])
        assert pgmq_db._execute_query(
            "SELECT msg_id, vt, read_ct, message FROM pgmq.q_podcast_supply WHERE msg_id = :id",
            {"id": first["message_id"]},
        ) == first_before

    # Releasing the competing lock makes the first message claimable as usual.
    jobs = queue.read(visibility_timeout_seconds=300)
    assert len(jobs) == 1
    assert jobs[0].message_id == first["message_id"]
    assert queue.validate_delivery(jobs[0])

def test_bilingual_backfill_is_idempotent_and_uses_catalog_queue(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db)
    english_before = next(o for o in pgmq_db.get_task_outputs(task_id) if o["kind"] == "summary")
    assert _enqueue_locale(pgmq_db, task_id, "en")["resolution"] == "already_completed"
    first = _enqueue_locale(pgmq_db, task_id, "zh")
    second = _enqueue_locale(pgmq_db, task_id, "zh-CN")
    assert first["resolution"] == "queued"
    assert second["resolution"] == "already_queued"
    assert first["message_id"] == second["message_id"]
    handoff = pgmq_db._execute_query(
        "SELECT queue_name, kind FROM vibedigest_private.task_queue_handoffs WHERE entity_id = CAST(:id AS uuid)",
        {"id": first["output_id"]},
    )
    assert handoff == [{"queue_name": "podcast_supply", "kind": "retry_output"}]
    message = pgmq_db._execute_query(
        "SELECT message FROM pgmq.q_podcast_supply WHERE msg_id = :id", {"id": first["message_id"]}
    )[0]["message"]
    assert set(message) == {"version", "kind", "job_id", "output_id"}
    english_after = pgmq_db.get_output(english_before["id"])
    assert english_after["content"] == english_before["content"]
    assert english_after["status"] == "completed"


def test_concurrent_bilingual_backfill_creates_one_handoff(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db)
    barrier = Barrier(2)

    def enqueue():
        barrier.wait(timeout=5)
        return _enqueue_locale(pgmq_db, task_id, "zh")

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: enqueue(), range(2)))
    assert sorted(r["resolution"] for r in results) == ["already_queued", "queued"]
    assert len({r["message_id"] for r in results}) == 1


def test_bilingual_backfill_rolls_back_placeholder_when_queue_send_fails(pgmq_db):
    from sqlalchemy.exc import DBAPIError

    task_id = _catalog_for_locale_backfill(pgmq_db)
    with pytest.raises(DBAPIError):
        with pgmq_db.engine.begin() as connection:
            connection.execute(text("ALTER TABLE pgmq.q_podcast_supply RENAME TO q_bilingual_unavailable"))
            connection.execute(text(
                "SELECT * FROM vibedigest_private.enqueue_catalog_summary_locale(CAST(:id AS uuid), 'zh')"
            ), {"id": task_id})
    assert not any(o["locale"] == "zh" for o in pgmq_db.get_task_outputs(task_id))
    assert _enqueue_locale(pgmq_db, task_id, "zh")["resolution"] == "queued"


def test_bilingual_backfill_skips_active_tasks_and_rejects_other_workloads(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db)
    pgmq_db.update_task_status(task_id, status="processing")
    assert _enqueue_locale(pgmq_db, task_id, "zh")["resolution"] == "task_active"
    assert not any(o["locale"] == "zh" for o in pgmq_db.get_task_outputs(task_id))
    pgmq_db._execute_query(
        "UPDATE public.tasks SET workload_kind = 'user_submission' WHERE id = CAST(:id AS uuid)", {"id": task_id}
    )
    with pytest.raises(Exception, match="Catalog task not found"):
        _enqueue_locale(pgmq_db, task_id, "zh")


@pytest.mark.parametrize("payload", [
    "not json", "[]", '{"version":99999999999999999999999999999}',
    json.dumps({**_valid_public_summary(), "keypoints": {"title": "invalid"}}),
    json.dumps({**_valid_public_summary(), "language": "en"}),
])
def test_catalog_summary_gate_rejects_malformed_or_wrong_language(pgmq_db, payload):
    assert pgmq_db._execute_query(
        "SELECT vibedigest_private.is_valid_catalog_summary(:content, 'zh') AS valid",
        {"content": payload},
    ) == [{"valid": False}]


def test_backfill_repairs_wrong_language_and_keeps_hidden_tasks_hidden(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db)
    wrong = {**_valid_public_summary(), "language": "en"}
    pgmq_db.upsert_completed_task_output(task_id, AUTH_USER_ID, "summary", json.dumps(wrong), locale="zh")
    assert _enqueue_locale(pgmq_db, task_id, "zh")["resolution"] == "queued"
    pgmq_db._execute_query(
        "UPDATE public.tasks SET publication_status = 'hidden' WHERE id = CAST(:id AS uuid)", {"id": task_id}
    )
    assert pgmq_db.get_task(task_id)["publication_status"] == "hidden"


def test_localized_projection_preserves_legacy_publication_and_tracks_both_languages(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db, legacy=True)
    pgmq_db._execute_query(
        "UPDATE public.tasks SET publish_on_complete = true WHERE id = CAST(:id AS uuid)", {"id": task_id}
    )
    assert pgmq_db.get_task(task_id)["publication_status"] == "published"
    result = _enqueue_locale(pgmq_db, task_id, "zh")
    pgmq_db.update_output_status(result["output_id"], status="completed", progress=100,
                                 content=json.dumps(_valid_public_summary()), locale="zh")
    task = pgmq_db.get_task(task_id)
    assert task["publication_status"] == "published"
    projection = pgmq_db._execute_query(
        "SELECT public_quality_flags, library_search_text FROM public.tasks WHERE id = CAST(:id AS uuid)",
        {"id": task_id},
    )[0]
    assert projection["public_quality_flags"]["available_languages"] == ["en", "zh"]
    assert set(projection["public_quality_flags"]["takeaways"]) == {"en", "zh"}
    assert projection["public_quality_flags"]["takeaways"]["zh"] in projection["library_search_text"]


def test_localized_projection_keeps_existing_japanese_support(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db, legacy=True)
    japanese = {**_valid_public_summary(), "language": "ja"}
    pgmq_db.upsert_completed_task_output(task_id, AUTH_USER_ID, "summary", json.dumps(japanese), locale="ja")
    flags = pgmq_db._execute_query(
        "SELECT public_quality_flags FROM public.tasks WHERE id = CAST(:id AS uuid)", {"id": task_id}
    )[0]["public_quality_flags"]
    assert flags["available_languages"] == ["en", "ja"]


def test_backfill_preview_is_read_only_and_advances_past_queued_locale(pgmq_db):
    from scripts.podcasts.backfill_summary_locales import enqueue_missing_summaries

    task_id = _catalog_for_locale_backfill(pgmq_db)
    pgmq_db._execute_query(
        "UPDATE public.tasks SET published_at = '2100-01-01' WHERE id = CAST(:id AS uuid)", {"id": task_id}
    )
    preview = enqueue_missing_summaries(pgmq_db, limit=1)
    assert preview["task_ids"] == [task_id]
    assert not any(o["locale"] == "zh" for o in pgmq_db.get_task_outputs(task_id))
    applied = enqueue_missing_summaries(pgmq_db, limit=1, apply=True)
    assert applied["outputs_queued"] == 1
    assert applied["resolutions"] == {"already_completed": 1, "queued": 1}
    assert task_id not in enqueue_missing_summaries(pgmq_db, limit=1)["task_ids"]


def test_bilingual_functions_are_not_callable_by_browser_roles(pgmq_db):
    for role in ("anon", "authenticated"):
        for function in (
            "vibedigest_private.enqueue_catalog_summary_locale(uuid,text)",
            "vibedigest_private.is_valid_catalog_summary(text,text)",
        ):
            assert pgmq_db._execute_query(
                "SELECT has_function_privilege(:role, :function, 'EXECUTE') AS allowed",
                {"role": role, "function": function},
            ) == [{"allowed": False}]


def test_missing_locale_backfill_preserves_manually_published_legacy_task(pgmq_db):
    task_id = _catalog_for_locale_backfill(pgmq_db, legacy=True)
    pgmq_db._execute_query(
        "UPDATE public.tasks SET publication_status = 'published' WHERE id = CAST(:id AS uuid)",
        {"id": task_id},
    )
    assert pgmq_db.get_task(task_id)["publish_on_complete"] is False
    assert _enqueue_locale(pgmq_db, task_id, "zh")["resolution"] == "queued"
    assert pgmq_db.get_task(task_id)["publication_status"] == "published"
