"""Bounded offline checks; these do not run or simulate a board."""
from __future__ import annotations

import asyncio
import json
import logging
import sys

from fastapi import HTTPException
from pydantic import ValidationError

from app.ai.snapshot_tools import ToolError, _active_files, _array, _find
from app.api.routes.compile import CompileRequest, SketchFile, arduino_cli, compile_for_user

log = logging.getLogger(__name__)
# Server-owned mappings: neither model arguments nor arbitrary snapshot FQBNs
# can start an ESP-IDF build, install a new core, or add compiler flags.
_FQBN = {
    "arduino-uno": "arduino:avr:uno",
    "arduino-nano": "arduino:avr:nano:cpu=atmega328",
    "arduino-mega": "arduino:avr:mega",
    "attiny85": "ATTinyCore:avr:attinyx5:chip=85,clock=16pll",
    "raspberry-pi-pico": "rp2040:rp2040:rpipico",
    "pi-pico-w": "rp2040:rp2040:rpipicow",
}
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
    if not isinstance(kind, str) or (kind not in _FQBN and kind not in _LINUX_PI):
        raise ToolError("Background checks support Uno, Nano, Mega, ATtiny85, Pico/Pico W Arduino and Linux Pi Python only. Use the live editor for other targets.")
    # Linux Pi boards currently serialize languageMode="arduino" in the UI,
    # even though their editor files and runtime are Python.
    if mode != "arduino" and not (kind in _LINUX_PI and mode == "python"):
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
    return (CompileRequest(files=files, board_fqbn=_FQBN[kind], board_kind=kind,
                           language="arduino", initiated_by="agent", libraries=libraries), kind, files)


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
    try:
        response = await compile_for_user(request, owner_id)
    except (HTTPException, ValidationError):
        return {"ok": False, "error": "The server could not complete the compile. Check the sketch or use the live editor."}
    except Exception:
        log.exception("Background assistant compiler failed")
        return {"ok": False, "error": "The server compiler is unavailable."}
    if not hasattr(response, "success"):
        return {"ok": False, "error": "The server's compile policy refused this build."}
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
