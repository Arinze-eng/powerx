#!/usr/bin/env python3
"""Local-only prototype server: /assets/ maps to a separately supplied bundle."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, unquote
HERE = Path(__file__).resolve().parent
p = argparse.ArgumentParser()
p.add_argument('--assets', type=Path, default=Path('/tmp/powerx-wasm-assets/unpacked'))
p.add_argument('--port', type=int, default=8765)
a = p.parse_args()
assets = a.assets.resolve(strict=True)
class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, url):
        path = unquote(urlsplit(url).path)
        if path.startswith('/assets/'):
            resolved = (assets / path[len('/assets/'):]).resolve()
            if not resolved.is_relative_to(assets): return '/nonexistent-path'
            return str(resolved)
        resolved = (HERE / path.lstrip('/')).resolve()
        if not resolved.is_relative_to(HERE): return '/nonexistent-path'
        return str(resolved)
ThreadingHTTPServer(('127.0.0.1', a.port), Handler).serve_forever()
