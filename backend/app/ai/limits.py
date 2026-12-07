"""Size caps for assistant requests. Every cap protects the per-token bill.

The assistant runs at most 700 model round-trips per user message, and every
round-trip appends about three messages (assistant + one tool message per
tool call). MAX_MESSAGES must therefore sit well above a single long turn, or
the backend refuses the turn the client is still running.
"""

MAX_MESSAGES = 12_000
MAX_MESSAGE_CHARS = 60_000
# Per-request guard. The client trims the transcript (see `trim_history` in
# AssistantPanel.tsx) so a long session never reaches this: it is a backstop
# against a malformed client, not the normal ceiling.
MAX_TOTAL_CHARS = 2_000_000
MAX_CONTEXT_CHARS = 120_000
MAX_BODY_BYTES = 8_000_000
MAX_TOOL_CALLS_PER_TURN = 16
