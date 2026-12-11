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
            return _Response(200, {"workflow_run_id": 42})

        async def get(self, url, **kwargs):
            if url.endswith("/actions/runs/42"):
                return _Response(200, {"id": 42, "status": "completed", "conclusion": "success"})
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
        "libraries": [],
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
        "job-run",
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
        "x",
        False,
    ))
    assert result["success"] is False
    assert result["error"] == "syntax error"


def _fake_github(run_for_job, artifacts_by_run, results_by_artifact, dispatches, status_polls=None):
    """Build an httpx.AsyncClient stand-in that behaves like GitHub for N concurrent runs.

    run_for_job: job_id -> run id GitHub assigns to that dispatch.
    artifacts_by_run: run id -> list of artifact names that run uploaded.
    results_by_artifact: artifact name -> result dict served for that artifact.
    """
    class Client:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def post(self, url, json):
            dispatches.append(json)
            return _Response(200, {"workflow_run_id": run_for_job[json["inputs"]["job_id"]]})

        async def get(self, url, **kwargs):
            if "/artifacts" in url:
                run_id = int(url.split("/runs/")[1].split("/")[0])
                return _Response(200, {"artifacts": [
                    {"name": name, "archive_download_url": f"blob://{name}"}
                    for name in artifacts_by_run.get(run_id, [])
                ]})
            if "/actions/runs/" in url:
                run_id = int(url.rsplit("/", 1)[1])
                return _Response(200, {"id": run_id, "status": "completed", "conclusion": "success"})
            name = url.removeprefix("blob://")
            return _Response(200, content=_artifact(results_by_artifact[name]))

    return Client


def _run_compile(compiler, client_cls, job_id, files=None, libraries=None):
    import app.services.raspberry_pi_compiler as module
    original = module.httpx.AsyncClient
    module.httpx.AsyncClient = client_cls
    try:
        return asyncio.run(compiler.compile(
            files or [{"name": "main.ino", "content": "void setup(){}"}],
            "rp2040:rp2040:rpipico",
            "raspberry-pi-pico",
            "arduino",
            job_id,
            libraries=libraries,
        ))
    finally:
        module.httpx.AsyncClient = original


def _configured_compiler() -> RaspberryPiCompiler:
    compiler = RaspberryPiCompiler()
    compiler.token = "test-token"
    compiler.repository = "owner/builder"
    compiler.workflow = "raspberry-pi-browser-compile.yml"
    compiler.poll_seconds = 1.0
    return compiler


def test_concurrent_dispatches_each_read_only_their_own_run_and_artifact() -> None:
    """Two Pico builds in flight at once must never swap results.

    The old lookup took the newest run created after the dispatch, so the
    DHT build read the blink build's artifact. Each job must get the run GitHub
    returned for ITS dispatch and the artifact named for ITS job_id.
    """
    compiler = _configured_compiler()
    blink = {"success": True, "stdout": "blink", "stderr": "", "binary_content": "QkxJTks=", "binary_type": "bin"}
    dht = {"success": True, "stdout": "dht", "stderr": "", "binary_content": "REhU", "binary_type": "bin"}
    dispatches: list[dict] = []
    client = _fake_github(
        run_for_job={"job-blink": 101, "job-dht": 102},
        artifacts_by_run={101: ["raspberry-pi-compile-job-blink"], 102: ["raspberry-pi-compile-job-dht"]},
        results_by_artifact={"raspberry-pi-compile-job-blink": blink, "raspberry-pi-compile-job-dht": dht},
        dispatches=dispatches,
    )

    async def both():
        import app.services.raspberry_pi_compiler as module
        original = module.httpx.AsyncClient
        module.httpx.AsyncClient = client
        try:
            return await asyncio.gather(
                compiler.compile([{"name": "main.ino", "content": "blink"}], "rp2040:rp2040:rpipico",
                                 "raspberry-pi-pico", "arduino", "job-blink"),
                compiler.compile([{"name": "main.ino", "content": "dht"}], "rp2040:rp2040:rpipico",
                                 "raspberry-pi-pico", "arduino", "job-dht"),
            )
        finally:
            module.httpx.AsyncClient = original

    got_blink, got_dht = asyncio.run(both())
    assert got_blink["binary_content"] == "QkxJTks="
    assert got_dht["binary_content"] == "REhU"
    assert got_blink["stdout"] == "blink"
    assert got_dht["stdout"] == "dht"


def test_dispatch_without_a_run_id_fails_and_is_not_retried() -> None:
    """A 204 (no run details) is ambiguous: the build may already be running.

    Retrying would start a second build for the same job, and guessing the
    run from recent runs is what caused the cross-match. Fail, post once.
    """
    compiler = _configured_compiler()
    posts: list[dict] = []

    class Client:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def post(self, url, json):
            posts.append(json)
            return _Response(204)

        async def get(self, url, **kwargs):
            raise AssertionError("no run should be read without an exact run ID")

    result = _run_compile(compiler, Client, "job-no-id")
    assert result["success"] is False
    assert "without a run ID" in result["error"]
    assert len(posts) == 1


def test_missing_artifact_for_this_job_is_not_satisfied_by_another_job() -> None:
    """Another job's artifact on the same run must never become this job's result."""
    compiler = _configured_compiler()
    dispatches: list[dict] = []
    client = _fake_github(
        run_for_job={"job-mine": 7},
        artifacts_by_run={7: ["raspberry-pi-compile-someone-else"]},
        results_by_artifact={"raspberry-pi-compile-someone-else": {"success": True, "binary_content": "WA=="}},
        dispatches=dispatches,
    )
    result = _run_compile(compiler, client, "job-mine")
    assert result["success"] is False
    assert "without a result artifact for this job" in result["error"]
    assert "binary_content" not in result or result.get("binary_content") is None


def test_declared_libraries_are_sent_to_the_builder_and_pins_stripped() -> None:
    compiler = _configured_compiler()
    dispatches: list[dict] = []
    client = _fake_github(
        run_for_job={"job-libs": 9},
        artifacts_by_run={9: ["raspberry-pi-compile-job-libs"]},
        results_by_artifact={"raspberry-pi-compile-job-libs": {"success": True, "binary_content": "eA=="}},
        dispatches=dispatches,
    )
    result = _run_compile(compiler, client, "job-libs",
                          libraries=["DHT sensor library@1.4.6", "Adafruit Unified Sensor", "DHT sensor library"])
    assert result["success"] is True
    decoded = json.loads(gzip.decompress(base64.b64decode(dispatches[0]["inputs"]["request_b64"], validate=True)))
    assert decoded["libraries"] == ["DHT sensor library", "Adafruit Unified Sensor"]


@pytest.mark.parametrize("bad", ["-o/tmp/x", "../../etc", "lib;rm -rf /", "", "x" * 101])
def test_invalid_library_names_fail_before_any_dispatch(bad) -> None:
    compiler = _configured_compiler()
    posts: list[dict] = []

    class Client:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def post(self, url, json):
            posts.append(json)
            raise AssertionError("must not dispatch")

    result = _run_compile(compiler, Client, "job-bad-lib", libraries=[bad])
    assert result["success"] is False
    assert "library" in result["error"].lower()
    assert posts == []


def test_route_passes_declared_libraries_to_the_pico_builder(monkeypatch) -> None:
    from app.api.routes import compile as routes

    remote = AsyncMock(return_value={"success": True, "stdout": "built", "stderr": ""})
    monkeypatch.setattr(routes.raspberry_pi_compiler, "compile", remote)
    request = CompileRequest(
        files=[{"name": "main.ino", "content": "void setup(){}"}],
        board_fqbn="rp2040:rp2040:rpipico",
        board_kind="raspberry-pi-pico",
        language="arduino",
        libraries=["DHT sensor library"],
    )
    asyncio.run(routes._run_raspberry_pi_compile(request, request.files))
    assert remote.await_args.kwargs["libraries"] == ["DHT sensor library"]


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
