"""Build the committed board snapshot. ESP32 is restricted to the external worker."""
from __future__ import annotations

import asyncio
import json
import logging
import sys

from fastapi import HTTPException
from pydantic import ValidationError

from app.ai.server_libraries import (
    offline_library_install_enabled, plan_snapshot_library_install, search_vetted_libraries,
)
from app.ai.worker_role import dedicated_worker, esp32_uart_enabled
from app.ai.snapshot_tools import ToolError, _active_files, _array, _find
from app.api.routes.compile import CompileRequest, SketchFile, arduino_cli, compile_for_user

log = logging.getLogger(__name__)
# Server-owned mappings: neither model arguments nor arbitrary snapshot FQBNs
# can select an arbitrary build target, install a core, or add compiler flags.
_FQBN = {
    "arduino-uno": "arduino:avr:uno",
    "arduino-nano": "arduino:avr:nano:cpu=atmega328",
    "arduino-mega": "arduino:avr:mega",
    "attiny85": "ATTinyCore:avr:attinyx5:chip=85,clock=16pll",
    "raspberry-pi-pico": "rp2040:rp2040:rpipico",
    "pi-pico-w": "rp2040:rp2040:rpipicow",
}
_ESP_FQBN = {
    "esp32": "esp32:esp32:esp32",
    "esp32-devkit-c-v4": "esp32:esp32:esp32",
    "esp32-s3": "esp32:esp32:esp32s3",
    "esp32-c3": "esp32:esp32:esp32c3",
}
_SIM_KINDS = frozenset({"esp32", "esp32-devkit-c-v4"})
_ESP_OPTIONS = frozenset({"partitionScheme", "cpuFreqMHz", "flashMode", "flashSize",
                          "flashFreqMHz", "psram", "coreDebugLevel", "eventsRunOnCore",
                          "arduinoRunsOnCore"})
_CHIP_PROGRAM_SUFFIXES = (".s", ".asm", ".hex", ".bin")
_MAX_FILES = 64
_MAX_SOURCE_BYTES = 256_000
_MAX_DIAGNOSTIC = 4_000
_CORE_PREFLIGHT_TIMEOUT = 5
_CORE_LIST_MAX_BYTES = 1_000_000
_LINUX_PI = frozenset({"raspberry-pi-zero", "raspberry-pi-1", "raspberry-pi-2",
                       "raspberry-pi-3", "raspberry-pi-4", "raspberry-pi-5"})

# Isolated interpreter only compiles source to in-memory code objects; it never
# executes them or writes bytecode. A child bounds parser crashes and resource
# use independently of the job worker. CPython is NOT the guest Pi interpreter.
_PYTHON_CHECK = r"""
import json, resource, sys
resource.setrlimit(resource.RLIMIT_CPU, (2, 2))
resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024, 256 * 1024 * 1024))
files = json.load(sys.stdin)
errors = []
for f in files:
    try:
        compile(f['content'], f['name'], 'exec', dont_inherit=True)
    except (SyntaxError, ValueError, OverflowError, MemoryError, RecursionError) as e:
        errors.append({'file': f['name'], 'line': getattr(e, 'lineno', None),
                       'message': str(getattr(e, 'msg', type(e).__name__))[:500]})
print(json.dumps(errors))
"""

def _sketch_sources(workspace: dict, files: list) -> list:
    """Mirror the toolbar's board-source selection, not chip-ROM builds."""
    components = _array(workspace, "components_json") if "components_json" in workspace else []
    chip_programs = set()
    for component in components:
        if component.get("metadataId") != "custom-chip":
            continue
        properties = component.get("properties") or {}
        if isinstance(properties, dict) and isinstance(program := properties.get("programFile"), str):
            chip_programs.add(program.strip())
    return [f for f in files if f["name"] not in chip_programs
            and not f["name"].lower().endswith(_CHIP_PROGRAM_SUFFIXES)]


def _request(workspace: dict, arguments: str) -> tuple[CompileRequest | None, str, list]:
    if json.loads(arguments) != {}:
        raise ToolError("Compile takes no arguments.")
    boards = _array(workspace, "boards_json")
    board = _find(boards, workspace.get("active_board_id"), "Active board") if boards else {}
    kind = board.get("boardKind", workspace.get("board_type", "arduino-uno"))
    mode = board.get("languageMode") or "arduino"
    if not isinstance(kind, str):
        raise ToolError("Invalid board type.")
    esp = kind in _ESP_FQBN
    if esp and not dedicated_worker.get():
        raise ToolError("ESP32 background builds require the dedicated board worker.")
    if not esp and kind not in _FQBN and kind not in _LINUX_PI:
        raise ToolError("Background checks support Uno, Nano, Mega, ATtiny85, Pico/Pico W Arduino and Linux Pi Python only. Use the live editor for other targets.")
    # Linux Pi boards currently serialize languageMode="arduino" in the UI,
    # even though their editor files and runtime are Python.
    if mode != "arduino" and not (kind in _LINUX_PI and mode == "python") and not (esp and mode == "espidf"):
        raise ToolError("This board language is not supported by the background compile check.")
    files = _active_files(workspace, boards)
    if kind not in _LINUX_PI:
        files = _sketch_sources(workspace, files)
    if not files or len(files) > _MAX_FILES:
        raise ToolError(f"Background compile requires 1–{_MAX_FILES} source files.")
    total = 0
    names = set()
    for file in files:
        name = file["name"]
        if len(name.encode("utf-8")) > 240:
            raise ToolError("Source path exceeds 240 bytes.")
        SketchFile(name=name, content=file["content"])
        if any(part in {"", ".", ".."} for part in name.split("/")) or name.casefold() in names:
            raise ToolError("Source paths must be unique and cannot contain empty or dot segments.")
        names.add(name.casefold())
        total += len(file["content"].encode("utf-8"))
        if total > _MAX_SOURCE_BYTES:
            raise ToolError("Background compile source exceeds 256 KB.")
    if kind in _LINUX_PI:
        python_files = [{'name': f['name'], 'content': f['content']}
                        for f in files if f['name'].endswith('.py')]
        if not python_files:
            raise ToolError("Linux Pi syntax check requires at least one .py file.")
        return None, kind, python_files
    if kind in {"raspberry-pi-pico", "pi-pico-w"}:
        if any(f['name'].lower().endswith('.py') for f in files):
            raise ToolError("Pico Arduino compilation cannot verify Python files; MicroPython requires the live editor.")
        if not any(f['name'].endswith('.ino') for f in files):
            raise ToolError("Pico Arduino compilation requires a .ino sketch.")
    # The live editor sends only the selected board's manifest. Never substitute
    # another board's project-level manifest in a multi-board workspace.
    libraries = board.get("libraries") if boards else workspace.get("libraries")
    if libraries is not None and (not isinstance(libraries, list) or len(libraries) > 64 or any(
        not isinstance(lib, str) or len(lib) > 240 or any(ord(ch) < 32 for ch in lib) for lib in libraries
    )):
        raise ToolError("Invalid or oversized board library manifest.")
    options = board.get('boardOptions') if esp else None
    if options is not None:
        if not isinstance(options, dict) or len(options) > 16:
            raise ToolError("Invalid ESP32 board options.")
        options = {k: v for k, v in options.items() if k in _ESP_OPTIONS}
        if any(type(v) not in (str, int, bool) or isinstance(v, str) and len(v) > 32 for v in options.values()):
            raise ToolError("Invalid ESP32 build option value.")
    if esp and board.get('spiffsFiles'):
        raise ToolError("SPIFFS uploads are not supported in background board builds; use the live editor.")
    fqbn = _ESP_FQBN[kind] if esp else _FQBN[kind]
    return (CompileRequest(files=files, board_fqbn=fqbn, board_kind=kind,
                           board_options=options, language=mode, initiated_by="agent", libraries=libraries), kind, files)


async def compile_snapshot(workspace: dict, arguments: str, owner_id: str) -> dict:
    try:
        request, kind, files = _request(workspace, arguments)
    except ToolError as exc:
        return {"ok": False, "error": str(exc)}
    except (ValueError, TypeError, KeyError, RecursionError):
        return {"ok": False, "error": "Invalid compile arguments, source file paths, or board settings."}
    if request is None:
        return await _check_python(kind, files)
    if kind in {"raspberry-pi-pico", "pi-pico-w"} and not await _pico_core_ready():
        return {"ok": False, "error": "Pico compile requires an already-installed RP2040 core; background jobs cannot install one. Use the live editor or ask an administrator."}
    response, error = await _build(request, owner_id)
    return error if error is not None else _build_result(request, response)


async def _build(request, owner_id):
    try:
        response = await compile_for_user(request, owner_id)
    except (HTTPException, ValidationError):
        return None, {"ok": False, "error": "The compiler route is unavailable or rejected this build; check the compiler configuration and sketch."}
    except Exception:
        log.exception("Background assistant compiler failed")
        return None, {"ok": False, "error": "The server compiler is unavailable."}
    if not hasattr(response, "success"):
        if getattr(response, 'status_code', None) == 402:
            return None, {"ok": False, "error": "The server refused this build: active ESP32 compile access is required."}
        return None, {"ok": False, "error": "The server's compile policy refused this build."}
    return response, None


def _build_result(request, response):
    diagnostics = {
        key: text[-_MAX_DIAGNOSTIC:]
        for key in ("stdout", "stderr", "error")
        if (text := getattr(response, key, None))
    }
    data = {"board": request.board_kind, **diagnostics}
    if not response.success and response.error_kind:
        data["error_kind"] = response.error_kind
    if request.board_kind in {"raspberry-pi-pico", "pi-pico-w"}:
        data["check"] = "Arduino firmware compile only; no simulation was run and firmware is not returned."
    return {"ok": response.success, "data": data}


async def simulate_snapshot(workspace: dict, arguments: str, owner_id: str, abort: asyncio.Event) -> dict:
    """Compile the exact current sketch, then run one finite UART observation."""
    if not dedicated_worker.get() or not esp32_uart_enabled():
        return {"ok": False, "error": "The dedicated ESP32 UART simulation is not enabled on this worker."}
    try:
        args = json.loads(arguments)
        if not isinstance(args, dict) or set(args) - {'seconds'}:
            raise ToolError('Simulation accepts only an optional seconds argument.')
        seconds = args.get('seconds', 5)
        if type(seconds) is not int or not 1 <= seconds <= 10:
            raise ToolError('Simulation duration must be an integer from 1 to 10 seconds.')
        request, kind, _ = _request(workspace, '{}')
        if kind not in _SIM_KINDS or request is None:
            raise ToolError('Background UART simulation currently supports the classic ESP32 DevKit only.')
    except ToolError as exc:
        return {"ok": False, "error": str(exc)}
    except (ValueError, TypeError, KeyError, RecursionError):
        return {"ok": False, "error": "Invalid simulation arguments or workspace."}
    if abort.is_set():
        return {"ok": False, "error": "Background simulation was cancelled."}
    from app.ai.server_simulation import simulate_firmware

    response, error = await _build(request, owner_id)
    if error is not None:
        return error
    if not response.success:
        return _build_result(request, response)
    if response.binary_type != 'bin' or not response.binary_content:
        return {"ok": False, "error": "The compiler did not return a merged flash binary. No simulation ran."}
    if abort.is_set():
        return {"ok": False, "error": "Background simulation was cancelled."}
    simulation = asyncio.create_task(simulate_firmware('esp32', response.binary_content, seconds))
    del response
    cancelled = asyncio.create_task(abort.wait())
    try:
        await asyncio.wait({simulation, cancelled}, return_when=asyncio.FIRST_COMPLETED)
        if abort.is_set():
            return {"ok": False, "error": "Background simulation was cancelled."}
        return await simulation
    finally:
        for task in (simulation, cancelled):
            if not task.done():
                task.cancel()
        await asyncio.gather(simulation, cancelled, return_exceptions=True)


def list_snapshot_libraries(workspace: dict, arguments: str) -> dict:
    try:
        if json.loads(arguments) != {}:
            raise ToolError('List libraries takes no arguments.')
        boards = _array(workspace, 'boards_json')
        board = _find(boards, workspace.get('active_board_id'), 'Active board') if boards else workspace
        libs = board.get('libraries')
        if libs is not None and (not isinstance(libs, list) or len(libs) > 64 or any(
            not isinstance(lib, str) or len(lib) > 240 or any(ord(ch) < 32 for ch in lib) for lib in libs
        )):
            raise ToolError('Invalid or oversized board library manifest.')
        return {'ok': True, 'data': {'declared': libs, 'note': 'These are project declarations, not proof that the compiler has resolved or installed each library.'}}
    except ToolError as exc:
        return {'ok': False, 'error': str(exc)}
    except (ValueError, TypeError, KeyError, RecursionError):
        return {'ok': False, 'error': 'Invalid board library manifest.'}


def install_snapshot_library(workspace: dict, arguments: str, owner_id: str) -> dict:
    return plan_snapshot_library_install(workspace, arguments, owner_id, _FQBN)


def search_snapshot_libraries(arguments: str) -> dict:
    if not dedicated_worker.get():
        return {"ok": False, "error": "Background library search requires the dedicated board worker."}
    try:
        args = json.loads(arguments)
        if not isinstance(args, dict) or set(args) != {'query'} or not isinstance(args['query'], str):
            raise ValueError
        query = args['query'].strip()
        if not 1 <= len(query) <= 80 or any(ord(ch) < 32 for ch in query):
            raise ValueError
    except (ValueError, RecursionError):
        return {"ok": False, "error": "Provide a library search query of 1 to 80 characters."}
    if offline_library_install_enabled():
        return search_vetted_libraries(query)
    from app.services import library_index
    try:
        libraries = library_index.load_compact()
        if libraries is None:
            return {"ok": False, "error": "The compact Arduino catalogue is not installed on this worker."}
        found = library_index.search(libraries, query, limit=12)
        result = [{
            'name': str(lib['name'])[:120],
            'latest_version': str((lib.get('latest') or {}).get('version', ''))[:40],
            'summary': str(lib.get('sentence') or '')[:160],
        } for lib in found]
    except (KeyError, OSError, TypeError, ValueError):
        return {"ok": False, "error": "The compact Arduino catalogue could not be read."}
    return {"ok": True, "data": {'matches': result, 'note': 'Catalogue entries are not installed or verified against the selected board.'}}


async def _check_python(kind: str, files: list) -> dict:
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            sys.executable, '-I', '-S', '-c', _PYTHON_CHECK,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)
        output, _ = await asyncio.wait_for(
            process.communicate(json.dumps(files, ensure_ascii=True).encode()), timeout=5)
        if process.returncode != 0 or len(output) > 100_000:
            raise ValueError("syntax checker failed")
        errors = json.loads(output)
        if not isinstance(errors, list):
            raise ValueError("invalid syntax checker result")
        return {'ok': not errors, 'data': {
            'board': kind, 'check': 'Host CPython syntax compilation only; not Pi execution or simulation. Imports and runtime are not verified; guest Python version may differ.',
            'files_checked': [f['name'] for f in files], 'errors': errors}}
    except (OSError, ValueError, asyncio.TimeoutError):
        return {'ok': False, 'error': 'The bounded host Python syntax checker was unavailable or timed out; no Pi simulation was run.'}
    finally:
        if process is not None and process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()


async def _pico_core_ready() -> bool:
    # Query fresh rather than using the service's substring-matched cache. This
    # is only a preflight; the compile service independently enforces no install.
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            arduino_cli.cli_path, 'core', 'list',
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        async def read_listing():
            output = bytearray()
            while True:
                chunk = await process.stdout.read(65536)
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > _CORE_LIST_MAX_BYTES:
                    return None
            await process.wait()
            return output

        output = await asyncio.wait_for(read_listing(), timeout=_CORE_PREFLIGHT_TIMEOUT)
        if output is None or process.returncode != 0:
            return False
        return any(line.split() and line.split()[0] == b'rp2040:rp2040'
                   for line in output.splitlines())
    except (OSError, asyncio.TimeoutError):
        return False
    finally:
        if process is not None and process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
