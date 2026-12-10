"""GitHub Actions-backed ESP32 compilation.

This path is opt-in through ``CompileRequest.compile_backend`` and requires a
server-side fine-grained GitHub token with Actions read/write access. The token
never reaches the browser; source files are sent only to the selected private
repository's workflow dispatch input.
"""
from __future__ import annotations

import asyncio
import base64
import calendar
import gzip
import io
import json
import os
import time
import zipfile
from typing import Any

import httpx


class GitHubActionsCompileError(RuntimeError):
    pass


_API = "https://api.github.com"
_WORKFLOW = os.environ.get("POWERX_ESP32_WORKFLOW", "esp32-browser-compile.yml")
_REPO = os.environ.get("POWERX_GITHUB_REPOSITORY", "").strip()
_REF = os.environ.get("POWERX_GITHUB_REF", "main")
_POLL_S = 4.0
_MAX_S = 20 * 60


def enabled() -> bool:
    return bool(os.environ.get("POWERX_GITHUB_ACTIONS_TOKEN", "").strip() and _REPO)


def _headers() -> dict[str, str]:
    token = os.environ.get("POWERX_GITHUB_ACTIONS_TOKEN", "").strip()
    if not token:
        raise GitHubActionsCompileError("GitHub Actions compilation is not configured on this server.")
    return {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }


def _input_payload(request: dict[str, Any]) -> str:
    raw = json.dumps(request, separators=(",", ":")).encode()
    return base64.b64encode(gzip.compress(raw, compresslevel=6)).decode()


async def _request(client: httpx.AsyncClient, method: str, url: str, **kwargs: Any) -> httpx.Response:
    response = await client.request(method, url, headers=_headers(), **kwargs)
    if response.status_code >= 400:
        detail = response.text[:500]
        raise GitHubActionsCompileError(f"GitHub API {response.status_code}: {detail}")
    return response


async def compile(request: dict[str, Any], job_id: str) -> dict[str, Any]:
    """Dispatch and await one workflow run, returning a CompileResponse dict."""
    started = time.time()
    dispatch_input = {
        "request_b64": _input_payload(request),
        "job_id": job_id,
    }
    workflow_url = f"{_API}/repos/{_REPO}/actions/workflows/{_WORKFLOW}/dispatches"
    runs_url = f"{_API}/repos/{_REPO}/actions/workflows/{_WORKFLOW}/runs"
    artifact_name = f"esp32-compile-{job_id}"
    dispatch_started = time.time()

    # GitHub's artifact endpoint responds with a short-lived 302 URL. HTTPX
    # does not follow redirects by default, so without this the response body
    # is not a ZIP and zipfile raises the misleading "File is not a zip file".
    async with httpx.AsyncClient(timeout=45, follow_redirects=True) as client:
        repo = await _request(client, "GET", f"{_API}/repos/{_REPO}")
        if repo.json().get("private") is not True:
            raise GitHubActionsCompileError("ESP32 source can only be sent to a private builder repository.")
        await _request(client, "POST", workflow_url, json={"ref": _REF, "inputs": dispatch_input})
        run = None
        while time.time() - started < _MAX_S:
            response = await _request(client, "GET", runs_url, params={"branch": _REF, "event": "workflow_dispatch", "per_page": 20})
            for candidate in response.json().get("workflow_runs", []):
                created = candidate.get("created_at", "")
                try:
                    created_epoch = calendar.timegm(time.strptime(created, "%Y-%m-%dT%H:%M:%SZ"))
                except (TypeError, ValueError, OverflowError):
                    created_epoch = 0
                # GitHub timestamps have second precision while dispatch_started
                # includes fractions. Compare at the same precision or the run
                # created in the dispatch second is incorrectly ignored.
                if candidate.get("name") and candidate.get("id") and created_epoch >= int(dispatch_started):
                    # The newest dispatch is the run created after this request.
                    run = candidate
                    break
            if run:
                run_response = await _request(client, "GET", f"{_API}/repos/{_REPO}/actions/runs/{run['id']}")
                run = {**run, **run_response.json()}
                if run.get("status") == "completed":
                    break
            await asyncio.sleep(_POLL_S)

        if not run:
            raise GitHubActionsCompileError("GitHub Actions run was not created before the timeout.")
        if run.get("status") != "completed":
            raise GitHubActionsCompileError("GitHub Actions compile timed out.")

        artifacts = await _request(client, "GET", f"{_API}/repos/{_REPO}/actions/runs/{run['id']}/artifacts")
        artifact = next((a for a in artifacts.json().get("artifacts", []) if a.get("name") == artifact_name), None)
        if not artifact:
            conclusion = run.get("conclusion") or "unknown"
            raise GitHubActionsCompileError(f"GitHub Actions compile failed ({conclusion}); no result artifact was uploaded.")
        zip_response = await _request(client, "GET", artifact["archive_download_url"])
        try:
            with zipfile.ZipFile(io.BytesIO(zip_response.content)) as archive:
                try:
                    payload = json.loads(archive.read("result.json"))
                except (KeyError, json.JSONDecodeError) as exc:
                    raise GitHubActionsCompileError("GitHub Actions returned an invalid compile artifact.") from exc
        except zipfile.BadZipFile as exc:
            content_type = getattr(zip_response, "headers", {}).get("content-type", "unknown")
            raise GitHubActionsCompileError(
                f"GitHub Actions returned a non-ZIP compile artifact ({content_type})."
            ) from exc
        if not isinstance(payload, dict):
            raise GitHubActionsCompileError("GitHub Actions returned an invalid compile result.")
        return payload
