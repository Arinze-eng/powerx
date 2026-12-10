import base64
import asyncio
import gzip
import io
import json
import zipfile

import pytest

from app.services import github_actions_compile as service


class Response:
    def __init__(self, status_code=200, payload=None, content=b''):
        self.status_code = status_code
        self._payload = payload
        self.content = content
        self.text = json.dumps(payload) if payload is not None else ''

    def json(self):
        return self._payload


def artifact_zip(payload):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w') as archive:
        archive.writestr('result.json', json.dumps(payload))
    return stream.getvalue()


class FakeClient:
    def __init__(self, result):
        self.result = result
        self.calls = []
        self.artifact_polls = 0
        self.private = True

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    async def request(self, method, url, headers, **kwargs):
        self.calls.append((method, url, kwargs))
        if url.endswith('/repos/owner/private-builds'):
            return Response(200, {'private': self.private})
        if method == 'POST':
            return Response(204)
        if url.endswith('/actions/artifacts'):
            assert kwargs['params'] == {'name': 'esp32-compile-job-1'}
            self.artifact_polls += 1
            # Concurrent job and expired matching artifact cannot satisfy this request.
            artifacts = [
                {'name': 'esp32-compile-job-2', 'archive_download_url': 'https://api.github.com/wrong'},
                {'name': 'esp32-compile-job-1', 'expired': True, 'archive_download_url': 'https://api.github.com/expired'},
            ]
            if self.artifact_polls > 1:
                artifacts.append({'name': 'esp32-compile-job-1', 'archive_download_url': 'https://api.github.com/archive'})
            return Response(200, {'artifacts': artifacts})
        if url.endswith('/archive'):
            return Response(200, content=artifact_zip(self.result))
        raise AssertionError(f'unexpected request: {method} {url}')


def test_dispatch_polls_run_and_reads_result_artifact(monkeypatch):
    result = {'success': True, 'binary_content': 'YmluYXJ5', 'binary_type': 'bin'}
    fake = FakeClient(result)
    monkeypatch.setattr(service, '_REPO', 'owner/private-builds')
    monkeypatch.setattr(service, '_WORKFLOW', 'esp32-browser-compile.yml')
    monkeypatch.setattr(service, '_POLL_S', 0)
    monkeypatch.setenv('POWERX_GITHUB_ACTIONS_TOKEN', 'token')
    client_kwargs = {}

    def make_client(**kwargs):
        client_kwargs.update(kwargs)
        return fake

    monkeypatch.setattr(service.httpx, 'AsyncClient', make_client)

    output = asyncio.run(
        service.compile(
            {
                'board_fqbn': 'esp32:esp32:esp32',
                'files': [{'name': 'app_main.c', 'content': 'void app_main(void) {}'}],
                'language': 'espidf',
                'board_options': {'flashSize': '4MB'},
                'spiffs_files': [{'name': 'config.txt', 'content_b64': 'aGVsbG8='}],
            },
            'job-1',
        )
    )

    assert output == result
    assert [method for method, _url, _kwargs in fake.calls] == ['GET', 'POST', 'GET', 'GET', 'GET']
    dispatch = fake.calls[1][2]['json']
    decoded = json.loads(gzip.decompress(base64.b64decode(dispatch['inputs']['request_b64'])))
    assert decoded['board_fqbn'].startswith('esp32:')
    assert decoded['language'] == 'espidf'
    assert decoded['board_options']['flashSize'] == '4MB'
    assert decoded['spiffs_files'][0]['content_b64'] == 'aGVsbG8='
    assert dispatch['inputs']['job_id'] == 'job-1'
    assert client_kwargs['follow_redirects'] is True


def test_public_builder_is_rejected_before_dispatch(monkeypatch):
    fake = FakeClient({})
    fake.private = False
    monkeypatch.setattr(service, '_REPO', 'owner/private-builds')
    monkeypatch.setenv('POWERX_GITHUB_ACTIONS_TOKEN', 'test-token')
    monkeypatch.setattr(service.httpx, 'AsyncClient', lambda **kwargs: fake)
    with pytest.raises(service.GitHubActionsCompileError, match='private builder'):
        asyncio.run(service.compile({'files': [{'name': 'private.ino', 'content': 'private source'}]}, 'job-1'))
    assert [method for method, _, _ in fake.calls] == ['GET']
