"""Ephemeral Uno fixture in the dedicated board worker; no web runtime dependency."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import sys
import time

from app.ai.worker_role import avr_session_enabled, dedicated_worker, saved_uno_cosim_enabled

_RPC_SECONDS = 4
_SESSION_SECONDS = 90
_BASE_KEYS = {'action'}
_KEYS = {
    'start': _BASE_KEYS,
    'stop': _BASE_KEYS,
    'button': _BASE_KEYS | {'advance_ms', 'pressed'},
    'read_serial': _BASE_KEYS | {'advance_ms'},
    'write_serial': _BASE_KEYS | {'advance_ms', 'text'},
}


def _error(message):
    return {'ok': False, 'error': message}


def _parse(raw, cosim=False):
    args = json.loads(raw)
    if not isinstance(args, dict) or not isinstance(action := args.get('action'), str):
        raise ValueError
    if action not in _KEYS or set(args) - _KEYS[action]:
        raise ValueError
    ms = args.get('advance_ms', 20)
    if type(ms) is not int or not 0 <= ms <= (1000 if cosim else 250):
        raise ValueError
    if action == 'button' and type(args.get('pressed')) is not bool:
        raise ValueError
    if action == 'write_serial' and (not isinstance(text := args.get('text'), str)
                                     or not re.fullmatch(r'[\t\r\n -~]{1,128}', text)):
        raise ValueError
    return args


@dataclass
class _Session:
    identity: tuple[str, str, str, str]  # Job, account, parent lease, interface namespace.
    child: asyncio.subprocess.Process
    expires_at: float


class UnoSessions:
    """One child/fixture per dedicated singleton; callers serialize operations.

    Guest time advances only inside commands. There is no replay after restart
    or lease change, and a second job cannot access the first job's firmware.
    """

    def __init__(self):
        self.session: _Session | None = None

    @staticmethod
    def identity(task):
        return (task['job_id'], str(task['owner_id']), task['parent_lease'],
                'fixture' if task['operation'] == 'avr_session' else 'saved')

    async def close(self, identity=None):
        session = self.session
        if session is None or (identity is not None and identity != session.identity):
            return
        self.session = None
        state = getattr(self, '_saved_state', None)
        if state and state.get('identity') == session.identity:
            self._saved_state = None
        proc = session.child
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        # Drain the (bounded) pipe even if an RPC timed out mid-response.
        await proc.communicate()

    async def sweep(self, pool):
        session = self.session
        if session is None:
            return
        if (session.child.returncode is not None or session.expires_at <= time.monotonic()
                or not await pool.fetchval('''SELECT 1 FROM powerx_ai_jobs j
                    JOIN users u ON u.id=j.owner_id WHERE j.id=$1 AND u.id=$2::text::uuid
                    AND NOT u.blocked AND j.lease_token=$3 AND j.status='running'
                    AND j.lease_until>clock_timestamp() AND NOT j.cancel_requested''',
                    session.identity[0], session.identity[1], session.identity[2])):
            await self.close(session.identity)

    async def _start(self, workspace, identity, args, abort, circuit=None):
        if self.session:
            return _error('An Uno fixture is already running. Stop yours first or wait for the worker slot to expire.')
        node = Path(os.environ.get('POWERX_AI_AVR_NODE', ''))
        if circuit is None:
            bundle = Path(os.environ.get('POWERX_AI_AVR_BUNDLE', ''))
        else:
            root = Path(os.environ.get('POWERX_AI_ANALOG_BUNDLE_DIR', '/opt/powerx-analog'))
            bundle = root / 'savedUnoCosim.mjs'
        if not (sys.platform == 'linux' and node.is_absolute() and bundle.is_absolute()
                and node.is_file() and bundle.is_file()):
            return _error('An administrator must provision the Linux worker Node runtime and matching Uno bundle.')
        node, bundle = node.resolve(), bundle.resolve()
        if circuit is not None and not (bundle.parent / 'ngspice').is_dir():
            return _error('The dedicated worker is missing its Uno analog solver assets.')
        from app.ai.server_compile import _FQBN, _build, _build_result, _request
        from app.ai.snapshot_tools import ToolError

        try:
            request, kind, _ = _request(workspace, '{}')
            if kind != 'arduino-uno' or request is None or request.board_fqbn != _FQBN['arduino-uno']:
                return _error('The Uno fixture supports only an active Arduino Uno sketch.')
        except (ToolError, ValueError, TypeError, KeyError, RecursionError):
            return _error('Select a valid saved Arduino Uno sketch.')
        response, error = await _build(request, identity[1])
        if abort.is_set():
            return _error('Uno fixture start cancelled.')
        if error is not None:
            return error
        if not response.success:
            return _build_result(request, response)
        if not response.hex_content or len(response.hex_content) > 110_000:
            return _error('The Uno compiler did not return a bounded Intel HEX image.')
        args['hex'] = response.hex_content
        if circuit is not None:
            args['circuit'] = circuit
        try:
            spawn = asyncio.create_task(asyncio.create_subprocess_exec(
                node, '--permission', f'--allow-fs-read={bundle}',
                *([f'--allow-fs-read={bundle.parent / "ngspice"}'] if circuit is not None else []),
                '--max-old-space-size=64', bundle,
                env={'LC_ALL': 'C'}, cwd='/', stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=16_384,
            ))
            try:
                proc = await asyncio.shield(spawn)
            except asyncio.CancelledError:
                async def reap():
                    try:
                        child = await spawn
                    except OSError:
                        return
                    if child.returncode is None:
                        try:
                            child.kill()
                        except ProcessLookupError:
                            pass
                    await child.communicate()
                cleanup = asyncio.create_task(reap())
                while not cleanup.done():
                    try:
                        await asyncio.shield(cleanup)
                    except asyncio.CancelledError:
                        pass
                cleanup.result()
                raise
        except OSError:
            return _error('The Uno runtime could not be started.')
        self.session = _Session(identity, proc, time.monotonic() + _SESSION_SECONDS)
        return None

    async def execute(self, task, workspace, abort, *, cosim=False, circuit=None):
        if not dedicated_worker.get() or not avr_session_enabled() or (cosim and not saved_uno_cosim_enabled()):
            return _error('The dedicated Uno fixture is not enabled on this worker.')
        try:
            args = _parse(task['arguments'], cosim)
        except (ValueError, TypeError, RecursionError):
            return _error('Invalid Uno fixture action or arguments.')
        identity = self.identity(task)
        if abort.is_set():
            await self.close(identity)
            return _error('Uno fixture operation cancelled.')
        if self.session and (self.session.expires_at <= time.monotonic()
                             or self.session.child.returncode is not None):
            await self.close()
        start = args['action'] == 'start'
        if start:
            if (error := await self._start(workspace, identity, args, abort, circuit)) is not None:
                return error
        if not self.session or self.session.identity != identity:
            return _error('No live Uno fixture for this job and lease. Start a new fixture.')
        child = self.session.child

        async def rpc():
            child.stdin.write(json.dumps(args, ensure_ascii=True).encode() + b'\n')
            await child.stdin.drain()
            return json.loads(await child.stdout.readline())

        running = asyncio.create_task(rpc())
        cancelled = asyncio.create_task(abort.wait())
        failed = True
        try:
            done, _ = await asyncio.wait({running, cancelled}, timeout=_RPC_SECONDS,
                                         return_when=asyncio.FIRST_COMPLETED)
            if abort.is_set() or not done:
                raise TimeoutError
            result = running.result()
            if not isinstance(result, dict) or type(result.get('ok')) is not bool:
                raise ValueError
            if result.pop('closed', False) or (start and not result['ok']) or args['action'] == 'stop':
                await self.close(identity)
            failed = False
            return result
        except (OSError, ValueError, TimeoutError, asyncio.CancelledError) as exc:
            if isinstance(exc, asyncio.CancelledError):
                raise
            return _error('Uno fixture stopped after cancellation, timeout, or runtime failure.')
        finally:
            for future in (running, cancelled):
                if not future.done():
                    future.cancel()
            await asyncio.gather(running, cancelled, return_exceptions=True)
            if abort.is_set() or failed:
                await self.close(identity)
