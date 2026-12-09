"""Short-lived download URL for the browser ESP32 compiler archive in Cloudflare R2.

The URL is issued only after the caller has been checked by the compile route
(signed in, not entitled to server compile). Signing is local: no request is
made to R2 here. The bundle is pinned by digest on the client, which rejects
any byte that differs from ``BUNDLE_SHA256``.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from botocore.config import Config
from dotenv import dotenv_values

BUNDLE_SHA256 = 'ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1'
BUNDLE_BYTES = 192747520
URL_TTL_SECONDS = 300
DEFAULT_KEY = 'esp32wasm.tar'


class BundleUnavailable(RuntimeError):
    """Configuration is missing or the bundle cannot be signed."""


@dataclass(frozen=True)
class R2Config:
    account_id: str
    bucket: str
    access_key_id: str
    secret_access_key: str
    key: str = DEFAULT_KEY


_BACKEND_ENV_FILE = Path(__file__).resolve().parents[2] / '.env'


def _settings_env() -> dict[str, str]:
    """Process environment, with backend/.env filling gaps for local runs.

    pydantic-settings reads .env into its own object, not os.environ, so a
    local backend would otherwise never see these keys. Process variables win.
    """
    merged: dict[str, str] = {}
    if _BACKEND_ENV_FILE.is_file():
        merged.update({k: v for k, v in dotenv_values(_BACKEND_ENV_FILE).items() if v is not None})
    merged.update(os.environ)
    return merged


def r2_config_from_env(env: dict[str, str] | None = None) -> R2Config:
    source = _settings_env() if env is None else env
    names = ('R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY')
    values = {name: (source.get(name) or '').strip() for name in names}
    missing = [name for name, value in values.items() if not value]
    if missing:
        raise BundleUnavailable('R2 is not configured: ' + ', '.join(missing))
    key = (source.get('R2_ESP32_BUNDLE_KEY') or DEFAULT_KEY).strip() or DEFAULT_KEY
    return R2Config(
        account_id=values['R2_ACCOUNT_ID'],
        bucket=values['R2_BUCKET'],
        access_key_id=values['R2_ACCESS_KEY_ID'],
        secret_access_key=values['R2_SECRET_ACCESS_KEY'],
        key=key,
    )


def presigned_bundle_url(config: R2Config) -> str:
    """A GET URL for the bundle, valid for URL_TTL_SECONDS.

    R2 signs on the S3 endpoint only (``<account>.r2.cloudflarestorage.com``);
    custom domains cannot carry presigned URLs.
    """
    import boto3  # imported lazily so the compile routes load without boto3 installed

    client = boto3.client(
        's3',
        endpoint_url=f'https://{config.account_id}.r2.cloudflarestorage.com',
        aws_access_key_id=config.access_key_id,
        aws_secret_access_key=config.secret_access_key,
        region_name='auto',
        config=Config(signature_version='s3v4'),
    )
    return client.generate_presigned_url(
        'get_object',
        Params={'Bucket': config.bucket, 'Key': config.key},
        ExpiresIn=URL_TTL_SECONDS,
        HttpMethod='GET',
    )
