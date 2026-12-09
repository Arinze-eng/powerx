"""Export completed server-task results without coupling completion to history availability.

The outbox row is retained after export as a durable tombstone, so deletion of
an exported history item can never cause it to be recreated on a retry.
"""
from __future__ import annotations

import copy
import json
from typing import Any

from app.simulation_history import service as history

MAX_MESSAGES = 300
MAX_HISTORY_BYTES = 450_000


def _json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _utf8_prefix(text: str, limit: int) -> str:
    return text.encode("utf-8")[:max(0, limit)].decode("utf-8", "ignore")


def _history(messages: list[Any]) -> list[dict]:
    """Keep recent chat messages, redacting image parts and bounding all fields.

    Unlike the browser's character budget, this is a strict UTF-8 byte budget,
    including tool-call and reasoning fields. The most recent message is kept,
    truncated if necessary, even when a provider returns an unusually long reply.
    """
    result: list[dict] = []
    used = 2  # brackets; commas are counted below
    for raw in reversed(messages):
        if not isinstance(raw, dict) or raw.get("role") not in ("user", "assistant", "tool"):
            continue
        msg = {k: copy.deepcopy(raw[k]) for k in ("role", "content", "tool_calls", "tool_call_id", "reasoning") if k in raw}
        content = msg.get("content")
        if isinstance(content, list):
            msg["content"] = [
                {"type": "text", "text": p.get("text", "") if isinstance(p.get("text"), str) else ""}
                if isinstance(p, dict) and p.get("type") == "text"
                else {"type": "text", "text": "[image attached]"}
                for p in content
            ]
        size = len(_json_bytes(msg)) + 1
        if used + size > MAX_HISTORY_BYTES:
            if result:
                break
            # Preserve the visible final answer. Omit potentially huge metadata;
            # JSON escaping can multiply the length, so shrink until it fits.
            # Preserve text from multimodal content even when oversized
            # reasoning/tool metadata caused this message to exceed the budget.
            if isinstance(content, str):
                text = content
            elif isinstance(content, list):
                text = '\n'.join(p.get('text', '') if p.get('type') == 'text' else '[image attached]'
                                 for p in content if isinstance(p, dict))
            else:
                text = ''
            text = _utf8_prefix(text, MAX_HISTORY_BYTES // 2)
            msg = {"role": raw["role"], "content": text + "\n[Message truncated for history]"}
            while len(_json_bytes(msg)) + used + 1 > MAX_HISTORY_BYTES:
                text = text[:len(text) // 2]
                msg["content"] = text + "\n[Message truncated for history]"
            size = len(_json_bytes(msg)) + 1
        result.insert(0, msg)
        used += size
        if len(result) >= MAX_MESSAGES:
            break
    # The size/count cutoff can land inside a tool exchange. Never restore an
    # orphaned tool response; when possible start at a complete user turn just
    # like browser-side request trimming. Retain a lone final answer if no user
    # message fits so the result is still visible.
    while result and result[0].get('role') == 'tool':
        result.pop(0)
    first_user = next((i for i, msg in enumerate(result) if msg.get('role') == 'user'), None)
    if first_user is not None and first_user > 0:
        result = result[first_user:]
    return result


def _validate_snapshot(workspace: dict[str, Any]) -> None:
    """Reject malformed results before the permissive history restore UI sees them."""
    def file_ok(value: Any) -> bool:
        return isinstance(value, dict) and isinstance(value.get('name'), str) and isinstance(value.get('content'), str)
    files = workspace.get('files')
    groups = workspace.get('file_groups')
    if files is not None and (not isinstance(files, list) or not all(file_ok(f) for f in files)):
        raise ValueError('Invalid snapshot files')
    if not isinstance(groups, list) or not all(isinstance(g, dict) and isinstance(g.get('groupId'), str)
            and isinstance(g.get('files'), list) and all(file_ok(f) for f in g['files']) for g in groups):
        raise ValueError('Invalid snapshot file groups')
    if workspace.get('active_board_id') is not None and not isinstance(workspace['active_board_id'], str):
        raise ValueError('Invalid active board')
    if workspace.get('code') is not None and not isinstance(workspace['code'], str):
        raise ValueError('Invalid snapshot code')
    for key in ('boards_json', 'components_json', 'wires_json'):
        value = workspace.get(key)
        if not isinstance(value, str):
            raise ValueError('Invalid snapshot collection')
        items = json.loads(value)
        if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
            raise ValueError('Invalid snapshot collection')
        for item in items:
            if not isinstance(item.get('id'), str):
                raise ValueError('Invalid snapshot item')
            if key == 'boards_json' and not isinstance(item.get('boardKind'), str):
                raise ValueError('Invalid snapshot board')
            if key == 'wires_json':
                for end in ('start', 'end'):
                    endpoint = item.get(end)
                    if not isinstance(endpoint, dict) or not isinstance(endpoint.get('componentId'), str) or not isinstance(endpoint.get('pinName'), str):
                        raise ValueError('Invalid snapshot wire')


def make_entry(workspace: Any, messages: Any) -> tuple[str, str, str]:
    if isinstance(workspace, str):
        workspace = json.loads(workspace)
    if isinstance(messages, str):
        messages = json.loads(messages)
    if not isinstance(workspace, dict) or not isinstance(messages, list):
        raise ValueError("Invalid completed job state")
    _validate_snapshot(workspace)
    snapshot = copy.deepcopy(workspace)
    snapshot["ai_history"] = _history(messages)
    # The label explicitly distinguishes an assistant result from a run.
    source_name = workspace.get("name")
    source_name = source_name.strip() if isinstance(source_name, str) else ""
    name = "Server task result (not a simulation)" + (" — " + source_name[:75] if source_name else "")
    board = workspace.get("board_type")
    board = board.strip()[:80] if isinstance(board, str) else ""
    board = board or "boardless"
    return name, board, history.encode_snapshot(snapshot)


async def export_one(pool) -> bool:
    # Do not require the shared history table for terminal job commits. A failed
    # schema setup or export leaves the obligation intact for a later retry.
    await history.ensure_schema()
    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow("""SELECT o.job_id, o.owner_id, o.history_id,
                    j.workspace, j.messages FROM powerx_ai_history_outbox o
                JOIN powerx_ai_jobs j ON j.id=o.job_id AND j.owner_id=o.owner_id
                WHERE o.processed_at IS NULL AND j.status='completed'
                  AND (o.retry_after IS NULL OR o.retry_after <= now())
                ORDER BY o.created_at, o.job_id FOR UPDATE OF o SKIP LOCKED LIMIT 1""")
            if not row:
                return False
            # Existing shared tables are not migrated here. Do not create new
            # account data in a history table that cannot honor account deletion.
            cascade = await conn.fetchval("""SELECT EXISTS (
                SELECT 1 FROM pg_constraint c
                JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attname='user_id'
                JOIN pg_attribute u ON u.attrelid=c.confrelid AND u.attname='id'
                WHERE c.conrelid=to_regclass('simulation_history')
                  AND c.confrelid=to_regclass('users') AND c.contype='f'
                  AND c.confdeltype='c' AND c.convalidated
                  AND c.conkey=ARRAY[a.attnum]::smallint[]
                  AND c.confkey=ARRAY[u.attnum]::smallint[]
            )""")
            if not cascade:
                raise RuntimeError("simulation_history lacks a validated user deletion cascade")
            try:
                name, board, snapshot = make_entry(row["workspace"], row["messages"])
            except (ValueError, TypeError, RecursionError, UnicodeError):
                # One malformed or oversized result must not starve every later
                # user's history. Keep it pending and retry after a cooldown.
                await conn.execute("UPDATE powerx_ai_history_outbox SET retry_after=now()+interval '1 minute' WHERE job_id=$1", row["job_id"])
                return False
            await conn.execute("""INSERT INTO simulation_history(id, user_id, name, board_type, snapshot)
                VALUES($1::uuid, $2::uuid, $3, $4, $5::jsonb)
                """, row["history_id"], row["owner_id"], name, board, snapshot)
            await conn.execute("UPDATE powerx_ai_history_outbox SET processed_at=now() WHERE job_id=$1", row["job_id"])
    return True
