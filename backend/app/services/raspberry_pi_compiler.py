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
import re
import time
import zipfile
from collections.abc import Callable
from typing import Any
from urllib.parse import urlsplit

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

                run = await self._find_run(client, job_id, since=started)
                while run is None and time.time() - started < self.timeout_seconds:
                    await asyncio.sleep(self.poll_seconds)
                    run = await self._find_run(client, job_id, since=started)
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

    async def compile_intermediary(
        self, files: list[dict[str, str]], board_fqbn: str, board_kind: str | None,
        language: str | None, job_id: str,
        progress_callback: Callable[[str], None] | None = None,
    ) -> dict[str, Any]:
        """Private, exactly-correlated lane; never rediscover or retry a dispatch."""
        if not self.configured:
            return self._failure("Raspberry Pi GitHub Actions compiler is not configured.")
        # Reject malformed configuration before interpolating it into an API URL.
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", self.repository) or not re.fullmatch(r"[A-Za-z0-9_.-]+", self.workflow):
            return self._failure("Invalid Raspberry Pi builder configuration.")
        payload = {"files": files, "board_fqbn": board_fqbn,
                   "board_kind": board_kind or "", "language": (language or "arduino").lower()}
        request_b64 = base64.b64encode(gzip.compress(
            json.dumps(payload, separators=(",", ":")).encode("utf-8")
        )).decode("ascii")
        repo_url = f"{self.api_base}/repos/{self.repository}"
        started = time.monotonic()
        try:
            async with httpx.AsyncClient(headers=self._headers(), timeout=httpx.Timeout(30.0, read=60.0), follow_redirects=False, trust_env=False) as client:
                # No source is sent before this live, fail-closed visibility check.
                repo = await client.get(repo_url)
                if repo.status_code != 200 or not isinstance(repo.json(), dict) or repo.json().get("private") is not True or repo.json().get("visibility", "private") != "private":
                    return self._failure("Raspberry Pi builder repository is not confirmed private.")
                dispatch = await client.post(
                    f"{repo_url}/actions/workflows/{self.workflow}/dispatches",
                    json={"ref": self.ref, "inputs": {"request_b64": request_b64, "job_id": job_id},
                          "return_run_details": True},
                )
                # A timeout, 204, malformed response, or error is ambiguous: never retry,
                # never fall back to newest-run matching, and never expose response text.
                if dispatch.status_code != 200:
                    return self._failure("Raspberry Pi dispatch did not return an exact run ID; it was not retried.")
                data = dispatch.json()
                run_id = data.get("workflow_run_id") if isinstance(data, dict) else None
                if type(run_id) is not int or run_id <= 0:
                    return self._failure("Raspberry Pi dispatch did not return an exact run ID; it was not retried.")
                while time.monotonic() - started < self.timeout_seconds:
                    status = await client.get(f"{repo_url}/actions/runs/{run_id}")
                    if status.status_code != 200:
                        return self._failure("Could not read Raspberry Pi workflow status.")
                    run = status.json()
                    if not isinstance(run, dict) or run.get("id") != run_id or run.get("run_attempt") != 1:
                        return self._failure("Raspberry Pi workflow identity or attempt is invalid.")
                    if progress_callback:
                        progress_callback(f"GitHub Actions: Raspberry Pi workflow {run.get('status', 'unknown')}...\n")
                    if run.get("status") == "completed":
                        result = await self._read_intermediary_result(client, run_id, job_id, run.get("conclusion") == "success")
                        # Reject a re-run started while the artifact was being read.
                        final = await client.get(f"{repo_url}/actions/runs/{run_id}")
                        final_run = final.json() if final.status_code == 200 else None
                        if not isinstance(final_run, dict) or final_run.get("id") != run_id or final_run.get("run_attempt") != 1 or final_run.get("status") != "completed":
                            return self._failure("Raspberry Pi workflow was replayed or its identity changed.")
                        return result
                    await asyncio.sleep(self.poll_seconds)
                return self._failure("Raspberry Pi GitHub Actions compile timed out.")
        except (httpx.HTTPError, ValueError, KeyError, OSError, RuntimeError, zipfile.BadZipFile):
            # HTTP exception strings may include signed URLs; never surface or log them.
            return self._failure("Raspberry Pi GitHub Actions compile failed; dispatch was not retried.")

    async def _read_intermediary_result(self, client: httpx.AsyncClient, run_id: int, job_id: str, run_success: bool) -> dict[str, Any]:
        limit = 32 * 1024 * 1024
        base = f"{self.api_base}/repos/{self.repository}/actions"
        response = await client.get(f"{base}/runs/{run_id}/artifacts", params={"per_page": 100})
        if response.status_code != 200:
            return self._failure("Could not list Raspberry Pi workflow artifacts.")
        data = response.json()
        artifacts = data.get("artifacts") if isinstance(data, dict) else None
        if (not isinstance(artifacts, list) or type(data.get("total_count")) is not int
                or data["total_count"] != len(artifacts)):
            return self._failure("Raspberry Pi workflow artifact list is incomplete or invalid.")
        # The run ID is the correlation; existing workflows may use static names.
        matches = [a for a in artifacts if isinstance(a, dict) and str(a.get("name", "")).startswith("raspberry-pi-compile-") and not a.get("expired")]
        if len(matches) != 1 or type(matches[0].get("id")) is not int or matches[0]["id"] <= 0:
            return self._failure("Raspberry Pi workflow result artifact is missing or ambiguous.")
        size = matches[0].get("size_in_bytes")
        if type(size) is not int or size < 0 or size > limit:
            return self._failure("Raspberry Pi result artifact is too large or invalid.")
        # The API redirect is untrusted. Never forward our token to blob storage;
        # allow only GitHub's HTTPS storage domains and do not follow further redirects.
        async with client.stream("GET", f"{base}/artifacts/{matches[0]['id']}/zip", headers={"Accept-Encoding": "identity"}) as redirect:
            redirect_status = redirect.status_code
            location = redirect.headers.get("location", "")
        parsed = urlsplit(location)
        host = (parsed.hostname or "").lower()
        if (redirect_status not in (302, 303, 307, 308) or parsed.scheme != "https"
                or parsed.username or parsed.password or parsed.fragment or parsed.port not in (None, 443)
                or not any(host.endswith("." + suffix) for suffix in ("blob.core.windows.net", "actions.githubusercontent.com"))):
            return self._failure("Raspberry Pi artifact download redirect is invalid.")
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=60.0), follow_redirects=False, trust_env=False) as storage:
            async with storage.stream("GET", location, headers={"Accept-Encoding": "identity"}) as download:
                if download.status_code != 200 or download.headers.get("content-encoding", "identity").lower() != "identity":
                    return self._failure("Could not download Raspberry Pi result artifact.")
                chunks = bytearray()
                async for chunk in download.aiter_raw():
                    if len(chunk) > limit - len(chunks):
                        return self._failure("Raspberry Pi result artifact is too large.")
                    chunks.extend(chunk)
        with zipfile.ZipFile(io.BytesIO(chunks)) as archive:
            entries = [info for info in archive.infolist() if info.filename == "result.json"]
            if len(entries) != 1 or entries[0].file_size > limit:
                return self._failure("Raspberry Pi result artifact is invalid or too large.")
            result = json.loads(archive.read(entries[0]))
        if not isinstance(result, dict):
            return self._failure("Raspberry Pi result artifact is invalid.")
        if not run_success and result.get("success"):
            result["success"] = False
            result["error"] = result.get("error") or "Raspberry Pi GitHub Actions workflow failed."
        return result

    async def _find_run(
        self,
        client: httpx.AsyncClient,
        job_id: str,
        since: float | None = None,
    ) -> dict[str, Any] | None:
        """Find the run this dispatch created.

        The display title can NOT be used to identify a run. GitHub writes a
        `github-actions[bot]` commit to the workflow's branch on every
        workflow_dispatch, and a `run-name:` expression is evaluated against
        that event — so every Pi run reports the same bot commit subject as
        its `display_title`, never the `job_id` the dispatch sent. Matching on
        the title is why the Raspberry Pi lane timed out with "did not create
        the workflow run in time" while the ESP32 lane (no `run-name:`, and a
        freshness match) worked.

        Identify the run by (workflow path, dispatch event, created at/after
        this dispatch) instead, newest first. The ref filter is applied only
        when one is explicitly configured, so a non-`main` workflow branch is
        not silently invisible.
        """
        params = {"event": "workflow_dispatch", "per_page": 30}
        if self.ref:
            params["branch"] = self.ref
        response = await client.get(
            f"{self.api_base}/repos/{self.repository}/actions/runs", params=params
        )
        if response.status_code >= 400:
            raise RuntimeError(self._github_error("find workflow run", response))
        expected_path = f".github/workflows/{self.workflow}"
        cutoff = int(since) if since is not None else None
        candidates: list[tuple[int, dict[str, Any]]] = []
        for run in response.json().get("workflow_runs", []):
            if str(run.get("path") or "") != expected_path:
                continue
            if run.get("event") not in (None, "workflow_dispatch"):
                continue
            created = run.get("created_at")
            if not created:
                continue
            created_epoch = self._created_epoch(created)
            if cutoff is not None and created_epoch < cutoff:
                continue
            candidates.append((created_epoch, run))
        if not candidates:
            return None
        # Newest run wins. The REST list is ordered by creation today, but the
        # ordering is not part of the contract — pick explicitly so a stale run
        # can never be returned ahead of the one this dispatch just created.
        candidates.sort(key=lambda item: item[0], reverse=True)
        return candidates[0][1]

    @staticmethod
    def _created_epoch(created_at: str) -> int:
        """GitHub timestamps are second-precision; compare at that precision.

        `since` carries fractional seconds, so without this a run created in
        the dispatch's own second is wrongly judged "too old".
        """
        try:
            import calendar
            import time as _time

            return calendar.timegm(_time.strptime(str(created_at), "%Y-%m-%dT%H:%M:%SZ"))
        except (TypeError, ValueError, OverflowError):
            return 0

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
