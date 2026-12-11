"""Activate pre-provisioned, pinned Arduino libraries without network or global writes.

The operator provisions the same immutable Velxio libcache and compiler scope
resolver used by editor builds. The worker probes the real resolver; an index
match, a legacy sketchbook entry or an owner upload is not an installation.
Only the job runner applies the resulting manifest delta under its lease.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
import shutil

from app.ai.snapshot_tools import ToolError, _array, _find, _put
from app.ai.worker_role import dedicated_worker, offline_arduino_enabled
from app.core.hooks import materialize_library_scope, scope_stats
from app.services.symbol_extract import norm_name

log = logging.getLogger(__name__)
_CATALOGUE_ENV = 'POWERX_AI_ARDUINO_LIBRARY_CATALOGUE'
_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9 ._+()\-]{0,119}')
_VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9][A-Za-z0-9.\-]*)?')
_SHA = re.compile(r'[a-f0-9]{12}')
_MAX_MANIFEST = 64
_MAX_CATALOGUE_BYTES = 128_000
_MAX_RESOLVED = 128


@dataclass(frozen=True)
class _Entry:
    name: str
    version: str
    sha: str
    architectures: tuple[str, ...]
    summary: str
    dependencies: tuple[str, ...]

    @property
    def spec(self) -> str:
        return f'{self.name}@{self.version}-{self.sha}'

    @property
    def cache_key(self) -> str:
        return f'{norm_name(self.name)}@{self.version}-{self.sha}'


def _valid_manifest(values):
    if values is not None and (not isinstance(values, list) or len(values) > _MAX_MANIFEST or any(
        not isinstance(v, str) or len(v) > 240 or any(ord(c) < 32 for c in v) for v in values
    )):
        raise ToolError('Invalid or oversized board library manifest.')
    return values


def _release(version):
    return isinstance(version, str) and len(version) <= 40 and _VERSION.fullmatch(version)


def _install_args(arguments: str) -> tuple[str, str | None]:
    args = json.loads(arguments)
    if (not isinstance(args, dict) or set(args) - {'name', 'version'} or
            not isinstance(args.get('name'), str) or not _NAME.fullmatch(args['name']) or
            args['name'] != args['name'].strip() or 'version' in args and not _release(args['version'])):
        raise ToolError('Provide an exact catalogue library name and, optionally, its release version (for example 1.2.3). URLs, paths and arbitrary specs are unsupported.')
    return args['name'], args.get('version')


def _load_catalogue() -> tuple[dict[str, _Entry], dict[str, str]]:
    try:
        with Path(os.environ[_CATALOGUE_ENV]).open('rb') as config:
            raw = config.read(_MAX_CATALOGUE_BYTES + 1)
        if len(raw) > _MAX_CATALOGUE_BYTES:
            raise ValueError
        data = json.loads(raw)
        rows = data.get('libraries') if isinstance(data, dict) else None
        if not isinstance(rows, list) or not 1 <= len(rows) <= 256 or data.get('schema') != 1:
            raise ValueError
        entries: dict[str, _Entry] = {}
        defaults: dict[str, str] = {}
        names: dict[str, str] = {}
        releases: set[tuple[str, str]] = set()
        for row in rows:
            name, version, sha = row['name'], row['version'], row['sha12']
            architectures, deps = row['architectures'], row.get('dependencies', [])
            summary, default = row.get('summary', ''), row.get('default', False)
            if (not _NAME.fullmatch(name) or name != name.strip() or not _release(version) or not _SHA.fullmatch(sha)
                    or not isinstance(architectures, list) or not 1 <= len(architectures) <= 12
                    or any(not re.fullmatch(r'\*|[a-z0-9_-]{1,24}', a) for a in architectures)
                    or not isinstance(deps, list) or len(deps) > 16
                    or any(not isinstance(d, str) or len(d) > 180 for d in deps)
                    or not isinstance(summary, str) or len(summary) > 160 or type(default) is not bool):
                raise ValueError
            entry = _Entry(name, version, sha, tuple(architectures), summary, tuple(deps))
            key = norm_name(name)
            if names.setdefault(key, name) != name or (key, version) in releases or (default and name in defaults):
                raise ValueError
            releases.add((key, version))
            entries[entry.spec] = entry
            if default:
                defaults[name] = entry.spec
        if set(defaults) != set(names.values()) or any(set(entry.dependencies) - entries.keys() for entry in entries.values()):
            raise ValueError
        return entries, defaults
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise ToolError('The vetted Arduino library catalogue is unavailable or malformed on the dedicated worker.') from None


def search_vetted_libraries(query: str) -> dict:
    """Called by server_compile's worker-only search when vetted activation is configured."""
    try:
        entries, defaults = _load_catalogue()
        q = query.casefold()
        ranked = sorted((entries[s] for s in defaults.values()), key=lambda e: (not e.name.casefold().startswith(q), e.name.casefold()))
        matches = [e for e in ranked if q in e.name.casefold() or q in e.summary.casefold()][:12]
        return {'ok': True, 'data': {'matches': [{
            'name': e.name, 'default_version': e.version, 'summary': e.summary,
            'versions': sorted(x.version for x in entries.values() if x.name == e.name)[:24],
            'architectures': list(e.architectures),
        } for e in matches], 'note': 'Vetted offline catalogue only. Activation checks that the exact pinned cache entries are present; compile verifies sketch compatibility.'}}
    except ToolError as exc:
        return {'ok': False, 'error': str(exc)}


def _closure(entry: _Entry, entries: dict[str, _Entry], arch: str) -> list[_Entry]:
    selected: dict[str, _Entry] = {}
    pending = [entry]
    while pending:
        item = pending.pop()
        key = norm_name(item.name)
        if previous := selected.get(key):
            if previous != item:
                raise ToolError('The vetted library dependencies require conflicting versions.')
            continue
        if len(selected) >= 16 or not ({'*', arch} & set(item.architectures)):
            raise ToolError('The vetted library or a dependency is not approved for this board architecture, or has too many dependencies.')
        selected[key] = item
        pending.extend(entries[s] for s in reversed(item.dependencies))
    return list(selected.values())


def _manifest_with_pins(manifest: list[str], selection: list[_Entry]) -> list[str]:
    updated = list(manifest)
    for entry in selection:
        hits = [i for i, old in enumerate(updated) if norm_name(old.partition('@')[0]) == norm_name(entry.name)]
        if not hits:
            updated.append(entry.spec)
            continue
        old = updated[hits[0]].strip()
        if len(hits) != 1 or ('@' in old and old not in {entry.spec, f'{entry.name}@{entry.version}'}):
            raise ToolError('The board already declares a conflicting version or custom library. Change that declaration in the live editor first.')
        updated[hits[0]] = entry.spec
    return _valid_manifest(updated)


def _verify_cache(manifest: list[str], entries: list[_Entry], owner_id: str) -> None:
    """Resolve the exact candidate manifest through the production compile seam.

    Check the actual symlink target instead of relying on a resolver version
    fallback or its optional stats. Like ArduinoCLI, remove only the per-call
    scratch sketchbook returned by this trusted compiler hook.
    """
    root = Path(os.environ.get('VELXIO_LIBCACHE_DIR', '/var/velxio/libcache')).resolve(strict=True)
    expected = {root / e.cache_key for e in entries}
    if any(not p.is_dir() or p.resolve(strict=True) != p for p in expected):
        raise ToolError('An exact vetted library cache entry is missing on the worker; no download was attempted.')
    pins = {e.spec for e in entries}
    allowed = {v.split('@wokwi:', 1)[0].strip() for v in manifest if v.strip()}
    # First verify that this library's entire materialized closure is vetted;
    # then verify the current board manifest doesn't shadow any of those pins.
    _verify_scope(pins, expected, root, owner_id, exact=True)
    if allowed != pins:
        _verify_scope(allowed, expected, root, owner_id, exact=False)


def _verify_scope(allowed: set[str], expected: set[Path], root: Path, owner_id: str, *, exact: bool) -> None:
    token = scope_stats.set(None)
    try:
        scope = materialize_library_scope(allowed, owner_id)
        if not scope:
            raise ToolError('The worker is missing the pinned Arduino library scope resolver.')
        scope_dir = Path(scope[0])
        scratch = scope_dir.parent.resolve(strict=True)
        if root.is_relative_to(scratch) or scratch.is_relative_to(root) or scope_dir.name != 'libraries' or scope_dir.is_symlink():
            raise ToolError('The compiler did not return an isolated library scope.')
        try:
            actual = set()
            for i, p in enumerate(scope_dir.iterdir()):
                if i >= _MAX_RESOLVED:
                    raise ToolError('The candidate library scope is too large to verify offline.')
                if p.is_dir():
                    actual.add(p.resolve(strict=True))
            if not expected <= actual or exact and actual != expected:
                raise ToolError('The compiler could not resolve exactly the vetted library pins from its cache (including dependencies). No declaration was changed.')
            stats = scope_stats.get() or {}
            if exact and stats.get('unresolved_deps'):
                raise ToolError('The compiler reports unresolved library dependencies. No declaration was changed.')
        finally:
            # Scope hook contract: the libraries directory is inside disposable scratch.
            shutil.rmtree(scratch, ignore_errors=True)
    finally:
        scope_stats.reset(token)


def _active_board(workspace: dict) -> tuple[list, dict]:
    boards = _array(workspace, 'boards_json')
    board_id = workspace.get('active_board_id')
    if not isinstance(board_id, str) or not 1 <= len(board_id) <= 96:
        raise ToolError('Installing a library requires an active saved board.')
    return boards, _find(boards, board_id, 'Active board')


def plan_snapshot_library_install(workspace: dict, arguments: str, owner_id: str, local_fqbns: dict[str, str]) -> dict:
    """Worker-only: verify and return a bounded delta, never mutate the snapshot."""
    if not dedicated_worker.get() or not offline_arduino_enabled() or not owner_id:
        return {'ok': False, 'error': 'Offline library activation requires a configured dedicated board worker and a verified owner.'}
    try:
        name, version = _install_args(arguments)
        _, board = _active_board(workspace)
        kind, mode = board.get('boardKind'), board.get('languageMode') or 'arduino'
        if mode == 'micropython':
            raise ToolError('MicroPython libraries require inserting source files into the active board file group. Offline package installation is not supported; use the live editor.')
        if mode != 'arduino' or not isinstance(kind, str) or kind not in local_fqbns:
            raise ToolError('Offline library activation supports local Arduino Uno, Nano, Mega, ATtiny85, Pico and Pico W builds only. Use the live editor for other targets.')
        before = _valid_manifest(board.get('libraries')) or []
        entries, defaults = _load_catalogue()
        spec = defaults.get(name)
        if version is not None:
            spec = next((s for s, e in entries.items() if e.name == name and e.version == version), None)
        if spec is None:
            raise ToolError('That exact name and release is not in the vetted offline catalogue. Search the catalogue or use the live editor; no download was attempted.')
        selected = _closure(entries[spec], entries, local_fqbns[kind].split(':')[1])
        after = _manifest_with_pins(before, selected)
        _verify_cache(after, selected, owner_id)
        return {'ok': True, 'data': {
            'board_id': board['id'], 'name': name, 'version': entries[spec].version,
            'pins': [e.spec for e in selected],
        }}
    except ToolError as exc:
        return {'ok': False, 'error': str(exc)}
    except (OSError, RuntimeError):
        log.warning('Unable to verify vetted assistant library cache', exc_info=True)
        return {'ok': False, 'error': 'The dedicated worker could not verify the offline Arduino cache. No download was attempted.'}
    except (ValueError, TypeError, KeyError, RecursionError):
        return {'ok': False, 'error': 'Invalid library arguments or saved board manifest.'}


def apply_snapshot_library_install(workspace: dict, arguments: str, result: dict) -> dict:
    """Job-runner side: apply a successful worker delta to a private workspace copy."""
    if not result.get('ok'):
        return result
    try:
        name, version = _install_args(arguments)
        boards, board = _active_board(workspace)
        data = result['data']
        pins = data['pins']
        if (data['board_id'] != board['id'] or data['name'] != name or not _release(data['version']) or
                version is not None and version != data['version'] or not isinstance(pins, list) or not 1 <= len(pins) <= 16):
            raise ValueError
        selection = []
        for spec in pins:
            base, _, pin = spec.partition('@')
            release, _, sha = pin.rpartition('-')
            if not _NAME.fullmatch(base) or base != base.strip() or not _release(release) or not _SHA.fullmatch(sha):
                raise ValueError
            selection.append(_Entry(base, release, sha, (), '', ()))
        if (selection[0].name, selection[0].version) != (name, data['version']) or len({norm_name(e.name) for e in selection}) != len(selection):
            raise ValueError
        before = _valid_manifest(board.get('libraries')) or []
        after = _manifest_with_pins(before, selection)
        if after != before:
            board['libraries'] = after
            _put(workspace, 'boards_json', boards)
        return {'ok': True, 'data': {'name': name, 'version': data['version'], 'board_id': board['id'],
                                      'activated': pins, 'changed': after != before,
                                      'note': 'Activated from the vetted local cache; no download or compile was run. Cache, compiler selection and entitlement can change before a later build.'}}
    except (ToolError, TypeError, ValueError, KeyError, AttributeError, RecursionError):
        return {'ok': False, 'error': 'The verified library change could not be applied to the saved active board.'}
