"""Pluggable context sources for the assistant.

The client sends `context` as {source_name: payload}. Each registered source
turns its payload into prompt text. Unknown source names are ignored, so a
client can send a source before the server knows how to render it.

To add a source (docs, datasheets, a second project, ...):

    register_context_source("datasheets", render_datasheets)

where `render_datasheets(payload) -> str`. Keep renderers pure and bounded:
the assistant is billed per token, and every renderer must cap its own output.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from app.ai.limits import MAX_CONTEXT_CHARS

Renderer = Callable[[Any], str]

_sources: dict[str, tuple[str, Renderer]] = {}


def register_context_source(name: str, renderer: Renderer, title: str | None = None) -> None:
    _sources[name] = (title or name.replace("_", " ").title(), renderer)


def registered_sources() -> list[str]:
    return sorted(_sources)


def render_context(context: dict[str, Any]) -> str:
    sections: list[str] = []
    for name, payload in context.items():
        entry = _sources.get(name)
        if entry is None or payload is None:
            continue
        title, renderer = entry
        try:
            text = renderer(payload).strip()
        except Exception:  # noqa: BLE001 - a bad payload must not break the chat
            continue
        if text:
            sections.append(f"## {title}\n{text}")
    out = "\n\n".join(sections)
    if len(out) > MAX_CONTEXT_CHARS:
        out = out[:MAX_CONTEXT_CHARS] + "\n…(context truncated)"
    return out


# ── project source ─────────────────────────────────────────────────────────

_FILE_CHAR_CAP = 20_000
_FILES_TOTAL_CAP = 80_000
_SERIAL_CAP = 2_000
_PARTS_CAP = 200
_WIRES_CAP = 400


def _s(value: Any, limit: int = 200) -> str:
    text = "" if value is None else str(value)
    return text if len(text) <= limit else text[:limit] + "…"


def _endpoint(ep: Any) -> str:
    if isinstance(ep, dict):
        return f"{_s(ep.get('componentId'), 80)}.{_s(ep.get('pinName'), 40)}"
    return _s(ep, 120)


def render_project(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ""
    lines: list[str] = []

    boards = payload.get("boards") or []
    if boards:
        lines.append("Boards:")
        for b in boards[:20]:
            if isinstance(b, dict):
                lines.append(
                    f"- {_s(b.get('id'), 80)} kind={_s(b.get('kind'), 60)} "
                    f"fqbn={_s(b.get('fqbn'), 80)} language={_s(b.get('language'), 20)}"
                )
    active = payload.get("activeFile")
    if active:
        lines.append(f"Active file: {_s(active, 200)}")

    sim = payload.get("simulation")
    if isinstance(sim, dict):
        lines.append(f"Simulation running: {'yes' if sim.get('running') else 'no'}")
    last = payload.get("lastCompile")
    if isinstance(last, dict):
        status = "succeeded" if last.get("success") else "failed"
        lines.append(f"Last compile {status}.")
        if last.get("errors"):
            lines.append("Compile errors:")
            for err in list(last["errors"])[:20]:
                lines.append(f"- {_s(err, 400)}")

    parts = payload.get("components") or []
    if parts:
        lines.append(f"Parts ({len(parts)}):")
        for c in parts[:_PARTS_CAP]:
            if not isinstance(c, dict):
                continue
            props = c.get("properties") or {}
            prop_text = ", ".join(f"{_s(k, 40)}={_s(v, 60)}" for k, v in list(props.items())[:12]) if isinstance(props, dict) else ""
            lines.append(
                f"- id={_s(c.get('id'), 100)} type={_s(c.get('type'), 80)} "
                f"x={_s(c.get('x'), 12)} y={_s(c.get('y'), 12)}"
                + (f" props[{prop_text}]" if prop_text else "")
            )

    wires = payload.get("wires") or []
    if wires:
        lines.append(f"Wires ({len(wires)}):")
        for w in wires[:_WIRES_CAP]:
            if not isinstance(w, dict):
                continue
            lines.append(
                f"- id={_s(w.get('id'), 100)} {_endpoint(w.get('from'))} -> {_endpoint(w.get('to'))}"
            )

    files = payload.get("files") or []
    if files:
        lines.append(f"Files ({len(files)}):")
        budget = _FILES_TOTAL_CAP
        for f in files:
            if not isinstance(f, dict):
                continue
            path = _s(f.get("path"), 200)
            content = str(f.get("content") or "")
            if budget <= 0:
                lines.append(f"### {path}\n(omitted: context budget used up; use read_file)")
                continue
            cap = min(_FILE_CHAR_CAP, budget)
            clipped = content if len(content) <= cap else content[:cap] + "\n…(truncated; use read_file)"
            budget -= min(len(content), cap)
            lines.append(f"### {path}\n```\n{clipped}\n```")

    serial = payload.get("serial")
    if isinstance(serial, str) and serial:
        lines.append("Serial output (latest):\n```\n" + serial[-_SERIAL_CAP:] + "\n```")

    return "\n".join(lines)


register_context_source("project", render_project, title="Current project")
