"""Bound old oversized wiring audits without pretending partial results are complete."""
from __future__ import annotations

import json
import logging
from typing import Any

log = logging.getLogger(__name__)

SECTIONS = ('blockers', 'warnings', 'power_path_gaps', 'invalid_endpoints',
            'duplicate_wires', 'multi_wired_pins', 'unconnected_parts', 'parts', 'boards')


def compact_legacy_audit(content: str) -> str | None:
    try:
        original = json.loads(content)
    except (TypeError, ValueError):
        return None
    if not isinstance(original, dict):
        return None
    wrapped = isinstance(original.get('data'), dict)
    audit = original['data'] if wrapped else original
    if not isinstance(audit.get('summary'), dict) or not isinstance(audit.get('complete'), bool):
        return None
    # Preserve summary/complete exactly; list entries are kept whole, in order.
    output: dict[str, Any] = {'summary': audit['summary'], 'complete': audit['complete'],
        'note': 'Historical audit is paginated due to size. Re-run audit_wiring with section and offset to inspect every entry.',
        'pagination': {}}
    budget = 40_000
    for name in SECTIONS:
        values = audit.get(name)
        if not isinstance(values, list):
            continue
        entries = []
        for item in values[:20]:
            size = len(json.dumps(item, ensure_ascii=False)) + 1
            if size > budget:
                break
            entries.append(item)
            budget -= size
        output[name] = entries
        output['pagination'][name] = {'offset': 0, 'total': len(values), 'returned': len(entries),
            'next_offset': len(entries) if entries and len(entries) < len(values) else None,
            'oversized_item': bool(values and not entries)}
    result = {**original, 'data': output} if wrapped else output
    encoded = json.dumps(result, ensure_ascii=False, separators=(',', ':'))
    return encoded if len(encoded) <= 60_000 else None


def compact_legacy_audits(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Only compact a large, matched audit result; don't alter the user's saved transcript."""
    pending: set[str] = set()
    result = []
    for message in messages:
        if message.get('role') == 'assistant':
            for call in message.get('tool_calls') or []:
                fn = call.get('function') if isinstance(call, dict) else None
                if isinstance(fn, dict) and fn.get('name') == 'audit_wiring' and isinstance(call.get('id'), str):
                    pending.add(call['id'])
        content = message.get('content')
        if message.get('role') == 'tool' and message.get('tool_call_id') in pending and isinstance(content, str) and len(content) > 100_000:
            compacted = compact_legacy_audit(content)
            if compacted is not None:
                log.warning('assistant_audit_compacted role=tool chars=%d compact_chars=%d', len(content), len(compacted))
                message = {**message, 'content': compacted}
        result.append(message)
    return result


def split_large_assistant_text(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep complete assistant text, with calls on the last chunk only.

    Never split or shorten a user's input or a tool message. OpenAI-compatible
    transcripts accept consecutive same-role messages. The saved history and
    displayed answer remain untouched; only the next model request is chunked.
    """
    result = []
    for item in messages:
        text = item.get('content')
        if item.get('role') != 'assistant' or not isinstance(text, str) or len(text) <= 60_000:
            result.append(item)
            continue
        log.warning('assistant_reply_split role=assistant chars=%d', len(text))
        chunks = [text[i:i + 30_000] for i in range(0, len(text), 30_000)]
        result.extend({'role': 'assistant', 'content': chunk} for chunk in chunks[:-1])
        result.append({**item, 'content': chunks[-1]})
    return result
