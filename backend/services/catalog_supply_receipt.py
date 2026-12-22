"""Small persistent receipts for the single trusted catalog batch."""

import json
import re
import time
from datetime import datetime
from pathlib import Path
from uuid import UUID, uuid4

from services.task_queue import QueuedJob
from sqlalchemy import text


def _safe_uuid(value: object) -> str | None:
    # A malformed message must still reach the worker's poison-message path.
    try:
        return str(UUID(str(value)))
    except ValueError:
        return None


class CatalogSupplyReceipt:
    def __init__(self, directory: Path, max_jobs: int):
        self.started = datetime.now().astimezone()
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / (
            self.started.isoformat(timespec="microseconds").replace(":", "-")
            + f"-{uuid4().hex[:8]}.md"
        )
        self.deliveries: list[dict] = []
        self.data = {
            "started": self.started.isoformat(),
            "max_jobs": max_jobs,
            "status": "running",
            "exit_code": None,
            "verification": "unverified",
            "deliveries": self.deliveries,
        }
        self.save()

    def save(self):
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(
            "# Podcast supply batch receipt\n\n```json\n"
            + json.dumps(self.data, ensure_ascii=False, indent=2, default=str)
            + "\n```\n"
        )
        temporary.replace(self.path)

    def record_delivery(self, job: QueuedJob):
        self.data["terminal_verified"] = False
        if self.data.get("verification") == "read_back":
            self.data["verification"] = "partial_read_back"
        self.deliveries.append(
            {
                "message_id": job.message_id,
                "job_id": _safe_uuid(job.message.get("job_id")),
                "task_id": _safe_uuid(job.message.get("task_id")),
                "output_id": _safe_uuid(job.message.get("output_id")),
                "read_count": job.read_count,
                "redeliveries": max(job.read_count - 1, 0),
            }
        )
        self.save()

    def verify(self, engine, requested_model: str, queue_name: str = "podcast_supply"):
        """Read one snapshot; never consume messages or return transcript content."""
        started = time.monotonic()
        if not re.fullmatch(r"[a-zA-Z0-9_]+", queue_name):
            raise ValueError("Invalid queue name")
        claims = {item["message_id"]: item["job_id"] for item in self.deliveries}
        messages = list(claims)
        with engine.connect() as conn, conn.begin():
            conn.execute(
                text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            )
            conn.execute(text("SET LOCAL statement_timeout = '15s'"))
            params = {"messages": messages, "queue_name": queue_name}
            rows = (
                conn.execute(
                    text(f"""
                SELECT h.message_id, h.job_id::text AS job_id, h.status AS handoff_status,
                       COALESCE(t.id, ot.id)::text AS task_id,
                       COALESCE(t.status, ot.status) AS task_status,
                       COALESCE(t.publication_status, ot.publication_status) AS publication_status,
                       COALESCE(t.publication_block_reason, ot.publication_block_reason) AS publication_block_reason,
                       EXISTS (SELECT 1 FROM pgmq."a_{queue_name}" a WHERE a.msg_id = h.message_id) AS archived,
                       EXISTS (SELECT 1 FROM pgmq."q_{queue_name}" q WHERE q.msg_id = h.message_id) AS queued
                  FROM vibedigest_private.task_queue_handoffs h
                  LEFT JOIN public.tasks t ON h.kind = 'process_video' AND t.id = h.entity_id
                  LEFT JOIN public.task_outputs ro ON h.kind = 'retry_output' AND ro.id = h.entity_id
                  LEFT JOIN public.tasks ot ON ot.id = ro.task_id
                 WHERE h.queue_name = :queue_name
                   AND COALESCE(t.workload_kind, ot.workload_kind) = 'catalog_supply'
                   AND h.message_id = ANY(CAST(:messages AS bigint[]))
            """),
                    params,
                )
                .mappings()
                .all()
            )
            outputs = (
                conn.execute(
                    text("""
                SELECT o.task_id::text AS task_id, o.locale, o.status,
                       length(coalesce(o.content::text, '')) AS content_length,
                       vibedigest_private.is_valid_catalog_summary(o.content, o.locale) AS valid,
                       o.provenance
                  FROM public.task_outputs o
                 WHERE o.kind = 'summary' AND o.locale IN ('en','zh') AND o.task_id = ANY(CAST(:tasks AS uuid[]))
            """),
                    {"tasks": [row["task_id"] for row in rows]},
                )
                .mappings()
                .all()
            )
            counts = (
                conn.execute(
                    text(f"""
                SELECT clock_timestamp() AS verified_at,
                    (SELECT count(*) FROM public.tasks WHERE workload_kind = 'catalog_supply' AND status = 'pending') AS pending,
                    (SELECT count(*) FROM public.tasks WHERE workload_kind = 'catalog_supply' AND status = 'processing') AS processing,
                    (SELECT count(*) FROM public.tasks WHERE workload_kind = 'catalog_supply' AND status = 'error') AS error,
                    (SELECT count(*) FROM pgmq."q_{queue_name}" WHERE vt <= clock_timestamp()) AS visible,
                    (SELECT count(*) FROM pgmq."q_{queue_name}" WHERE vt > clock_timestamp()) AS leased
            """)
                )
                .mappings()
                .one()
            )
        summaries = []
        for row in outputs:
            item = dict(row)
            provenance = item.pop("provenance") or {}
            if isinstance(provenance, str):
                provenance = json.loads(provenance)
            # `model` in current_execution_provenance is requested config only.
            actual = provenance.get("actual_model")
            item["recorded_model"] = provenance.get("model")
            item["actual_model"] = actual
            item["actual_model_check"] = (
                "unverified"
                if not actual
                else ("matches" if actual == requested_model else "mismatch")
            )
            item["runtime"] = {
                key: provenance.get(key)
                for key in (
                    "execution_profile",
                    "llm_runtime",
                    "llm_provider",
                    "auth_mode",
                )
            }
            summaries.append(item)
        self.data.update(
            verification="read_back",
            tasks=[dict(row) for row in rows],
            summaries=summaries,
            counts=dict(counts),
        )
        completed = {
            (item["task_id"], item["locale"])
            for item in summaries
            if item["status"] == "completed"
            and item["valid"]
            and item["actual_model_check"] != "mismatch"
        }
        verified = {
            row["message_id"]
            for row in rows
            if claims.get(row["message_id"]) == row["job_id"]
            and row["task_status"] == "completed"
            and row["handoff_status"] == "completed"
            and row["archived"]
            and not row["queued"]
            and all((row["task_id"], locale) in completed for locale in ("en", "zh"))
        }
        self.data["terminal_verified"] = verified == set(messages)
        self.data["verified_completed"] = len(verified)
        self.data["organization_seconds"] = round(time.monotonic() - started, 3)
        self.data["organization_total_seconds"] = round(
            self.data.get("organization_total_seconds", 0)
            + self.data["organization_seconds"],
            3,
        )
        self.data["verified_at"] = counts["verified_at"]
        self.save()

    def finish(self, exit_code: int, error: str | None = None):
        if exit_code:
            self.data["terminal_verified"] = False
            if self.data.get("verification") == "read_back":
                self.data["verification"] = "partial_read_back"
        self.data.update(
            finished=datetime.now().astimezone().isoformat(),
            exit_code=exit_code,
            status="finished" if exit_code == 0 else "failed",
            error=error,
        )
        self.save()
