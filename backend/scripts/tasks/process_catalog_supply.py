#!/usr/bin/env python3
"""Process a bounded catalog-supply batch with the local Codex subscription."""

from __future__ import annotations

import argparse
import asyncio
import fcntl
import json
import os
import signal
import sys
from pathlib import Path

backend_dir = Path(__file__).resolve().parents[2]
if str(backend_dir) not in sys.path:
    sys.path.insert(0, str(backend_dir))

from utils.env_loader import load_env  # noqa: E402

load_env()

# This is a purpose-specific entry point. Force the capability profile before
# importing config/worker so it cannot silently fall back to an API provider.
os.environ["WORKER_PROFILE"] = "trusted_codex"
os.environ["LLM_RUNTIME"] = "codex_local"
os.environ.setdefault("TASK_QUEUE_MAX_POLL_SECONDS", "1")
# Long podcast synthesis routinely exceeds the interactive local-chat budget.
# Keep the larger bound scoped to this trusted batch entry point.
os.environ.setdefault("CODEX_LOCAL_TIMEOUT_SECONDS", "600")

from services.catalog_backfill_scope import (  # noqa: E402
    ScopedCatalogSummaryQueue,
    read_task_ids,
)
from services.catalog_supply_receipt import CatalogSupplyReceipt  # noqa: E402
from worker import build_worker, drain_worker  # noqa: E402


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Process a bounded batch from the podcast_supply queue."
    )
    parser.add_argument(
        "--max-jobs",
        type=int,
        default=int(os.getenv("PODCAST_MAX_JOBS_PER_RUN", "4")),
        help="Maximum jobs to process before exiting (default: 4).",
    )
    parser.add_argument(
        "--task-ids-file",
        type=Path,
        help="Only consume summary retries for these task UUIDs.",
    )
    return parser.parse_args()


async def run(max_jobs: int, task_ids: list[str] | None = None) -> int:
    if max_jobs <= 0:
        raise ValueError("max_jobs must be greater than zero")
    directory = backend_dir.parent / ".reports" / "podcast-supply-runs"
    receipt = CatalogSupplyReceipt(directory, max_jobs)
    exit_code, error = 1, None
    queue_name = os.getenv("PODCAST_TASK_QUEUE_NAME", "").strip() or "podcast_supply"
    try:
        # A process-lifetime flock releases even on crash. It does not claim
        # queue work, and keeps future scheduler/manual launches exclusive.
        with (directory / ".consumer.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                error = "Another local catalog batch holds the lock"
                raise
            worker = await build_worker()
            queue_name = worker.queue.queue_name
            from config import settings

            receipt.data["preflight"] = "passed"
            receipt.data["models"] = {
                "smart": settings.MODEL_SMART,
                "fast": settings.MODEL_FAST,
            }
            receipt.save()
            if task_ids is not None:
                worker.queue = ScopedCatalogSummaryQueue(
                    worker.queue.db,
                    task_ids=task_ids,
                    queue_name=worker.queue.queue_name,
                )
            worker.on_delivery = receipt.record_delivery
            worker.on_processed = lambda _: receipt.verify(
                worker.queue.db.engine, settings.MODEL_SMART, queue_name
            )
            processed = await drain_worker(worker, max_jobs=max_jobs)
            receipt.data["processed"] = processed
            if not processed:
                receipt.verify(worker.queue.db.engine, settings.MODEL_SMART, queue_name)
            if processed != len(receipt.deliveries) or not receipt.data.get(
                "terminal_verified"
            ):
                error = "Batch terminal output/handoff/archive verification failed"
                raise RuntimeError(error)
            exit_code = 0
    except asyncio.CancelledError:
        exit_code, error = 130, "Batch interrupted; terminal state unverified"
    except Exception as exc:
        # Database exceptions can contain connection strings or statement parameters.
        error = error or type(exc).__name__
    finally:
        receipt.finish(exit_code, error)
        print(
            json.dumps(
                {
                    "execution_profile": "trusted_codex",
                    "queue": queue_name,
                    "processed": receipt.data.get("processed"),
                    "claimed": len(receipt.deliveries),
                    "exit_code": exit_code,
                    "receipt": str(receipt.path),
                    "error": error,
                },
                sort_keys=True,
            )
        )
    return exit_code


async def run_until_exit(max_jobs: int, task_ids: list[str] | None) -> int:
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        return await run(max_jobs, task_ids)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def main() -> int:
    args = parse_args()
    try:
        task_ids = read_task_ids(args.task_ids_file) if args.task_ids_file else None
        return asyncio.run(run_until_exit(args.max_jobs, task_ids))
    except Exception as exc:
        print(
            json.dumps({"error": type(exc).__name__}, sort_keys=True), file=sys.stderr
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
