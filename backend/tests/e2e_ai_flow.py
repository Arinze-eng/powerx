"""End-to-end: admin config -> test model -> assistant agent loop with tools.

Runs a real uvicorn instance of app.main against a stub OpenAI-compatible
upstream, and drives it exactly as the browser does:

  1. admin login
  2. create endpoint + key
  3. save model
  4. POST /api/admin/test      (the new "Test model" button)
  5. POST /api/assistant/complete in draw mode -> model asks for add_component
  6. send the tool result back -> model finishes

No browser, no network: this proves the server side of the loop works.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time

import httpx
import uvicorn
from fastapi import FastAPI, Request

UPSTREAM_PORT = 8899
APP_PORT = 8898

# ── stub upstream ──────────────────────────────────────────────────────────

upstream = FastAPI()
CALLS: list[dict] = []


@upstream.post("/v1/chat/completions")
async def chat(request: Request):
    body = await request.json()
    CALLS.append({"auth": request.headers.get("authorization", ""), "body": body})
    msgs = body["messages"]
    tool_msgs = [m for m in msgs if m.get("role") == "tool"]
    asked_rounds = len(tool_msgs)

    # "long" scenario: keep asking for a tool for LONG_ROUNDS then finish.
    # Selected by the user text so it never hijacks the other scenarios.
    is_long = any(m.get("role") == "user" and "keep reading serial" in (m.get("content") or "") for m in msgs)
    if body.get("tools") and is_long and asked_rounds < LONG_ROUNDS:
        message = {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": f"call_{asked_rounds}",
                    "type": "function",
                    "function": {"name": "read_serial", "arguments": "{}"},
                }
            ],
        }
        finish = "tool_calls"
    elif body.get("tools") and not tool_msgs:
        message = {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {
                        "name": "add_component",
                        "arguments": json.dumps({"type": "led", "x": 120, "y": 80}),
                    },
                }
            ],
        }
        finish = "tool_calls"
    else:
        message = {"role": "assistant", "content": "Placed the LED on the canvas."}
        finish = "stop"
    return {"choices": [{"message": message, "finish_reason": finish}]}


LONG_ROUNDS = 60  # > the old 12-round cap, small enough to run quickly


def serve(app, port):
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="error")


def wait_for(url, timeout=40):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if httpx.get(url, timeout=1).status_code < 500:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.2)
    raise RuntimeError(f"{url} never came up")


def main() -> int:
    data_dir = os.path.join(os.path.dirname(__file__), "e2e-data")
    os.makedirs(data_dir, exist_ok=True)
    os.environ["DATA_DIR"] = data_dir
    os.environ["ADMIN_PASSWORD"] = "e2e-password"

    sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
    from app.main import app as real_app

    threading.Thread(target=serve, args=(upstream, UPSTREAM_PORT), daemon=True).start()
    threading.Thread(target=serve, args=(real_app, APP_PORT), daemon=True).start()
    wait_for(f"http://127.0.0.1:{UPSTREAM_PORT}/docs")
    wait_for(f"http://127.0.0.1:{APP_PORT}/health")

    base = f"http://127.0.0.1:{APP_PORT}"
    ok = True

    def check(label, cond, extra=""):
        nonlocal ok
        print(("  PASS  " if cond else "  FAIL  ") + label + (f"  [{extra}]" if extra else ""))
        ok = ok and bool(cond)

    print("\n1. admin login")
    r = httpx.post(f"{base}/api/admin/login", json={"password": "e2e-password"})
    check("login 200", r.status_code == 200, str(r.status_code))
    h = {"Authorization": f"Bearer {r.json()['token']}"}

    print("\n2. configure endpoint + key")
    r = httpx.post(
        f"{base}/api/admin/endpoints",
        json={"name": "stub", "base_url": f"http://127.0.0.1:{UPSTREAM_PORT}/v1"},
        headers=h,
    )
    check("endpoint created", r.status_code == 200)
    ep_id = r.json()["endpoints"][0]["id"]
    r = httpx.post(
        f"{base}/api/admin/endpoints/{ep_id}/keys",
        json={"key": "sk-e2e-secret-1234", "label": "e2e"},
        headers=h,
    )
    check("key created", r.status_code == 200)
    check("secret never echoed", "e2e-secret" not in r.text)

    print("\n3. save settings")
    r = httpx.put(
        f"{base}/api/admin/settings",
        json={"model": "stub-model", "rate_limit_per_minute": 100},
        headers=h,
    )
    check("model saved", r.json()["settings"]["model"] == "stub-model")

    print("\n4. test model (new endpoint)")
    r = httpx.post(f"{base}/api/admin/test", json={}, headers=h)
    body = r.json()
    check("test ok", body.get("ok") is True, json.dumps(body)[:160])
    check("reply present", "Placed the LED" in (body.get("reply") or ""), body.get("reply", ""))
    check("latency reported", isinstance(body.get("latency_ms"), int))
    check("model reported", body.get("model") == "stub-model")

    print("\n5. test model with custom prompt")
    r = httpx.post(f"{base}/api/admin/test", json={"prompt": "Blink an LED"}, headers=h)
    check("custom prompt reached upstream", CALLS[-1]["body"]["messages"][0]["content"] == "Blink an LED")

    print("\n6. assistant in draw mode -> tool call -> tool result")
    ctx = {
        "project": {
            "files": [{"path": "sketch.ino", "content": "void setup(){} void loop(){}"}],
            "components": [],
            "wires": [],
            "boards": [{"id": "uno1", "kind": "arduino-uno", "fqbn": "arduino:avr:uno", "language": "arduino"}],
        }
    }
    r = httpx.post(
        f"{base}/api/assistant/complete",
        json={"mode": "draw", "messages": [{"role": "user", "content": "draw an led"}], "context": ctx},
        timeout=30,
    )
    check("draw 200", r.status_code == 200, r.text[:160])
    msg = r.json()["message"]
    calls = msg.get("tool_calls") or []
    check("model asked for a tool", len(calls) == 1 and calls[0]["function"]["name"] == "add_component")
    sent_tools = {t["function"]["name"] for t in CALLS[-1]["body"]["tools"]}
    check("no compile tool in draw mode", "compile" not in sent_tools, str(sorted(sent_tools)))
    check("system prompt mentions drawing", "Draw the requested circuit" in CALLS[-1]["body"]["messages"][0]["content"])

    print("\n7. second round carries the tool result")
    r = httpx.post(
        f"{base}/api/assistant/complete",
        json={
            "mode": "draw",
            "messages": [
                {"role": "user", "content": "draw an led"},
                {"role": "assistant", "content": None, "tool_calls": calls},
                {"role": "tool", "tool_call_id": "call_1", "content": json.dumps({"id": "c1", "type": "led"})},
            ],
            "context": ctx,
        },
        timeout=30,
    )
    check("round 2 200", r.status_code == 200, r.text[:160])
    check("model finished with text", "Placed the LED" in (r.json()["message"].get("content") or ""))
    wire = CALLS[-1]["body"]["messages"]
    check("tool message forwarded", any(m.get("role") == "tool" and m.get("tool_call_id") == "call_1" for m in wire))

    print("\n8. act mode still exposes build tools")
    httpx.post(
        f"{base}/api/assistant/complete",
        json={"mode": "act", "messages": [{"role": "user", "content": "go"}], "context": ctx},
        timeout=30,
    )
    act_tools = {t["function"]["name"] for t in CALLS[-1]["body"]["tools"]}
    check("compile in act", "compile" in act_tools, str(sorted(act_tools)))
    check("write_serial in act", "write_serial" in act_tools)

    print("\n9. suggest mode has no tools")
    httpx.post(
        f"{base}/api/assistant/complete",
        json={"mode": "suggest", "messages": [{"role": "user", "content": "hi"}], "context": ctx},
        timeout=30,
    )
    check("no tools key in suggest", "tools" not in CALLS[-1]["body"])

    print(f"\n10. long turn runs {LONG_ROUNDS} rounds (old cap was 12)")
    history = [{"role": "user", "content": "keep reading serial"}]
    rounds = 0
    for _ in range(120):  # well past the old 12 and past LONG_ROUNDS
        r = httpx.post(
            f"{base}/api/assistant/complete",
            json={"mode": "act", "messages": history, "context": ctx},
            timeout=60,
        )
        if r.status_code != 200:
            check(f"round {rounds} accepted", False, f"HTTP {r.status_code} {r.text[:120]}")
            break
        reply = r.json()["message"]
        calls = reply.get("tool_calls") or []
        if not calls:
            check("long turn reached the finish line", True)
            break
        history.append({"role": "assistant", "content": reply.get("content"), "tool_calls": calls})
        for c in calls:
            history.append({"role": "tool", "tool_call_id": c["id"], "content": '{"serial":"..."}'})
        rounds += 1
    check(f"ran {rounds} rounds (> old cap of 12)", rounds > 12, f"rounds={rounds}")
    check("transcript grew but stayed accepted", len(history) > 100, f"messages={len(history)}")

    print("\n" + ("ALL CHECKS PASSED" if ok else "SOME CHECKS FAILED"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())