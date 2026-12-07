"""Size caps for assistant requests. Every cap protects the per-token bill."""

MAX_MESSAGES = 80
MAX_MESSAGE_CHARS = 60_000
MAX_TOTAL_CHARS = 300_000
MAX_CONTEXT_CHARS = 120_000
MAX_BODY_BYTES = 800_000
MAX_TOOL_CALLS_PER_TURN = 16
