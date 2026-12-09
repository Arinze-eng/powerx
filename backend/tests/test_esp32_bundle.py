"""Browser ESP32 bundle delivery: signing config, route branches, gate order. No network."""
import asyncio
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.ai import build_capabilities, compiler_settings
from app.api.routes import compile as compile_routes
from app.api.routes.compile import CompileRequest
from app.services import esp32_bundle

ENV = {
    'R2_ACCOUNT_ID': 'acc123',
    'R2_BUCKET': 'bkt',
    'R2_ACCESS_KEY_ID': 'AKIDEXAMPLE',
    'R2_SECRET_ACCESS_KEY': 'secret',
}


def test_config_requires_all_r2_values():
    with pytest.raises(esp32_bundle.BundleUnavailable) as err:
        esp32_bundle.r2_config_from_env({'R2_BUCKET': 'bkt'})
    assert 'R2_ACCOUNT_ID' in str(err.value) and 'R2_SECRET_ACCESS_KEY' in str(err.value)


def test_config_uses_default_key_and_override():
    assert esp32_bundle.r2_config_from_env(ENV).key == 'esp32wasm.tar'
    assert esp32_bundle.r2_config_from_env({**ENV, 'R2_ESP32_BUNDLE_KEY': ' other.tar '}).key == 'other.tar'


def test_presigned_url_is_short_lived_get_on_r2_endpoint():
    url = esp32_bundle.presigned_bundle_url(esp32_bundle.r2_config_from_env(ENV))
    parts = urlsplit(url)
    query = parse_qs(parts.query)
    assert parts.scheme == 'https'
    assert parts.netloc == 'acc123.r2.cloudflarestorage.com'
    assert parts.path == '/bkt/esp32wasm.tar'
    assert query['X-Amz-Expires'] == ['300']
    assert query['X-Amz-SignedHeaders'] == ['host']
    assert 'X-Amz-Signature' in query


def test_pinned_digest_and_size_match_the_verified_archive():
    assert esp32_bundle.BUNDLE_SHA256 == 'ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1'
    assert esp32_bundle.BUNDLE_BYTES == 192747520


# ── Gate order: entitled users are never blocked by the location setting ──

def _patch_entitlement(monkeypatch, value):
    async def has_entitlement(_user_id):
        if isinstance(value, Exception):
            raise value
        return value
    monkeypatch.setattr(compile_routes.billing_service, 'has_entitlement', has_entitlement)


def _patch_location(monkeypatch, value):
    async def location():
        if isinstance(value, Exception):
            raise value
        return value
    monkeypatch.setattr(compile_routes.compiler_settings, 'esp32_compile_location', location)


ESP32 = CompileRequest(code='void setup(){}', board_fqbn='esp32:esp32:esp32')


@pytest.mark.parametrize('location', ['server', 'browser'])
def test_entitled_user_compiles_on_server_whatever_the_location(monkeypatch, location):
    _patch_entitlement(monkeypatch, True)
    _patch_location(monkeypatch, location)
    assert asyncio.run(compile_routes._esp32_compile_refusal(ESP32, 'paid-user')) is None


def test_free_user_is_sent_to_browser_when_location_is_browser(monkeypatch):
    _patch_entitlement(monkeypatch, False)
    _patch_location(monkeypatch, 'browser')
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(ESP32, 'free-user'))
    assert refusal.status_code == 409
    assert b'esp32_browser_compiler_required' in refusal.body


def test_free_user_still_gets_paywall_when_location_is_server(monkeypatch):
    _patch_entitlement(monkeypatch, False)
    _patch_location(monkeypatch, 'server')
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(ESP32, 'free-user'))
    assert refusal.status_code == 402
    assert b'esp32_entitlement_required' in refusal.body


def test_location_outage_fails_closed_for_free_users_only(monkeypatch):
    from fastapi import HTTPException as Http
    _patch_location(monkeypatch, Http(503, 'down'))
    _patch_entitlement(monkeypatch, False)
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(ESP32, 'free-user'))
    assert refusal.status_code == 503
    assert b'esp32_compiler_setting_unavailable' in refusal.body
    _patch_entitlement(monkeypatch, True)
    assert asyncio.run(compile_routes._esp32_compile_refusal(ESP32, 'paid-user')) is None


# ── Bundle endpoint ──

@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(build_capabilities, 'BROWSER_ESP32_COMPILER_AVAILABLE', True)
    app = FastAPI()
    app.include_router(compile_routes.router, prefix='/compile')
    state = {'user': 'free-user'}
    app.dependency_overrides[compile_routes._resolve_caller] = lambda: state['user']
    c = TestClient(app)
    c.state = state
    return c


def test_bundle_unavailable_while_capability_is_off(client, monkeypatch):
    monkeypatch.setattr(build_capabilities, 'BROWSER_ESP32_COMPILER_AVAILABLE', False)
    r = client.get('/compile/esp32-browser-bundle')
    assert r.status_code == 409 and r.json()['code'] == 'browser_compiler_unavailable'


def test_bundle_requires_sign_in(client):
    client.state['user'] = None
    r = client.get('/compile/esp32-browser-bundle')
    assert r.status_code == 403 and r.json()['code'] == 'sign_in_required'


def test_paid_user_is_refused_the_bundle(client, monkeypatch):
    _patch_entitlement(monkeypatch, True)
    _patch_location(monkeypatch, 'browser')
    r = client.get('/compile/esp32-browser-bundle')
    assert r.status_code == 403 and r.json()['code'] == 'esp32_server_compile_entitled'
    assert 'url' not in r.json()


def test_bundle_needs_browser_location(client, monkeypatch):
    _patch_entitlement(monkeypatch, False)
    _patch_location(monkeypatch, 'server')
    r = client.get('/compile/esp32-browser-bundle')
    assert r.status_code == 409 and r.json()['code'] == 'esp32_browser_compiler_not_enabled'


def test_free_user_gets_presigned_url_with_pinned_digest(client, monkeypatch):
    _patch_entitlement(monkeypatch, False)
    _patch_location(monkeypatch, 'browser')
    config = esp32_bundle.r2_config_from_env(ENV)
    monkeypatch.setattr(esp32_bundle, 'r2_config_from_env', lambda: config)
    r = client.get('/compile/esp32-browser-bundle')
    assert r.status_code == 200
    assert r.headers['cache-control'] == 'no-store'
    body = r.json()
    assert body['url'].startswith('https://acc123.r2.cloudflarestorage.com/bkt/esp32wasm.tar?')
    assert body['sha256'] == esp32_bundle.BUNDLE_SHA256
    assert body['sizeBytes'] == esp32_bundle.BUNDLE_BYTES
    assert body['expiresInSeconds'] == 300


def test_missing_r2_config_is_503_without_leaking_details(client, monkeypatch):
    _patch_entitlement(monkeypatch, False)
    _patch_location(monkeypatch, 'browser')
    monkeypatch.setattr(esp32_bundle, 'r2_config_from_env', lambda: (_ for _ in ()).throw(esp32_bundle.BundleUnavailable('R2 secret missing')))
    r = client.get('/compile/esp32-browser-bundle')
    assert r.status_code == 503 and r.json()['code'] == 'esp32_bundle_unavailable'
    assert 'secret' not in r.text.lower()
