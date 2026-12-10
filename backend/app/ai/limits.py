"""Size caps for assistant requests. Every cap protects the per-token bill.

The assistant runs at most 700 model round-trips per user message, and every
round-trip appends about three messages (assistant + one tool message per
tool call). MAX_MESSAGES must therefore sit well above a single long turn, or
the backend refuses the turn the client is still running.
"""

MAX_MESSAGES = 12_000
MAX_MESSAGE_CHARS = 60_000
# Tool results include a JSON envelope with escaped newlines and may therefore
# be longer than the underlying component reference. Keep this separately
# bounded, with headroom for catalogue growth; user text remains at 60k.
MAX_TOOL_MESSAGE_CHARS = 120_000
# Per-request guard. The client trims the transcript (see `trim_history` in
# AssistantPanel.tsx) so a long session never reaches this: it is a backstop
# against a malformed client, not the normal ceiling.
MAX_TOTAL_CHARS = 2_000_000
MAX_CONTEXT_CHARS = 120_000
# Whole request body, images included. Four images at MAX_IMAGE_CHARS each
# fit with room for the text.
MAX_BODY_BYTES = 24_000_000
MAX_TOOL_CALLS_PER_TURN = 16
# Images ride as base64 data URLs. The browser shrinks them before sending
# (longest side 1568 px, JPEG), so this cap is a backstop for a malformed client.
MAX_IMAGES_PER_REQUEST = 4
MAX_IMAGE_CHARS = 5_500_000
