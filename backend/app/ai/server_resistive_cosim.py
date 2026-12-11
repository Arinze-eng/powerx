"""Worker-only, finite sampled Uno/resistive co-simulation (not live-editor parity)."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil

from .worker_role import dedicated_worker, resistive_cosim_enabled

_TIMEOUT_SECONDS = 15


async def run_resistive_cosim(workspace: dict, arguments: str, owner_id: str, abort: asyncio.Event) -> dict:
    """Compile the active saved sketch; run a bounded worker child with this circuit.

    The caller must enforce its own job/owner/lease fence before invoking this
    function, as for server_analog. This function does not register a tool.
    """
    if not dedicated_worker.get() or not resistive_cosim_enabled():
        return {'ok': False, 'error': 'This co-simulation requires an enabled dedicated analog worker.'}
    if abort.is_set():
        return {'ok': False, 'error': 'Co-simulation cancelled.'}
    try:
        args = json.loads(arguments)
        if not isinstance(args, dict) or set(args) != {'milliseconds', 'probe'}:
            raise ValueError
        ms = args['milliseconds']
        if type(ms) is not int or not 1 <= ms <= 20:
            raise ValueError
        boards = json.loads(workspace['boards_json'])
        components = json.loads(workspace['components_json'])
        wires = json.loads(workspace['wires_json'])
        if not isinstance(boards, list) or len(boards) != 1 or not isinstance(components, list) or not isinstance(wires, list):
            raise ValueError
        board = boards[0]
        if (board.get('boardKind') != 'arduino-uno' or board.get('seatedOn')
                or workspace.get('active_board_id') != board.get('id')):
            raise ValueError
        if any(w.get('length_cm') not in (None, 0) for w in wires):
            raise ValueError
        # Omitted editor metadata is visual only; the solver input consists of
        # these explicit fields. Unknown components/properties are refused in Node.
        circuit = {
            'board': {'id': board['id'], 'boardKind': board['boardKind']},
            'components': [{'id': c['id'], 'metadataId': c['metadataId'],
                            'properties': c.get('properties', {})} for c in components],
            'wires': [{'id': w['id'], 'start': {'componentId': w['start']['componentId'], 'pinName': w['start']['pinName']},
                       'end': {'componentId': w['end']['componentId'], 'pinName': w['end']['pinName']}} for w in wires],
            'milliseconds': ms, 'probe': args['probe'],
        }
        # Bound request before compiling or launching anything.
        if len(json.dumps(circuit, allow_nan=False).encode()) > 140_000:
            raise ValueError
        root = Path(os.environ.get('POWERX_AI_ANALOG_BUNDLE_DIR', '/opt/powerx-analog')).resolve(strict=True)
        script = root / 'unoResistiveCosim.mjs'
        if not script.is_file():
            raise OSError
    except (ValueError, TypeError, KeyError, RecursionError, AttributeError):
        return {'ok': False, 'error': 'Invalid or unsupported Uno circuit, probe, or duration.'}
    except OSError:
        return {'ok': False, 'error': 'The dedicated worker is missing the co-simulation bundle.'}

    from .server_compile import _FQBN, _build, _build_result, _request
    from .snapshot_tools import ToolError
    try:
        request, kind, _ = _request(workspace, '{}')
        if kind != 'arduino-uno' or request is None or request.board_fqbn != _FQBN['arduino-uno']:
            raise ValueError
    except (ToolError, ValueError, TypeError, KeyError, RecursionError):
        return {'ok': False, 'error': 'Select a valid saved Uno sketch.'}
    response, error = await _build(request, owner_id)
    if abort.is_set():
        return {'ok': False, 'error': 'Co-simulation cancelled.'}
    if error is not None:
        return error
    if not response.success:
        return _build_result(request, response)
    if not response.hex_content or len(response.hex_content) > 110_000:
        return {'ok': False, 'error': 'Compiler returned no valid bounded Uno firmware.'}
    circuit['hex'] = response.hex_content
    try:
        node = shutil.which('node')
        if not node:
            raise OSError
        spawn = asyncio.create_task(asyncio.create_subprocess_exec(
            node, '--permission', f'--allow-fs-read={root}', '--max-old-space-size=128', str(script),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            env={'PATH': os.defpath + os.pathsep + '/usr/local/bin', 'LANG': 'C.UTF-8'}, cwd=root,
            limit=32_000,
        ))
        try:
            child = await asyncio.shield(spawn)
        except asyncio.CancelledError:
            # A subprocess can be created after the caller has been cancelled.
            # Keep ownership and reap it before propagating cancellation.
            async def reap_spawn():
                try:
                    pending = await spawn
                except OSError:
                    return
                if pending.returncode is None:
                    try:
                        pending.kill()
                    except ProcessLookupError:
                        pass
                await pending.communicate()
            cleanup = asyncio.create_task(reap_spawn())
            while not cleanup.done():
                try:
                    await asyncio.shield(cleanup)
                except asyncio.CancelledError:
                    pass
            cleanup.result()
            raise
    except OSError:
        return {'ok': False, 'error': 'The dedicated Node co-simulation runtime could not be started.'}
    operation = asyncio.create_task(child.communicate(json.dumps(circuit, allow_nan=False).encode()))
    cancelled = asyncio.create_task(abort.wait())
    try:
        done, _ = await asyncio.wait({operation, cancelled}, timeout=_TIMEOUT_SECONDS, return_when=asyncio.FIRST_COMPLETED)
        if cancelled in done or operation not in done:
            return {'ok': False, 'error': 'Co-simulation cancelled or timed out.'}
        out, _ = operation.result()
        if child.returncode != 0 or len(out) > 32_000:
            raise ValueError
        result = json.loads(out)
        if not isinstance(result, dict) or type(result.get('ok')) is not bool:
            raise ValueError
        # Never return runtime exception text or paths to the model.
        if not result['ok']:
            return {'ok': False, 'error': 'Co-simulation refused this circuit or could not produce a valid solved reading.'}
        return result
    except (OSError, ValueError, TypeError):
        return {'ok': False, 'error': 'Co-simulation worker returned an invalid result.'}
    finally:
        cancelled.cancel()
        if child.returncode is None:
            try:
                child.kill()
            except ProcessLookupError:
                pass
        await asyncio.gather(operation, cancelled, return_exceptions=True)
