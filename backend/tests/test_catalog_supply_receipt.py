import importlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from services.catalog_supply_receipt import CatalogSupplyReceipt
from services.task_queue import QueuedJob


def delivery():
    return QueuedJob(
        325,
        2,
        {
            "job_id": "00000000-0000-0000-0000-000000000325",
            "task_id": "00000000-0000-0000-0000-000000000001",
        },
    )


def read_receipt(path):
    return json.loads(path.read_text().split("```json\n")[1].split("\n```")[0])


def test_receipt_persists_claim_before_failure(tmp_path):
    receipt = CatalogSupplyReceipt(tmp_path, 4)
    receipt.record_delivery(delivery())
    data = read_receipt(receipt.path)
    assert data["exit_code"] is None
    assert data["deliveries"][0]["message_id"] == 325
    assert data["deliveries"][0]["redeliveries"] == 1
    receipt.finish(1, "Heartbeat failed")
    data = read_receipt(receipt.path)
    assert data["verification"] == "unverified"
    assert data["exit_code"] == 1
    assert data["finished"]
    assert "counts" not in data


def test_next_delivery_preserves_prior_readback_without_claiming_batch_success(
    tmp_path,
):
    receipt = CatalogSupplyReceipt(tmp_path, 4)
    receipt.record_delivery(delivery())
    receipt.data.update(
        verification="read_back",
        terminal_verified=True,
        verified_completed=1,
        tasks=[{"message_id": 325, "archived": True}],
    )
    receipt.record_delivery(
        QueuedJob(
            326,
            1,
            {"job_id": "00000000-0000-0000-0000-000000000326", "task_id": "next"},
        )
    )
    receipt.finish(1, "database unavailable")
    data = read_receipt(receipt.path)
    assert data["verification"] == "partial_read_back"
    assert data["verified_completed"] == 1
    assert data["tasks"][0]["archived"] is True
    assert data["terminal_verified"] is False
    assert "counts" not in data


@pytest.mark.parametrize(
    "terminal,actual", [(True, None), (True, "smart"), (True, "other"), (False, None)]
)
def test_readback_requires_terminal_outputs_and_distinguishes_requested_model(
    tmp_path, terminal, actual
):
    receipt = CatalogSupplyReceipt(tmp_path, 4)
    receipt.record_delivery(delivery())
    task_id = delivery().message["task_id"]
    engine, conn = MagicMock(), MagicMock()
    engine.connect.return_value.__enter__.return_value = conn
    rows = [
        {
            "message_id": 325,
            "job_id": delivery().job_id,
            "task_id": task_id,
            "task_status": "completed" if terminal else "processing",
            "handoff_status": "completed" if terminal else "queued",
            "publication_status": "pending_review",
            "publication_block_reason": "thumbnail_missing",
            "archived": terminal,
            "queued": not terminal,
        }
    ]
    provenance = {"model": "smart", "actual_model": actual}
    outputs = [
        {
            "task_id": task_id,
            "locale": locale,
            "status": "completed",
            "valid": True,
            "content_length": 50,
            "provenance": provenance,
        }
        for locale in ("en", "zh")
    ]
    counts = {
        "pending": 10,
        "processing": 1,
        "error": 2,
        "visible": 10,
        "leased": 1,
        "verified_at": "now",
    }
    results = [MagicMock() for _ in range(5)]
    results[2].mappings.return_value.all.return_value = rows
    results[3].mappings.return_value.all.return_value = outputs
    results[4].mappings.return_value.one.return_value = counts
    conn.execute.side_effect = results
    receipt.verify(engine, "smart")
    assert receipt.data["terminal_verified"] is (terminal and actual != "other")
    assert receipt.data["summaries"][0]["actual_model_check"] == (
        "unverified"
        if actual is None
        else "matches"
        if actual == "smart"
        else "mismatch"
    )
    assert receipt.data["verified_completed"] == int(terminal and actual != "other")
    assert "READ ONLY" in str(conn.execute.call_args_list[0].args[0])


@pytest.fixture
def runner(monkeypatch, tmp_path):
    for key in (
        "WORKER_PROFILE",
        "LLM_RUNTIME",
        "TASK_QUEUE_MAX_POLL_SECONDS",
        "CODEX_LOCAL_TIMEOUT_SECONDS",
    ):
        monkeypatch.setenv(key, "test")
    module = importlib.import_module("scripts.tasks.process_catalog_supply")
    monkeypatch.setattr(module, "backend_dir", tmp_path / "backend")
    return module


@pytest.mark.asyncio
async def test_runner_finalizes_failed_batch_without_post_failure_query(
    runner, tmp_path
):
    from worker import LeaseLostError

    worker = SimpleNamespace(
        queue=MagicMock(queue_name="podcast_supply"), on_delivery=None
    )

    async def fail(worker, **_):
        worker.on_delivery(delivery())
        raise LeaseLostError("Heartbeat failed for message 325")

    with (
        patch.object(runner, "build_worker", new=AsyncMock(return_value=worker)),
        patch.object(runner, "drain_worker", new=AsyncMock(side_effect=fail)) as drain,
        patch.object(CatalogSupplyReceipt, "verify") as verify,
    ):
        assert await runner.run(4) == 1
    drain.assert_awaited_once()
    verify.assert_not_called()
    data = read_receipt(next((tmp_path / ".reports/podcast-supply-runs").glob("*.md")))
    assert len(data["deliveries"]) == 1
    assert data["exit_code"] == 1


@pytest.mark.asyncio
async def test_runner_empty_queue_finishes_once(runner):
    def verified(receipt, *_):
        receipt.data["terminal_verified"] = True

    with (
        patch.object(
            runner,
            "build_worker",
            new=AsyncMock(
                return_value=SimpleNamespace(
                    queue=MagicMock(queue_name="podcast_supply")
                )
            ),
        ),
        patch.object(runner, "drain_worker", new=AsyncMock(return_value=0)) as drain,
        patch.object(
            CatalogSupplyReceipt, "verify", autospec=True, side_effect=verified
        ),
    ):
        assert await runner.run(4) == 0
    drain.assert_awaited_once()


@pytest.mark.asyncio
async def test_runner_retains_first_archive_evidence_when_second_delivery_loses_lease(
    runner, tmp_path
):
    from worker import LeaseLostError

    worker = SimpleNamespace(
        queue=MagicMock(queue_name="podcast_supply"), on_delivery=None
    )

    def verify(receipt, *_):
        receipt.data.update(
            verification="read_back",
            terminal_verified=True,
            verified_completed=1,
            tasks=[{"message_id": 325, "archived": True}],
        )
        receipt.save()

    async def fail(worker, **_):
        worker.on_delivery(delivery())
        worker.on_processed(delivery())
        worker.on_delivery(
            QueuedJob(326, 1, {"job_id": "00000000-0000-0000-0000-000000000326"})
        )
        raise LeaseLostError("Heartbeat failed for message 326")

    with (
        patch.object(runner, "build_worker", new=AsyncMock(return_value=worker)),
        patch.object(runner, "drain_worker", new=AsyncMock(side_effect=fail)),
        patch.object(
            CatalogSupplyReceipt, "verify", autospec=True, side_effect=verify
        ) as readback,
    ):
        assert await runner.run(4) == 1
    assert readback.call_count == 1
    data = read_receipt(next((tmp_path / ".reports/podcast-supply-runs").glob("*.md")))
    assert data["verified_completed"] == 1
    assert len(data["deliveries"]) == 2
    assert data["verification"] == "partial_read_back"
    assert data["terminal_verified"] is False


@pytest.mark.asyncio
async def test_runner_lock_blocks_second_consumer(runner, tmp_path):
    import fcntl

    directory = tmp_path / ".reports/podcast-supply-runs"
    directory.mkdir(parents=True)
    with (directory / ".consumer.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with patch.object(runner, "build_worker", new=AsyncMock()) as build:
            assert await runner.run(4) == 1
        build.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["readback", "incomplete", "cancelled"])
async def test_runner_never_reports_success_without_final_readback(
    runner, tmp_path, failure
):
    import asyncio

    worker = SimpleNamespace(queue=MagicMock(queue_name="podcast_supply"))

    def verify(receipt, *_):
        if failure == "readback":
            raise OSError("database unavailable")
        receipt.data["terminal_verified"] = False

    drain = AsyncMock(return_value=0)
    if failure == "cancelled":
        drain.side_effect = asyncio.CancelledError
    with (
        patch.object(runner, "build_worker", new=AsyncMock(return_value=worker)),
        patch.object(runner, "drain_worker", new=drain),
        patch.object(CatalogSupplyReceipt, "verify", autospec=True, side_effect=verify),
    ):
        assert await runner.run(4) == (130 if failure == "cancelled" else 1)
    data = read_receipt(next((tmp_path / ".reports/podcast-supply-runs").glob("*.md")))
    assert data["status"] == "failed"
    assert data["finished"]
    assert data["verification"] == "unverified"


@pytest.mark.asyncio
async def test_invalid_batch_size_does_not_construct_worker_or_receipt(runner):
    with (
        patch.object(runner, "build_worker") as build,
        patch.object(runner, "CatalogSupplyReceipt") as receipt,
    ):
        with pytest.raises(ValueError):
            await runner.run(0)
    build.assert_not_called()
    receipt.assert_not_called()


def test_bad_message_does_not_block_invalid_archive_or_store_raw_values(tmp_path):
    receipt = CatalogSupplyReceipt(tmp_path, 1)
    receipt.record_delivery(QueuedJob(7, 1, {"task_id": "private payload"}))
    assert receipt.deliveries[0]["job_id"] is None
    assert "private payload" not in receipt.path.read_text()


@pytest.mark.asyncio
async def test_no_database_diagnostics_in_receipt_or_stdout(runner, tmp_path, capsys):
    with patch.object(
        runner, "build_worker", side_effect=RuntimeError("private payload")
    ):
        assert await runner.run(1) == 1
    path = next((tmp_path / ".reports/podcast-supply-runs").glob("*.md"))
    assert "private payload" not in path.read_text() + capsys.readouterr().out
    assert read_receipt(path)["error"] == "RuntimeError"


@pytest.mark.asyncio
async def test_termination_during_preflight_records_interruption(runner, tmp_path):
    import asyncio
    import signal

    loop = asyncio.get_running_loop()
    started = asyncio.Event()

    async def wait_for_stop():
        started.set()
        await asyncio.Event().wait()

    with (
        patch.object(loop, "add_signal_handler") as install,
        patch.object(loop, "remove_signal_handler") as remove,
        patch.object(runner, "build_worker", side_effect=wait_for_stop),
    ):
        task = asyncio.create_task(runner.run_until_exit(1, None))
        await asyncio.wait_for(started.wait(), timeout=2)
        install.assert_called_once_with(signal.SIGTERM, task.cancel)
        install.call_args.args[1]()
        assert await asyncio.wait_for(task, timeout=2) == 130
        remove.assert_called_once_with(signal.SIGTERM)

    data = read_receipt(next((tmp_path / ".reports/podcast-supply-runs").glob("*.md")))
    assert data["exit_code"] == 130
    assert data["terminal_verified"] is False


def test_cli_rejects_invalid_task_scope_before_worker(runner, tmp_path, monkeypatch, capsys):
    scope = tmp_path / "invalid.json"
    scope.write_text('["not a UUID"]')
    monkeypatch.setattr(runner.sys, "argv", ["supply", "--task-ids-file", str(scope)])
    with patch.object(runner, "build_worker") as build:
        assert runner.main() == 1
    build.assert_not_called()
    assert json.loads(capsys.readouterr().err) == {"error": "ValueError"}
