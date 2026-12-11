"""Execute one bounded ngspice snapshot in the dedicated worker, never the web role."""
from __future__ import annotations

import asyncio
import json
import os
import shutil
from pathlib import Path

from .worker_role import ANALOG_SPEC_KEY as SPEC_KEY, analog_snapshot_enabled, dedicated_worker

TIMEOUT_SECONDS = 15
MAX_REQUEST_BYTES = 768_000
MAX_RESPONSE_BYTES = 32_000


def _fail(status: str, error: str) -> dict:
    return {'ok': False, 'data': {'status': status, 'error': error}}


async def execute_analog_snapshot(
    operation: str, workspace: dict, arguments: str, *, design_locked: bool, abort: asyncio.Event,
) -> dict:
    if not dedicated_worker.get() or not analog_snapshot_enabled():
        return _fail('worker_unavailable', 'Analog snapshots require an enabled dedicated board worker.')
    if abort.is_set():
        return _fail('cancelled', 'Analog snapshot cancelled.')
    try:
        root = Path(os.environ.get('POWERX_AI_ANALOG_BUNDLE_DIR', '/opt/powerx-analog')).resolve(strict=True)
        script = root / 'analogSnapshot.mjs'
        if not script.is_file():
            raise OSError('Missing worker bundle')
    except OSError:
        return _fail('worker_unavailable', 'The dedicated worker is missing the analog runtime bundle.')
    try:
        payload = {
            'operation': operation,
            'args': json.loads(arguments),
            'design_locked': design_locked,
        }
        if operation != 'set_spec':
            payload['spec'] = workspace.get(SPEC_KEY, []) if operation == 'electrical_check' else []
            payload['snapshot'] = {key: workspace.get(key) for key in ('components_json', 'boards_json', 'wires_json')}
        encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
    except (ValueError, TypeError, RecursionError):
        return _fail('invalid_input', 'Invalid analog snapshot arguments or saved circuit.')
    if len(encoded) > MAX_REQUEST_BYTES:
        return _fail('budget_exceeded', 'The saved circuit exceeds the offline input byte limit.')
    try:
        node = shutil.which('node')
        if not node:
            raise OSError('Missing Node')
        process = await asyncio.create_subprocess_exec(
            node, '--permission', f'--allow-fs-read={root}', '--max-old-space-size=128', str(script),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            # Do not hand database, license, or provider credentials or NODE_OPTIONS to Node/WASM.
            env={'PATH': os.defpath + os.pathsep + '/usr/local/bin', 'LANG': 'C.UTF-8'}, cwd=root,
        )
    except OSError:
        return _fail('worker_unavailable', 'The analog worker requires Node 24 and the vendored ngspice assets.')
    operation_task = asyncio.create_task(process.communicate(encoded))
    cancelled = asyncio.create_task(abort.wait())
    try:
        done, _ = await asyncio.wait({operation_task, cancelled}, timeout=TIMEOUT_SECONDS,
                                     return_when=asyncio.FIRST_COMPLETED)
        if cancelled in done:
            return _fail('cancelled', 'Analog snapshot cancelled.')
        if operation_task not in done:
            return _fail('timeout', 'Analog solver exceeded the worker time limit; simplify the circuit or shorten the window.')
        stdout, _ = operation_task.result()
        if process.returncode != 0 or len(stdout) > MAX_RESPONSE_BYTES:
            return _fail('solver_error', 'The analog solver terminated without a usable result.')
        result = json.loads(stdout)
        if not isinstance(result, dict) or type(result.get('ok')) is not bool or not isinstance(result.get('data'), dict):
            return _fail('solver_error', 'The analog solver returned an invalid result.')
        return result
    except (OSError, ValueError):
        return _fail('solver_error', 'The analog solver terminated without a usable result.')
    finally:
        cancelled.cancel()
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
        await asyncio.gather(operation_task, cancelled, return_exceptions=True)
