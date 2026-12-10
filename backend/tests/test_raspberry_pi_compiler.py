from __future__ import annotations

import asyncio
import base64
import gzip
import io
import json
import zipfile
from unittest.mock import AsyncMock

import pytest

from app.api.routes.compile import (
    CompileRequest,
    CompileResponse,
    _is_linux_pi_request,
    _is_raspberry_pi_request,
    _linux_pi_files,
    _resolve_files,
)
from app.services.raspberry_pi_compiler import RaspberryPiCompiler


LINUX_KINDS = (
    "raspberry-pi-zero",
    "raspberry-pi-1",
    "raspberry-pi-2",
    "raspberry-pi-3",
    "raspberry-pi-4",
    "raspberry-pi-5",
)


def _request(kind: str, fqbn: str, language: str = "python") -> CompileRequest:
    return CompileRequest(
        files=[{"name": "main.py", "content": "print('ok')"}],
        board_fqbn=fqbn,
        board_kind=kind,
        language=language,
    )


def test_all_supported_pi_kinds_are_classified_for_external_compile() -> None:
    for kind in LINUX_KINDS:
        assert _is_raspberry_pi_request(_request(kind, f"raspberry-pi:linux:{kind}"))
    assert _is_raspberry_pi_request(_request("raspberry-pi-pico", "rp2040:rp2040:rpipico", "arduino"))
    assert _is_raspberry_pi_request(_request("pi-pico-w", "rp2040:rp2040:rpipicow", "micropython"))


def test_linux_pi_request_is_recognised_and_routed_around_the_arduino_guard() -> None:
    """A Linux Pi compile must reach the GitHub Actions builder.

    `_resolve_files` raises 422 for every raspberry-pi-{zero,1..5} request — a
    contract worth keeping, because nothing on that path may hand Linux-Pi
    sources to arduino-cli. It raised that 422 on the REQUEST path too, which
    is where the 422 short-circuited /compile/start before the GitHub Actions
    lane could dispatch. The endpoints now branch on `_is_linux_pi_request`
    first and normalise with `_linux_pi_files`.
    """
    for kind in LINUX_KINDS:
        request = _request(kind, f"raspberry-pi:linux:{kind}")
        assert _is_linux_pi_request(request)
        # ...and the Arduino guard still refuses it, by design.
        with pytest.raises(Exception) as excinfo:
            _resolve_files(request)
        assert "Linux" in str(excinfo.value)
        # ...while the Pi path normalises it for the builder.
        assert _linux_pi_files(request) == [{"name": "main.py", "content": "print('ok')"}]


def test_linux_pi_files_still_requires_a_source() -> None:
    with pytest.raises(Exception) as excinfo:
        _linux_pi_files(
            CompileRequest(
                board_fqbn="raspberry-pi:linux:raspberry-pi-5",
                board_kind="raspberry-pi-5",
                language="python",
            )
        )
    assert "Provide either 'files' or 'code'" in str(excinfo.value)


def test_missing_token_returns_server_configuration_failure(monkeypatch) -> None:
    monkeypatch.delenv("POWERX_GITHUB_ACTIONS_TOKEN", raising=False)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    result = asyncio.run(RaspberryPiCompiler().compile(
        [{"name": "main.py", "content": "print('ok')"}],
        "raspberry-pi:linux:raspberry-pi-5",
        "raspberry-pi-5",
        "python",
        "job-missing-token",
    ))
    assert result["success"] is False
    assert "POWERX_GITHUB_ACTIONS_TOKEN" in result["error"]
    assert not RaspberryPiCompiler().configured


class _Response:
    def __init__(self, status_code: int, payload=None, content: bytes = b"") -> None:
        self.status_code = status_code
        self._payload = payload
        self.content = content
        self.text = json.dumps(payload) if payload is not None else ""

    def json(self):
        return self._payload


def _artifact(result: dict) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("result.json", json.dumps(result))
    return out.getvalue()


def test_dispatch_payload_is_gzip_base64_json_and_success_artifact_maps() -> None:
    compiler = RaspberryPiCompiler()
    compiler.token = "test-token"
    compiler._find_run = AsyncMock(return_value={"id": 42})
    result_payload = {
        "success": True,
        "stdout": "Syntax OK",
        "stderr": "",
        "error": None,
        "binary_content": "Zm9v",
        "binary_type": "bin",
        "uf2_content": "YmFy",
    }

    dispatched = []

    class Client:
        def __init__(self, *args, **kwargs):
            self.dispatch_payload = None

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def post(self, url, json):
            dispatched.append(json)
            return _Response(204)

        async def get(self, url, **kwargs):
            if url.endswith("/actions/runs/42"):
                return _Response(200, {"status": "completed", "conclusion": "success"})
            if url.endswith("/artifacts"):
                return _Response(200, {"artifacts": [{
                    "name": "raspberry-pi-compile-job-1",
                    "archive_download_url": "https://artifact.test/1",
                }]})
            return _Response(200, content=_artifact(result_payload))

    import app.services.raspberry_pi_compiler as module
    original = module.httpx.AsyncClient
    module.httpx.AsyncClient = Client
    try:
        result = asyncio.run(compiler.compile(
            [{"name": "main.py", "content": "print('ok')"}],
            "raspberry-pi:linux:raspberry-pi-5",
            "raspberry-pi-5",
            "python",
            "job-1",
        ))
    finally:
        module.httpx.AsyncClient = original

    assert result["success"] is True
    assert result["binary_type"] == "bin"
    encoded = dispatched[0]["inputs"]["request_b64"]
    assert dispatched[0]["inputs"]["job_id"] == "job-1"
    decoded = json.loads(gzip.decompress(base64.b64decode(encoded, validate=True)))
    assert decoded == {
        "files": [{"name": "main.py", "content": "print('ok')"}],
        "board_fqbn": "raspberry-pi:linux:raspberry-pi-5",
        "board_kind": "raspberry-pi-5",
        "language": "python",
    }


def test_program_output_reaches_the_client_for_a_pi_run() -> None:
    """The builder's program stdout must survive into CompileResponse.

    There is no QEMU guest in this image, so the browser shows the Pi serial
    monitor from `program_stdout`; dropping it on the way through the response
    model would leave the terminal empty after a successful run.
    """
    compiler = RaspberryPiCompiler()
    result = asyncio.run(compiler._read_result(
        type("Client", (), {"get": AsyncMock(side_effect=[
            _Response(200, {"artifacts": [{
                "name": "raspberry-pi-compile-job-run",
                "archive_download_url": "artifact",
            }]}),
            _Response(200, content=_artifact({
                "success": True,
                "stdout": "Syntax OK: main.py",
                "stderr": "",
                "error": None,
                "program_stdout": "Hello from the Pi\n",
                "program_exit": 0,
            })),
        ])})(),
        1,
        True,
    ))
    response = CompileResponse(**result)
    assert response.success is True
    assert response.program_stdout == "Hello from the Pi\n"
    assert response.program_exit == 0
    # The build log stays separate from the program's own output.
    assert response.stdout == "Syntax OK: main.py"


def test_arduino_results_have_no_program_output() -> None:
    """Non-Pi boards leave the Pi run fields absent, not empty strings."""
    response = CompileResponse(success=True, stdout="", stderr="")
    assert response.program_stdout is None
    assert response.program_exit is None


def test_failed_artifact_is_returned_as_failed_result() -> None:
    compiler = RaspberryPiCompiler()
    result = asyncio.run(compiler._read_result(
        type("Client", (), {"get": AsyncMock(side_effect=[
            _Response(200, {"artifacts": [{"name": "raspberry-pi-compile-x", "archive_download_url": "artifact"}]}),
            _Response(200, content=_artifact({"success": False, "stdout": "", "stderr": "bad", "error": "syntax error"})),
        ])})(),
        1,
        False,
    ))
    assert result["success"] is False
    assert result["error"] == "syntax error"


def test_run_is_found_by_path_and_freshness_not_by_display_title() -> None:
    """A Pi run is identified by (workflow path, created at/after dispatch).

    GitHub writes a `github-actions[bot]` commit to the branch on every
    workflow_dispatch, and a `run-name:` expression is evaluated against it —
    so EVERY Pi run reports that bot commit subject as `display_title`. The
    old `job_id in display_title` match never succeeded, which is why the
    Raspberry Pi lane timed out with "did not create the workflow run in
    time" while the ESP32 lane (freshness match, no run-name) worked.
    """
    compiler = RaspberryPiCompiler()
    compiler.token = "test-token"
    compiler.repository = "owner/builder"
    compiler.workflow = "raspberry-pi-browser-compile.yml"

    bot_commit_title = "\U0001f680 Add Raspberry Pi GitHub Actions compilation"
    runs = {
        "workflow_runs": [
            # A different workflow — same bot-commit title, must be skipped.
            {
                "id": 1,
                "path": ".github/workflows/esp32-browser-compile.yml",
                "event": "workflow_dispatch",
                "display_title": bot_commit_title,
                "created_at": "2026-12-10T08:14:28Z",
            },
            # The Pi run: real title is the bot commit, NOT the job_id.
            {
                "id": 42,
                "path": ".github/workflows/raspberry-pi-browser-compile.yml",
                "event": "workflow_dispatch",
                "display_title": bot_commit_title,
                "created_at": "2026-12-10T08:14:28Z",
            },
        ]
    }

    class Client:
        async def get(self, url, **kwargs):
            return _Response(200, runs)

    found = asyncio.run(compiler._find_run(
        Client(), "a1b2c3d4e5f60718293a4b5c6d7e8f90", since=1765354468.0,
    ))
    assert found is not None, "run must be found even though no title carries the job_id"
    assert found["id"] == 42


def test_runs_created_before_the_dispatch_are_ignored() -> None:
    """A stale run from an earlier dispatch must not be picked up.

    Without a freshness floor the poller would adopt the PREVIOUS run of the
    same workflow and return its artifact for someone else's sources.
    """
    compiler = RaspberryPiCompiler()
    compiler.workflow = "raspberry-pi-browser-compile.yml"
    stale_then_fresh = {
        "workflow_runs": [
            {
                "id": 7,
                "path": ".github/workflows/raspberry-pi-browser-compile.yml",
                "event": "workflow_dispatch",
                "created_at": "2026-12-10T08:00:00Z",  # before the dispatch
            },
            {
                "id": 42,
                "path": ".github/workflows/raspberry-pi-browser-compile.yml",
                "event": "workflow_dispatch",
                "created_at": "2026-12-10T08:14:28Z",  # this dispatch
            },
        ]
    }

    class Client:
        async def get(self, url, **kwargs):
            return _Response(200, stale_then_fresh)

    # Compiled at 2026-12-10T08:14:28Z -> only the run from that second counts.
    found = asyncio.run(compiler._find_run(
        Client(), "job-id", since=1765354468.0,
    ))
    assert found is not None
    assert found["id"] == 42


def test_run_created_in_the_same_second_as_the_dispatch_is_accepted() -> None:
    """Second-precision timestamps must not be judged "too old".

    `time.time()` carries fractions while GitHub's `created_at` does not, so a
    naive float comparison drops the run that was created in the dispatch's
    own second.
    """
    compiler = RaspberryPiCompiler()
    compiler.workflow = "raspberry-pi-browser-compile.yml"

    class Client:
        async def get(self, url, **kwargs):
            return _Response(200, {"workflow_runs": [{
                "id": 99,
                "path": ".github/workflows/raspberry-pi-browser-compile.yml",
                "event": "workflow_dispatch",
                "created_at": "2026-12-10T08:14:28Z",
            }]})

    found = asyncio.run(compiler._find_run(
        Client(), "job-id", since=1765354468.9,
    ))
    assert found is not None and found["id"] == 99


@pytest.mark.parametrize("kind,fqbn,language,files", [
    ("raspberry-pi-5", "raspberry-pi:linux:raspberry-pi-5", "python", [{"name": "main.py", "content": "print(1)"}]),
    ("raspberry-pi-pico", "rp2040:rp2040:rpipico", "arduino", [{"name": "main.ino", "content": "void setup(){}"}]),
])
def test_pi_compile_backend_still_uses_its_own_workflow(monkeypatch, kind, fqbn, language, files):
    from app.api.routes import compile as routes

    remote = AsyncMock(return_value={"success": True, "stdout": "built", "stderr": ""})
    monkeypatch.setattr(routes.raspberry_pi_compiler, "compile", remote)
    location = AsyncMock(return_value="browser")
    monkeypatch.setattr(routes.compiler_settings, "esp32_compile_location", location)
    request = CompileRequest(files=files, board_fqbn=fqbn, board_kind=kind, language=language)
    routed = asyncio.run(routes._apply_admin_compiler_location(request))
    assert routed.compile_backend == "server"  # normal editor request; Pi dispatch happens inside it
    result = asyncio.run(routes._run_compile(routed, files, scope=(None, None)))
    assert result.success
    location.assert_not_awaited()
    assert remote.await_args.args[:4] == (files, fqbn, kind, language)
