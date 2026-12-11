"""Optional remote board tools. This does not change who runs the AI loop."""
from __future__ import annotations

from contextvars import ContextVar
import os

# Set only by the dedicated worker entry point, never by an HTTP request.
dedicated_worker: ContextVar[bool] = ContextVar('powerx_dedicated_board_worker', default=False)


def external_tools_enabled() -> bool:
    mode = os.environ.get('POWERX_AI_BOARD_TOOLS', '').strip().lower() or 'embedded'
    if mode not in {'embedded', 'external'}:
        raise RuntimeError('POWERX_AI_BOARD_TOOLS must be external or embedded')
    return mode == 'external'


def esp32_uart_enabled() -> bool:
    return external_tools_enabled() and os.environ.get('POWERX_AI_ESP32_UART', '').strip() == '1'
