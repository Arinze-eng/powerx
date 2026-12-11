"""Bounded offline MicroPython source-package plans; never execute package code.

The catalogue and flat, content-addressed cache are operator-provisioned and
read only by the dedicated worker. The assistant process applies the returned
file delta to a private snapshot under the existing fenced library commit.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import stat

from app.ai.snapshot_tools import ToolError, _active_files, _array, _find, _groups, _mirror
from app.ai.worker_role import dedicated_worker, offline_micropython_enabled

_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\Z')
_SEG = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}\Z')
_SHA = re.compile(r'[a-f0-9]{64}\Z')
_LEGACY_KINDS = frozenset({'raspberry-pi-pico', 'pi-pico-w'})
_KINDS = _LEGACY_KINDS | {'esp32'}
_MAX_BYTES = 16000
_MAX_FILES = 32


def _path(path):
    if not isinstance(path, str) or len(path) > 200 or not path.endswith('.py'):
        raise ToolError('Invalid package file path.')
    parts = path.split('/')
    if len(parts) > 8 or any(not _SEG.fullmatch(p) or p in {'.', '..'} for p in parts):
        raise ToolError('Invalid package file path.')
    return path


def _catalogue():
    try:
        with open(os.environ['POWERX_AI_MPY_CATALOGUE'], 'rb') as f:
            raw = f.read(128001)
        if len(raw) > 128000:
            raise ValueError
        data = json.loads(raw)
        if not isinstance(data, dict) or data.get('schema') != 1 or not isinstance(data.get('packages'), list) or not 1 <= len(data['packages']) <= 256:
            raise ValueError
        entries = {}
        for p in data['packages']:
            name, files, deps = p['name'], p['files'], p.get('dependencies', [])
            summary = p.get('summary', '')
            if (not isinstance(name, str) or not _NAME.fullmatch(name) or name in entries or
                not isinstance(summary, str) or len(summary) > 160 or
                not isinstance(deps, list) or len(deps) > 16 or
                any(not isinstance(d, str) or not _NAME.fullmatch(d) for d in deps) or len(set(deps)) != len(deps) or
                not isinstance(files, list) or not 1 <= len(files) <= _MAX_FILES):
                raise ValueError
            paths = set()
            for f in files:
                path = _path(f['path'])
                if path.casefold() in paths or path.casefold() in {'main.py', 'boot.py'} or not isinstance(f.get('sha256'), str) or not _SHA.fullmatch(f['sha256']):
                    raise ValueError
                paths.add(path.casefold())
            kinds = p.get('board_kinds', sorted(_LEGACY_KINDS))
            if (not isinstance(kinds, list) or not 1 <= len(kinds) <= len(_KINDS) or
                    any(not isinstance(kind, str) or kind not in _KINDS for kind in kinds) or
                    len(set(kinds)) != len(kinds)):
                raise ValueError
            entries[name] = {**p, 'board_kinds': frozenset(kinds)}
        if any(d not in entries for p in entries.values() for d in p.get('dependencies', [])):
            raise ValueError
        return entries
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, ToolError):
        raise ToolError('The vetted MicroPython catalogue is unavailable or malformed on the dedicated worker.') from None


def _board(ws):
    boards = _array(ws, 'boards_json')
    board_id = ws.get('active_board_id')
    if not isinstance(board_id, str) or not 1 <= len(board_id) <= 96:
        raise ToolError('A saved active board is required.')
    board = _find(boards, board_id, 'Active board')
    kind = board.get('boardKind')
    if not isinstance(kind, str) or kind not in _KINDS or board.get('languageMode') != 'micropython':
        raise ToolError('Offline MicroPython packages support saved Pico, Pico W and classic ESP32 (esp32) MicroPython boards only.')
    gid = board.get('activeFileGroupId')
    if not isinstance(gid, str) or not gid or sum(b.get('activeFileGroupId') == gid for b in boards) != 1:
        raise ToolError('The active board file group is missing or shared.')
    groups = _groups(ws)
    if sum(g['groupId'] == gid for g in groups) != 1:
        raise ToolError('The active board file group is missing or ambiguous.')
    return boards, board, gid


def _closure(name, entries, kind):
    selected, visiting = [], set()
    def visit(n):
        if kind not in entries[n]['board_kinds']:
            raise ToolError('The package or a dependency is not vetted for the active board kind.')
        if n in visiting:
            raise ToolError('Cyclic MicroPython package dependencies are not supported.')
        if n in selected:
            return
        if len(selected) + len(visiting) >= 16:
            raise ToolError('Too many package dependencies.')
        visiting.add(n)
        for d in entries[n].get('dependencies', []):
            visit(d)
        visiting.remove(n)
        selected.append(n)
    visit(name)
    return selected


def _read_blob(root_fd, sha):
    fd = os.open(sha, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > _MAX_BYTES:
            raise ToolError('A vetted package cache file is invalid or too large.')
        with os.fdopen(fd, 'rb', closefd=False) as f:
            raw = f.read(_MAX_BYTES + 1)
        if len(raw) > _MAX_BYTES or hashlib.sha256(raw).hexdigest() != sha or b'\0' in raw:
            raise ToolError('A vetted package cache file failed verification.')
        return raw.decode('utf-8')
    finally:
        os.close(fd)


def search(ws, query):
    try:
        _, board, _ = _board(ws)
        if not dedicated_worker.get() or not offline_micropython_enabled():
            raise ToolError('Offline MicroPython catalogue is not configured on the dedicated worker.')
        entries = _catalogue()
        q = query.casefold()
        matches = []
        for p in entries.values():
            if q not in p['name'].casefold() and q not in p.get('summary', '').casefold():
                continue
            try:
                _closure(p['name'], entries, board['boardKind'])
            except ToolError:
                continue
            matches.append(p)
        matches.sort(key=lambda p: (not p['name'].casefold().startswith(q), p['name'].casefold()))
        return {'ok': True, 'data': {'matches': [{'name': p['name'], 'summary': p.get('summary', '')} for p in matches[:12]],
            'note': 'Vetted offline catalogue only; cache presence and board compatibility are not guaranteed by search.'}}
    except ToolError as exc:
        return {'ok': False, 'error': str(exc)}


def _check_delta(ws, data):
    boards, board, gid = _board(ws)
    if data.get('board_id') != board['id'] or data.get('group_id') != gid:
        raise ToolError('The active board or file group changed.')
    # Accept pre-upgrade queued Pico plans, but require explicit target binding
    # for new ESP32 plans and reject deltas after a variant change.
    kind = board['boardKind']
    if data.get('board_kind', kind if kind in _LEGACY_KINDS else None) != kind:
        raise ToolError('The active board kind changed.')
    reserved = {'main.py', 'boot.py'}
    if kind == 'esp32':
        # frontend/src/simulation/micropythonSession.ts writes main here.
        reserved.add('_vlx_main.py')
    files = data.get('files')
    if not isinstance(files, list) or not 1 <= len(files) <= _MAX_FILES:
        raise ToolError('Invalid package file delta.')
    current = _active_files(ws, boards)
    paths = [f['name'] for f in current]
    if len(paths) != len({p.casefold() for p in paths}):
        raise ToolError('Ambiguous existing project file path.')
    existing = {f['name']: f['content'] for f in current}
    folded = {p.casefold(): p for p in paths}
    seen = set()
    total = 0
    for f in files:
        if not isinstance(f, dict) or set(f) != {'name', 'content'} or not isinstance(f['content'], str):
            raise ToolError('Invalid package file delta.')
        path = _path(f['name'])
        if path.casefold() in seen or path.casefold() in reserved or '\0' in f['content']:
            raise ToolError('Invalid package file delta.')
        seen.add(path.casefold())
        if path.casefold() in folded and folded[path.casefold()] != path:
            raise ToolError('Package file differs only in case from a project file.')
        total += len(f['content'].encode('utf-8'))
        if total > _MAX_BYTES:
            raise ToolError('Package files exceed the offline size limit.')
        if path in existing and existing[path] != f['content']:
            raise ToolError('Package would overwrite a different project file; no files were changed.')
    all_paths = {p.casefold() for p in paths} | seen
    if any('/'.join(p.split('/')[:i]) in all_paths for p in all_paths for i in range(1, len(p.split('/')))):
        raise ToolError('Package file conflicts with an existing file or directory.')
    if len(paths) + len(seen - set(folded)) > 5000:
        raise ToolError('Too many project files.')
    return boards, board, current


def plan(ws, arguments, owner):
    try:
        if not dedicated_worker.get() or not offline_micropython_enabled() or not owner:
            raise ToolError('Offline MicroPython installation requires a configured dedicated worker and verified owner.')
        args = json.loads(arguments)
        if not isinstance(args, dict) or set(args) != {'name'} or not isinstance(args['name'], str) or not _NAME.fullmatch(args['name']):
            raise ToolError('Provide an exact MicroPython catalogue name without a version, URL or path.')
        _, board, gid = _board(ws)
        entries = _catalogue()
        if args['name'] not in entries:
            raise ToolError('Package is not in the vetted offline MicroPython catalogue; no download was attempted.')
        names = _closure(args['name'], entries, board['boardKind'])
        if sum(len(entries[n]['files']) for n in names) > _MAX_FILES:
            raise ToolError('Too many package files.')
        files = []
        total = 0
        fd = os.open(os.environ['POWERX_AI_MPY_CACHE_DIR'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for n in names:
                for item in entries[n]['files']:
                    content = _read_blob(fd, item['sha256'])
                    total += len(content.encode('utf-8'))
                    if total > _MAX_BYTES:
                        raise ToolError('Package files exceed the offline size limit.')
                    files.append({'name': item['path'], 'content': content})
        finally:
            os.close(fd)
        data = {'kind': 'micropython', 'board_id': board['id'], 'board_kind': board['boardKind'], 'group_id': gid, 'name': args['name'], 'packages': names, 'files': files}
        _check_delta(ws, data)
        # Queue uses UTF-8 JSON and has a strict 32 KB result limit.
        if len(json.dumps({'ok': True, 'data': data}, ensure_ascii=False, separators=(',', ':')).encode()) > 30000:
            raise ToolError('Package delta exceeds the board worker result limit.')
        return {'ok': True, 'data': data}
    except ToolError as exc:
        return {'ok': False, 'error': str(exc)}
    except (OSError, UnicodeError, ValueError, TypeError, KeyError, RecursionError):
        return {'ok': False, 'error': 'The offline MicroPython cache or request could not be verified; no files were changed or downloaded.'}


def apply(ws, arguments, result):
    if not result.get('ok'):
        return result
    try:
        args, data = json.loads(arguments), result['data']
        if (not isinstance(args, dict) or set(args) != {'name'} or not isinstance(args['name'], str) or
                not _NAME.fullmatch(args['name']) or data.get('kind') != 'micropython' or args['name'] != data.get('name')):
            raise ToolError('Invalid package delta.')
        boards, board, current = _check_delta(ws, data)
        # Recheck and apply to a private copy before assigning anything.
        updated = copy.deepcopy(ws)
        target = _active_files(updated, _array(updated, 'boards_json'), create=True)
        names = {f['name'] for f in current}
        added = [copy.deepcopy(f) for f in data['files'] if f['name'] not in names]
        target.extend(added)
        _mirror(updated, target, board)
        ws.clear(); ws.update(updated)
        return {'ok': True, 'data': {'board_id': board['id'], 'name': args['name'],
            'files': [f['name'] for f in data['files']], 'changed': bool(added),
            'note': 'Copied from the vetted offline cache; imports and MicroPython runtime compatibility were not tested.'}}
    except (ToolError, ValueError, TypeError, KeyError, AttributeError, UnicodeError, RecursionError):
        return {'ok': False, 'error': 'The verified MicroPython file delta could not be applied; no files were changed.'}
