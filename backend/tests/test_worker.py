import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from services.execution_policy import WorkerProfile, resolve_worker_profile
from services.task_queue import QueuedJob
from services.job_handlers import NonRetryableJobError
from worker import (
    LeaseLostError,
    TaskWorker,
    WorkerConfig,
    build_worker,
    drain_worker,
    verify_codex_subscription,
)


@pytest.fixture
def trusted_codex_settings(monkeypatch):
    from services import codex_preflight
    import worker

    settings = SimpleNamespace(
        LLM_RUNTIME="codex_local",
        LLM_PROVIDER="codex_local",
        CODEX_LOCAL_BINARY=None,
        CODEX_LOCAL_TIMEOUT_SECONDS=30,
        MODEL_SMART="test-smart",
        MODEL_FAST="test-fast",
    )
    monkeypatch.setattr(codex_preflight, "settings", settings)
    monkeypatch.setattr(worker, "settings", settings)
    monkeypatch.setenv("WORKER_PROFILE", "trusted_codex")
    monkeypatch.delenv("RAILWAY_PROJECT_ID", raising=False)
    return settings


def worker_config(
    max_attempts: int = 3,
    execution_timeout_seconds: int = 60,
) -> WorkerConfig:
    return WorkerConfig(
        visibility_timeout_seconds=300,
        heartbeat_interval_seconds=60,
        execution_timeout_seconds=execution_timeout_seconds,
        max_attempts=max_attempts,
        max_poll_seconds=1,
    )


def video_job(*, message_id: int = 11, read_count: int = 1) -> QueuedJob:
    return QueuedJob(
        message_id=message_id,
        read_count=read_count,
        message={
            "version": 1,
            "kind": "process_video",
            "job_id": "00000000-0000-0000-0000-000000000099",
            "task_id": "task-1",
        },
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["captions_unavailable", "captions_unavailable: rate_limited", "captions_unavailable: provider_unavailable", "unsupported_source"])
async def test_caption_failure_redelivery_archives_without_running_pipeline(code):
    queue = MagicMock()
    instance = TaskWorker(queue, worker_config())
    error = f"{code}: No usable captions"
    db = MagicMock()
    db.get_task.return_value = {
        "id": "task-1", "status": "error", "error_message": error,
        "workload_kind": "user_submission",
    }
    with patch("worker.get_db_client", return_value=db), patch("worker.run_pipeline", new=AsyncMock()) as pipeline:
        await instance._process(video_job())
    pipeline.assert_not_awaited()
    db.mark_task_failed_if_not_completed.assert_called_once_with("task-1", error)
    queue.archive.assert_called_once_with(
        job_id="00000000-0000-0000-0000-000000000099", message_id=11, status="failed",
    )
    queue.set_visibility.assert_not_called()


@pytest.mark.asyncio
async def test_worker_processes_and_archives_video_job():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config())
    db = MagicMock()
    db.get_task.return_value = {
        "id": "task-1",
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "user_submission",
    }

    with (
        patch("worker.get_db_client", return_value=db),
        patch("worker.run_pipeline", new=AsyncMock()) as run_pipeline,
    ):
        await worker._process(video_job())

    run_pipeline.assert_awaited_once_with(
        task_id="task-1",
        video_url="https://example.com/video",
        user_id="user-1",
        guest_id=None,
    )
    queue.archive.assert_called_once_with(
        job_id="00000000-0000-0000-0000-000000000099",
        message_id=11,
        status="completed",
    )
    queue.set_visibility.assert_not_called()


@pytest.mark.asyncio
async def test_worker_archives_untraceable_poison_message():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config())
    job = QueuedJob(
        message_id=99,
        read_count=1,
        message={"version": 1, "kind": "process_video", "task_id": "task-1"},
    )

    await worker._process(job)

    queue.archive_invalid.assert_called_once_with(99)
    queue.archive.assert_not_called()
    queue.set_visibility.assert_not_called()


@pytest.mark.asyncio
async def test_worker_archives_message_with_non_uuid_job_id_before_dispatch():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config())
    job = QueuedJob(
        message_id=100,
        read_count=1,
        message={
            "version": 1,
            "kind": "process_video",
            "job_id": "not-a-uuid",
            "task_id": "task-1",
        },
    )

    await worker._process(job)

    queue.validate_delivery.assert_not_called()
    queue.archive_invalid.assert_called_once_with(100)


@pytest.mark.asyncio
async def test_worker_archives_message_when_handoff_does_not_match():
    queue = MagicMock()
    queue.validate_delivery.return_value = False
    worker = TaskWorker(queue, worker_config())

    await worker._process(video_job(message_id=101))

    queue.archive_invalid.assert_called_once_with(101)
    queue.archive.assert_not_called()


@pytest.mark.asyncio
async def test_worker_retries_failed_job_without_archiving():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config())
    db = MagicMock()
    db.get_task.return_value = {
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "user_submission",
    }

    with (
        patch("worker.get_db_client", return_value=db),
        patch(
            "worker.run_pipeline",
            new=AsyncMock(side_effect=RuntimeError("provider unavailable")),
        ),
    ):
        await worker._process(video_job(message_id=12))

    queue.set_visibility.assert_called_once_with(12, 30)
    queue.archive.assert_not_called()


@pytest.mark.asyncio
async def test_worker_archives_non_retryable_output_failure_immediately():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config())
    db = MagicMock()
    db.get_output.return_value = {
        "id": "output-1",
        "task_id": "task-1",
        "status": "pending",
        "user_id": "user-1",
    }
    db.get_task.return_value = {
        "id": "task-1",
        "workload_kind": "user_submission",
    }
    job = QueuedJob(
        message_id=17,
        read_count=1,
        message={
            "version": 1,
            "kind": "retry_output",
            "job_id": "00000000-0000-0000-0000-000000000098",
            "output_id": "output-1",
        },
    )

    with (
        patch("worker.get_db_client", return_value=db),
        patch(
            "worker.handle_retry_output",
            new=AsyncMock(side_effect=NonRetryableJobError("missing source")),
        ),
    ):
        await worker._process(job)

    db.mark_output_failed_if_not_completed.assert_called_once()
    queue.archive.assert_called_once_with(
        job_id="00000000-0000-0000-0000-000000000098",
        message_id=17,
        status="failed",
    )
    queue.set_visibility.assert_not_called()


@pytest.mark.asyncio
async def test_worker_marks_terminal_failure_and_archives():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config(max_attempts=2))
    db = MagicMock()
    db.get_task.return_value = {
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "user_submission",
    }

    with (
        patch("worker.get_db_client", return_value=db),
        patch(
            "worker.run_pipeline",
            new=AsyncMock(side_effect=RuntimeError("permanent failure")),
        ),
    ):
        await worker._process(video_job(message_id=13, read_count=2))

    db.mark_task_failed_if_not_completed.assert_called_once()
    queue.archive.assert_called_once_with(
        job_id="00000000-0000-0000-0000-000000000099",
        message_id=13,
        status="failed",
    )
    queue.set_visibility.assert_not_called()


@pytest.mark.asyncio
async def test_worker_does_not_archive_when_heartbeat_loses_lease():
    queue = MagicMock()
    worker = TaskWorker(
        queue,
        WorkerConfig(
            visibility_timeout_seconds=2,
            heartbeat_interval_seconds=1,
            execution_timeout_seconds=10,
            max_attempts=3,
            max_poll_seconds=1,
        ),
    )
    queue.set_visibility.side_effect = RuntimeError("lease missing")
    db = MagicMock()
    db.get_task.return_value = {
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "user_submission",
    }

    async def hang(**_):
        await asyncio.sleep(5)

    with (
        patch("worker.get_db_client", return_value=db),
        patch("worker.run_pipeline", new=AsyncMock(side_effect=hang)),
        pytest.raises(LeaseLostError),
    ):
        await worker._process(video_job(message_id=14))

    queue.archive.assert_not_called()


@pytest.mark.asyncio
async def test_worker_times_out_and_retries():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config(execution_timeout_seconds=1))
    db = MagicMock()
    db.get_task.return_value = {
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "user_submission",
    }

    async def hang(**_):
        await asyncio.sleep(5)

    with (
        patch("worker.get_db_client", return_value=db),
        patch("worker.run_pipeline", new=AsyncMock(side_effect=hang)),
    ):
        await worker._process(video_job(message_id=15))

    queue.set_visibility.assert_called_once_with(15, 30)
    queue.archive.assert_not_called()


def test_worker_config_rejects_slow_heartbeat(monkeypatch):
    monkeypatch.setenv("TASK_QUEUE_VISIBILITY_TIMEOUT_SECONDS", "60")
    monkeypatch.setenv("TASK_QUEUE_HEARTBEAT_INTERVAL_SECONDS", "60")

    with pytest.raises(ValueError, match="must be shorter"):
        WorkerConfig.from_env()


@pytest.mark.asyncio
async def test_worker_never_downgrades_completed_task_after_archive_retries():
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config(max_attempts=2))
    db = MagicMock()
    db.get_task.return_value = {
        "id": "task-1",
        "status": "completed",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "guest_id": None,
        "workload_kind": "user_submission",
    }

    with (
        patch("worker.get_db_client", return_value=db),
        patch("worker.run_pipeline", new=AsyncMock()) as run_pipeline,
    ):
        await worker._process(video_job(message_id=18, read_count=4))

    run_pipeline.assert_not_awaited()
    db.mark_task_failed_if_not_completed.assert_not_called()
    queue.archive.assert_called_once_with(
        job_id="00000000-0000-0000-0000-000000000099",
        message_id=18,
        status="completed",
    )


@pytest.mark.asyncio
async def test_hosted_worker_fails_closed_on_catalog_task():
    queue = MagicMock()
    worker = TaskWorker(
        queue,
        worker_config(),
        resolve_worker_profile(WorkerProfile.HOSTED_API),
    )
    db = MagicMock()
    db.get_task.return_value = {
        "id": "task-1",
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "catalog_supply",
    }

    with (
        patch("worker.get_db_client", return_value=db),
        patch("worker.run_pipeline", new=AsyncMock()) as run_pipeline,
    ):
        await worker._process(video_job(message_id=19))

    run_pipeline.assert_not_awaited()
    db.mark_task_failed_if_not_completed.assert_called_once()
    queue.archive.assert_called_once_with(
        job_id="00000000-0000-0000-0000-000000000099",
        message_id=19,
        status="failed",
    )


@pytest.mark.asyncio
async def test_trusted_codex_worker_processes_catalog_task():
    queue = MagicMock()
    worker = TaskWorker(
        queue,
        worker_config(),
        resolve_worker_profile(WorkerProfile.TRUSTED_CODEX),
    )
    db = MagicMock()
    db.get_task.return_value = {
        "id": "task-1",
        "status": "pending",
        "video_url": "https://example.com/video",
        "user_id": "user-1",
        "workload_kind": "catalog_supply",
    }

    with (
        patch("worker.get_db_client", return_value=db),
        patch("worker.run_pipeline", new=AsyncMock()) as run_pipeline,
    ):
        await worker._process(video_job(message_id=20))

    run_pipeline.assert_awaited_once()
    queue.archive_delivery.assert_called_once_with(video_job(message_id=20), "completed")


@pytest.mark.asyncio
async def test_codex_subscription_preflight_requires_chatgpt_account(trusted_codex_settings):
    codex = AsyncMock()
    codex.account.return_value = SimpleNamespace(
        account=SimpleNamespace(root=SimpleNamespace(type="apiKey"))
    )
    context = AsyncMock()
    context.__aenter__.return_value = codex

    with pytest.raises(RuntimeError, match="ChatGPT subscription"):
        await verify_codex_subscription(codex_factory=MagicMock(return_value=context))
    codex.models.assert_not_awaited()


@pytest.mark.asyncio
async def test_codex_subscription_preflight_returns_plan_without_email(trusted_codex_settings):
    account = SimpleNamespace(type="chatgpt", plan_type="plus", email="secret@example.com")
    codex = AsyncMock()
    codex.account.return_value = SimpleNamespace(
        account=SimpleNamespace(root=account)
    )
    codex.models.return_value = SimpleNamespace(data=[
        SimpleNamespace(model="test-smart"),
        SimpleNamespace(model="test-fast"),
    ])
    context = AsyncMock()
    context.__aenter__.return_value = codex

    plan = await verify_codex_subscription(
        codex_factory=MagicMock(return_value=context)
    )

    assert plan == "plus"
    codex.models.assert_awaited_once_with(include_hidden=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["smart", "fast"])
async def test_build_worker_rejects_missing_model_before_database_or_queue(
    trusted_codex_settings, missing,
):
    codex = AsyncMock()
    codex.account.return_value = SimpleNamespace(
        account=SimpleNamespace(root=SimpleNamespace(type="chatgpt", plan_type="plus"))
    )
    codex.models.return_value = SimpleNamespace(data=[
        SimpleNamespace(model="test-fast" if missing == "smart" else "test-smart"),
    ])
    context = AsyncMock()
    context.__aenter__.return_value = codex

    with (
        patch("openai_codex.AsyncCodex", return_value=context),
        patch("worker.get_db_client") as get_db,
        patch("worker.PostgresTaskQueue") as queue,
    ):
        with pytest.raises(RuntimeError, match=f"{missing}=test-{missing}"):
            await build_worker()

    codex.account.assert_awaited_once_with(refresh_token=False)
    codex.models.assert_awaited_once_with(include_hidden=True)
    get_db.assert_not_called()
    queue.assert_not_called()


@pytest.mark.asyncio
async def test_bounded_worker_drain_stops_when_queue_is_empty():
    worker = MagicMock()
    worker.run_once = AsyncMock(side_effect=[True, True, False])

    processed = await drain_worker(worker, max_jobs=5)

    assert processed == 2
    assert worker.run_once.await_count == 3


@pytest.mark.asyncio
async def test_bounded_worker_drain_respects_maximum():
    worker = MagicMock()
    worker.run_once = AsyncMock(return_value=True)

    processed = await drain_worker(worker, max_jobs=2)

    assert processed == 2
    assert worker.run_once.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["transient", "persistent", "missing", "sql"])
async def test_catalog_heartbeat_recovery_is_bounded_and_does_not_steal_lease(failure):
    from pg8000.exceptions import InterfaceError
    from sqlalchemy.exc import ProgrammingError

    queue = MagicMock()
    worker = TaskWorker(queue, worker_config(), resolve_worker_profile(WorkerProfile.TRUSTED_CODEX))
    stop = asyncio.Event()
    error = {"transient": InterfaceError("network error"),
             "persistent": InterfaceError("network error"),
             "missing": RuntimeError("lease missing"),
             "sql": ProgrammingError("query", {}, Exception("bad SQL"))}[failure]

    def renew(*_):
        if failure != "transient" or queue.renew_delivery.call_count == 1:
            raise error
        stop.set()

    queue.renew_delivery.side_effect = renew
    async def timeout_wait(awaitable, **_):
        awaitable.close()
        raise TimeoutError
    with patch("worker.asyncio.wait_for", new=timeout_wait), \
         patch("worker.asyncio.sleep", new=AsyncMock()):
        if failure == "transient":
            await worker._heartbeat(video_job(), stop)
            assert queue.renew_delivery.call_count == 2
        else:
            with pytest.raises(type(error)):
                await worker._heartbeat(video_job(), stop)
            assert queue.renew_delivery.call_count == (3 if failure == "persistent" else 1)
    queue.set_visibility.assert_not_called()
    queue.read.assert_not_called()
    queue.archive.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("recover", [True, False])
async def test_catalog_renewal_uses_remaining_lease_budget(recover):
    from dataclasses import replace
    from pg8000.exceptions import InterfaceError

    queue = MagicMock()
    worker = TaskWorker(queue, worker_config(), resolve_worker_profile(WorkerProfile.TRUSTED_CODEX))
    stop = asyncio.Event()
    clock = [0.0]
    job = replace(video_job(), lease_deadline=300.0)

    def renew(*_):
        clock[0] += 15
        if recover and queue.renew_delivery.call_count == 5:
            stop.set()
            return
        raise InterfaceError("connection unavailable")

    async def timeout_wait(awaitable, **_):
        awaitable.close()
        raise TimeoutError

    async def sleep(delay):
        clock[0] += delay

    queue.renew_delivery.side_effect = renew
    with patch("worker.time.monotonic", side_effect=lambda: clock[0]), \
         patch("worker.asyncio.wait_for", new=timeout_wait), \
         patch("worker.asyncio.sleep", new=sleep):
        if recover:
            await worker._heartbeat(job, stop)
            assert queue.renew_delivery.call_count == 5
        else:
            with pytest.raises(InterfaceError):
                await worker._heartbeat(job, stop)
            assert clock[0] < 120
    queue.read.assert_not_called()
    queue.archive.assert_not_called()


@pytest.mark.asyncio
async def test_catalog_expired_local_budget_never_renews():
    from dataclasses import replace
    queue = MagicMock()
    worker = TaskWorker(queue, worker_config(), resolve_worker_profile(WorkerProfile.TRUSTED_CODEX))

    async def timeout_wait(awaitable, **_):
        awaitable.close()
        raise TimeoutError

    with patch("worker.time.monotonic", return_value=280), \
         patch("worker.asyncio.wait_for", new=timeout_wait), \
         pytest.raises(LeaseLostError, match="budget exhausted"):
        await worker._heartbeat(replace(video_job(), lease_deadline=300), asyncio.Event())
    queue.renew_delivery.assert_not_called()


@pytest.mark.asyncio
async def test_worker_records_readback_only_after_successful_processing():
    worker = TaskWorker(MagicMock(), worker_config())
    worker.queue.read.return_value = [video_job()]
    worker.on_processed = MagicMock()
    with patch.object(worker, "_process", new=AsyncMock()):
        assert await worker.run_once()
    worker.on_processed.assert_called_once_with(video_job())
    worker.on_processed.reset_mock()
    with patch.object(worker, "_process", new=AsyncMock(side_effect=OSError("archive unavailable"))), \
         pytest.raises(OSError):
        await worker.run_once()
    worker.on_processed.assert_not_called()


@pytest.mark.asyncio
async def test_socket_timeout_is_not_misreported_as_whole_job_timeout():
    worker = TaskWorker(MagicMock(), worker_config())
    error = TimeoutError("database TLS handshake timed out")
    with patch.object(worker, "_dispatch", new=AsyncMock(side_effect=error)), \
         pytest.raises(TimeoutError, match="TLS handshake") as raised:
        await worker._dispatch_with_timeout(video_job().message)
    assert raised.value is error


@pytest.mark.asyncio
async def test_subscription_preflight_timeout_does_not_open_database(trusted_codex_settings):
    trusted_codex_settings.CODEX_LOCAL_TIMEOUT_SECONDS = 0.001

    async def hang():
        await asyncio.sleep(1)

    with patch("worker.verify_codex_subscription", new=hang), patch("worker.get_db_client") as db:
        with pytest.raises(TimeoutError):
            await build_worker()
    db.assert_not_called()


@pytest.mark.asyncio
async def test_outer_cancellation_stops_and_joins_dispatch():
    worker = TaskWorker(MagicMock(), worker_config())
    started = asyncio.Event()
    dispatch_task = None

    async def dispatch(_):
        nonlocal dispatch_task
        dispatch_task = asyncio.current_task()
        started.set()
        await asyncio.Event().wait()

    with patch.object(worker, "_dispatch", new=dispatch):
        run = asyncio.create_task(worker._run_with_heartbeat(video_job()))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            run.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(run, timeout=2)
            assert dispatch_task is not None and dispatch_task.cancelled()
        finally:
            # A regression must not leave the dispatch running after the test.
            if dispatch_task is not None and not dispatch_task.done():
                dispatch_task.cancel()
                await asyncio.gather(dispatch_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_late_heartbeat_failure_prevents_archive_and_retry():
    queue = MagicMock()
    queue.validate_delivery.return_value = True
    worker = TaskWorker(queue, worker_config(), resolve_worker_profile(WorkerProfile.TRUSTED_CODEX))

    async def late_failure(_, stop_event):
        await stop_event.wait()
        raise OSError("renewal failed while dispatch finished")

    with (
        patch.object(worker, "_dispatch", new=AsyncMock()) as dispatch,
        patch.object(worker, "_heartbeat", new=late_failure),
        pytest.raises(LeaseLostError),
    ):
        await asyncio.wait_for(worker._process(video_job()), timeout=2)

    dispatch.assert_awaited_once()
    queue.archive.assert_not_called()
    queue.set_visibility.assert_not_called()
    queue.renew_delivery.assert_not_called()
    queue.archive_delivery.assert_not_called()


@pytest.mark.asyncio
async def test_cancelled_run_waits_for_receipt_readback_before_propagating():
    import threading

    worker = TaskWorker(MagicMock(), worker_config(), resolve_worker_profile(WorkerProfile.TRUSTED_CODEX))
    worker.queue.read.return_value = [video_job()]
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    finished = threading.Event()

    def readback(_):
        loop.call_soon_threadsafe(started.set)
        if release.wait(timeout=5):
            finished.set()

    worker.on_processed = readback
    with patch.object(worker, "_process", new=AsyncMock()):
        run = asyncio.create_task(worker.run_once())
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            run.cancel()
            # Let the worker receive cancellation while the writer is blocked.
            await asyncio.sleep(0)
            assert not run.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(run, timeout=2)
        assert finished.is_set()
