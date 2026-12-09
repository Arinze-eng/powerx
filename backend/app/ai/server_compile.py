"""Verify a light Arduino sketch during a durable assistant job, without a browser."""
from __future__ import annotations

import json
import logging

from fastapi import HTTPException
from pydantic import ValidationError

from app.ai.snapshot_tools import ToolError, _active_files, _array, _find
from app.api.routes.compile import CompileRequest, compile_for_user

log = logging.getLogger(__name__)
# Server-owned mappings: neither model arguments nor arbitrary snapshot FQBNs
# can start an ESP-IDF build, install a new core, or add compiler flags.
_FQBN = {
    "arduino-uno": "arduino:avr:uno",
    "arduino-nano": "arduino:avr:nano:cpu=atmega328",
    "arduino-mega": "arduino:avr:mega",
}
_MAX_FILES = 64
_MAX_SOURCE_BYTES = 256_000
_MAX_DIAGNOSTIC = 4_000


def _request(workspace: dict, arguments: str) -> CompileRequest:
    if json.loads(arguments) != {}:
        raise ToolError("Compile takes no arguments.")
    boards = _array(workspace, "boards_json")
    board = _find(boards, workspace.get("active_board_id"), "Active board") if boards else {}
    kind = board.get("boardKind", workspace.get("board_type", "arduino-uno"))
    if not isinstance(kind, str) or kind not in _FQBN or board.get("languageMode", "arduino") != "arduino":
        raise ToolError("Background compile checks support Arduino Uno, Nano (ATmega328), and Mega sketches only. Use the live editor for other targets.")
    files = _active_files(workspace, boards)
    if not files or len(files) > _MAX_FILES:
        raise ToolError(f"Background compile requires 1–{_MAX_FILES} source files.")
    total = 0
    names = set()
    for file in files:
        name = file["name"]
        if any(part in {"", ".", ".."} for part in name.split("/")) or name.casefold() in names:
            raise ToolError("Source paths must be unique and cannot contain empty or dot segments.")
        names.add(name.casefold())
        total += len(file["content"].encode("utf-8"))
        if total > _MAX_SOURCE_BYTES:
            raise ToolError("Background compile source exceeds 256 KB.")
    libraries = board.get("libraries", workspace.get("libraries"))
    return CompileRequest(files=files, board_fqbn=_FQBN[kind], board_kind=kind,
                          language="arduino", initiated_by="agent", libraries=libraries)


async def compile_snapshot(workspace: dict, arguments: str, owner_id: str) -> dict:
    try:
        request = _request(workspace, arguments)
    except ToolError as exc:
        return {"ok": False, "error": str(exc)}
    except (ValueError, TypeError, KeyError, RecursionError):
        return {"ok": False, "error": "Invalid compile arguments, source file paths, or board settings."}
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
    return {"ok": response.success, "data": {"board": request.board_kind, **diagnostics}}
