"""Job-only upstream response limits, including streaming and cancellation."""
import asyncio
import json
import types

import httpx
import pytest

from app.ai import client, jobs
from app.ai.store import KeyRef

REF = KeyRef(1, 1, "test", "https://example.test/v1", "secret", "test", "cret")
MESSAGES = [{"role": "user", "content": "hi"}]


def run(coro):
    return asyncio.run(coro)


class Stream(httpx.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks = chunks
        self.reads = 0
        self.closed = False

    async def __aiter__(self):
        for chunk in self.chunks:
            self.reads += 1
            yield chunk

    async def aclose(self):
        self.closed = True


def test_job_limits_are_applied_with_real_mock_transport():
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})
    class Pool:
        def pick(self, candidates):
            return types.SimpleNamespace(key=REF, model_id="m", reasoning=True, key_id=1)
        def report_ok(self, key_id): pass
        def cooldown(self, *args): pytest.fail("unexpected cooldown")
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            service = types.SimpleNamespace(http=http, pool=Pool(), check_routes=lambda **kw: [1])
            return await jobs._complete_once(service, MESSAGES, None)
    assert run(exercise())["choices"][0]["message"]["content"] == "ok"
    assert json.loads(requests[0].content)["max_tokens"] == 8192
    assert requests[0].headers["accept-encoding"] == "identity"


def test_browser_default_remains_unbounded_and_does_not_set_token_limit():
    requests = []
    payload = {"choices": [{"message": {"content": "x" * 3000}}]}
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=payload)
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await client.chat_completion(REF, "m", MESSAGES, None, http=http)
    assert run(exercise()) == payload
    assert "max_tokens" not in json.loads(requests[0].content)
    assert requests[0].headers["accept-encoding"] != "identity"


@pytest.mark.parametrize("headers", [{}, {"content-length": "1"}, {"content-length": "bad"}])
def test_stream_limit_not_bypassed_by_missing_or_false_length(headers):
    stream = Stream([b"x" * 7, b"y" * 5, b"never read"])
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, headers=headers, stream=stream))) as http:
            with pytest.raises(client.UpstreamError, match="too large"):
                await client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=10)
    run(exercise())
    assert stream.reads == 2
    assert stream.closed


def test_oversized_declared_length_rejected_before_reading():
    stream = Stream([b"never read"])
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, headers={"content-length": "11"}, stream=stream))) as http:
            with pytest.raises(client.UpstreamError, match="too large"):
                await client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=10)
    run(exercise())
    assert stream.reads == 0 and stream.closed


def test_exact_limit_and_json_validation():
    raw = b'{"choices":[1]}'
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, stream=Stream([raw[:4], raw[4:]])))) as http:
            assert await client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=len(raw)) == {"choices": [1]}
    run(exercise())


@pytest.mark.parametrize("status,exc", [(400, client.UpstreamRequestError), (429, client.UpstreamError), (500, client.UpstreamError)])
def test_large_error_still_classifies_status(status, exc):
    stream = Stream([b"x" * 20])
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(status, headers={"retry-after": "12"}, stream=stream))) as http:
            with pytest.raises(exc) as result:
                await client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=10)
            assert result.value.status == status
            if status == 429:
                assert result.value.cooldown_s == 12
    run(exercise())
    assert stream.closed


def test_compressed_response_rejected_without_decompression():
    stream = Stream([b"not even valid gzip"])
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, headers={"content-encoding": "gzip"}, stream=stream))) as http:
            with pytest.raises(client.UpstreamError, match="encoding"):
                await client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=10)
    run(exercise())
    assert stream.reads == 0 and stream.closed


def test_cancellation_closes_stream_without_swallowing_cancel():
    class BlockingStream(httpx.AsyncByteStream):
        def __init__(self): self.started = asyncio.Event(); self.closed = False
        async def __aiter__(self):
            yield b"{" 
            self.started.set()
            await asyncio.Event().wait()
        async def aclose(self): self.closed = True
    async def exercise():
        stream = BlockingStream()
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, stream=stream))) as http:
            task = asyncio.create_task(client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=10))
            await stream.started.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError): await task
            assert stream.closed
    run(exercise())


def test_truncated_job_response_does_not_return_partial_output():
    class Pool:
        def pick(self, candidates):
            return types.SimpleNamespace(key=REF, model_id="m", reasoning=False, key_id=1)
        def report_ok(self, key_id): pytest.fail("truncated output must not be accepted")
        def cooldown(self, *args): pytest.fail("token limit is not a key failure")
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, json={"choices": [{"finish_reason": "length", "message": {"content": "partial"}}]}))) as http:
            service = types.SimpleNamespace(http=http, pool=Pool(), check_routes=lambda **kw: [1])
            with pytest.raises(ValueError, match="token limit"):
                await jobs._complete_once(service, MESSAGES, None)
    run(exercise())


def test_bounded_read_network_failure_is_classified_and_closes():
    class Broken(httpx.AsyncByteStream):
        def __init__(self): self.closed = False
        async def __aiter__(self):
            yield b"{" 
            raise httpx.ReadError("read failed")
        async def aclose(self): self.closed = True
    async def exercise():
        stream = Broken()
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda req: httpx.Response(200, stream=stream))) as http:
            with pytest.raises(client.UpstreamError, match="network error: ReadError"):
                await client.chat_completion(REF, "m", MESSAGES, None, http=http, max_response_bytes=100)
        assert stream.closed
    run(exercise())
