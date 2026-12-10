from __future__ import annotations

import asyncio
import base64
import gzip
import io
import json
import zipfile
from unittest.mock import AsyncMock

from app.api.routes.compile import (
    CompileRequest,
    _is_raspberry_pi_request,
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
