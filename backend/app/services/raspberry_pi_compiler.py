"""GitHub Actions compiler for Raspberry Pi projects.

The private powerx-esp32-builder repository is the isolated toolchain for Pi
projects. This service deliberately keeps the GitHub token server-side: the
browser submits the normal compile request to PowerX and never receives repo
credentials or artifact URLs.
"""

from __future__ import annotations

import asyncio
import base64
import gzip
import io
import json
import logging
import os
import time
import zipfile
from collections.abc import Callable
from typing import Any

import httpx

logger = logging.getLogger(__name__)


class RaspberryPiCompiler:
    """Dispatch and collect one Raspberry Pi GitHub Actions compile/test run."""

    def __init__(self) -> None:
        self.token = os.environ.get("POWERX_GITHUB_ACTIONS_TOKEN", os.environ.get("GITHUB_TOKEN", "")).strip()
        self.repository = os.environ.get(
            "POWERX_GITHUB_ACTIONS_REPOSITORY", "Arinze-eng/powerx-esp32-builder"
        ).strip()
        self.workflow = os.environ.get(
            "POWERX_GITHUB_ACTIONS_WORKFLOW", "raspberry-pi-browser-compile.yml"
        ).strip()
        self.ref = os.environ.get("POWERX_GITHUB_ACTIONS_REF", "main").strip() or "main"
        self.poll_seconds = max(1.0, float(os.environ.get("POWERX_GITHUB_ACTIONS_POLL_SECONDS", "3")))
        self.timeout_seconds = max(30.0, float(os.environ.get("POWERX_GITHUB_ACTIONS_TIMEOUT_SECONDS", "1200")))
        self.api_base = "https://api.github.com"

    @property
    def configured(self) -> bool:
        return bool(self.token and self.repository and self.workflow)

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {self.token}",
            "X-GitHub-Api-Version": "2022-11-28",
        }

    async def compile(
        self,
        files: list[dict[str, str]],
        board_fqbn: str,
        board_kind: str | None,
        language: str | None,
        job_id: str,
        progress_callback: Callable[[str], None] | None = None,
    ) -> dict[str, Any]:
        if not self.configured:
            return self._failure(
                "Raspberry Pi GitHub Actions compiler is not configured. Set "
                "POWERX_GITHUB_ACTIONS_TOKEN on the PowerX backend."
            )

        payload = {
            "files": files,
            "board_fqbn": board_fqbn,
            "board_kind": board_kind or "",
            "language": (language or "arduino").lower(),
        }
        request_b64 = base64.b64encode(
            gzip.compress(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        ).decode("ascii")
        url = f"{self.api_base}/repos/{self.repository}/actions/workflows/{self.workflow}/dispatches"
        started = time.time()
        timeout = httpx.Timeout(30.0, read=60.0)

        try:
            async with httpx.AsyncClient(headers=self._headers(), timeout=timeout, follow_redirects=True) as client:
                dispatch = await client.post(
                    url,
                    json={"ref": self.ref, "inputs": {"request_b64": request_b64, "job_id": job_id}},
                )
                if dispatch.status_code not in (201, 204):
                    return self._failure(self._github_error("dispatch", dispatch))

                run = await self._find_run(client, job_id)
                while run is None and time.time() - started < self.timeout_seconds:
                    await asyncio.sleep(self.poll_seconds)
                    run = await self._find_run(client, job_id)
                if run is None:
                    return self._failure("GitHub Actions did not create the Raspberry Pi workflow run in time.")

                run_id = int(run["id"])
                while time.time() - started < self.timeout_seconds:
                    status = await client.get(f"{self.api_base}/repos/{self.repository}/actions/runs/{run_id}")
                    if status.status_code >= 400:
                        return self._failure(self._github_error("read workflow status", status))
                    run = status.json()
                    if progress_callback:
                        progress_callback(f"GitHub Actions: Raspberry Pi workflow {run.get('status', 'unknown')}...\n")
                    if run.get("status") == "completed":
                        return await self._read_result(client, run_id, bool(run.get("conclusion") == "success"))
                    await asyncio.sleep(self.poll_seconds)
                return self._failure("Raspberry Pi GitHub Actions compile timed out.")
        except (httpx.HTTPError, ValueError, KeyError, OSError, RuntimeError) as exc:
            logger.exception("Raspberry Pi GitHub Actions compile failed")
            return self._failure(f"Could not reach the Raspberry Pi GitHub Actions compiler: {exc}")

    async def _find_run(self, client: httpx.AsyncClient, job_id: str) -> dict[str, Any] | None:
        response = await client.get(
            f"{self.api_base}/repos/{self.repository}/actions/runs",
            params={"event": "workflow_dispatch", "branch": self.ref, "per_page": 20},
        )
        if response.status_code >= 400:
            raise RuntimeError(self._github_error("find workflow run", response))
        for run in response.json().get("workflow_runs", []):
            created = run.get("created_at", "")
            title = str(run.get("display_title") or "")
            path = str(run.get("path") or "")
            expected_path = f".github/workflows/{self.workflow}"
            if job_id in title and created and path == expected_path:
                return run
        return None

    async def _read_result(self, client: httpx.AsyncClient, run_id: int, run_success: bool) -> dict[str, Any]:
        response = await client.get(
            f"{self.api_base}/repos/{self.repository}/actions/runs/{run_id}/artifacts",
            params={"per_page": 20},
        )
        if response.status_code >= 400:
            return self._failure(self._github_error("list workflow artifacts", response))
        artifacts = response.json().get("artifacts", [])
        artifact = next((a for a in artifacts if str(a.get("name", "")).startswith("raspberry-pi-compile-")), None)
        if not artifact:
            return self._failure("Raspberry Pi workflow completed without a result artifact.")
        download = await client.get(artifact["archive_download_url"], headers={"Accept": "application/vnd.github+json"})
        if download.status_code >= 400:
            return self._failure(self._github_error("download workflow artifact", download))
        with zipfile.ZipFile(io.BytesIO(download.content)) as archive:
            try:
                result = json.loads(archive.read("result.json"))
            except (KeyError, json.JSONDecodeError) as exc:
                return self._failure(f"Raspberry Pi result artifact is invalid: {exc}")
        if not isinstance(result, dict):
            return self._failure("Raspberry Pi result artifact is not a JSON object.")
        if not run_success and result.get("success"):
            result["success"] = False
            result["error"] = result.get("error") or "Raspberry Pi GitHub Actions workflow failed."
        return result

    @staticmethod
    def _github_error(action: str, response: httpx.Response) -> str:
        try:
            detail = response.json().get("message", response.text)
        except ValueError:
            detail = response.text
        return f"GitHub Actions {action} failed ({response.status_code}): {detail}"

    @staticmethod
    def _failure(error: str) -> dict[str, Any]:
        return {"success": False, "stdout": "", "stderr": "", "error": error}


raspberry_pi_compiler = RaspberryPiCompiler()
