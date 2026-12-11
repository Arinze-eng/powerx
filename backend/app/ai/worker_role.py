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


def external_assistant_enabled() -> bool:
    """Deployment choice, not the admin's Browser/Server execution setting."""
    mode = os.environ.get('POWERX_AI_JOB_RUNNER', '').strip().lower() or 'embedded'
    if mode not in {'embedded', 'external'}:
        raise RuntimeError('POWERX_AI_JOB_RUNNER must be external or embedded')
    if mode == 'external' and not external_tools_enabled():
        raise RuntimeError('POWERX_AI_JOB_RUNNER=external requires POWERX_AI_BOARD_TOOLS=external')
    return mode == 'external'


def offline_arduino_enabled() -> bool:
    return external_tools_enabled() and bool(os.environ.get('POWERX_AI_ARDUINO_LIBRARY_CATALOGUE', '').strip())


def offline_micropython_enabled() -> bool:
    return external_tools_enabled() and bool(os.environ.get('POWERX_AI_MPY_CATALOGUE', '').strip())


def offline_library_install_enabled() -> bool:
    return offline_arduino_enabled() or offline_micropython_enabled()


def avr_session_enabled() -> bool:
    return external_tools_enabled() and os.environ.get('POWERX_AI_AVR_SESSION', '').strip() == '1'


def saved_uno_cosim_enabled() -> bool:
    return avr_session_enabled() and os.environ.get('POWERX_AI_SAVED_UNO_COSIM', '').strip() == '1'


SAVED_UNO_OPERATIONS = frozenset({'start_simulation', 'stop_simulation', 'read_serial', 'write_serial', 'control_button'})


ANALOG_SPEC_KEY = '_assistant_analog_spec'
ANALOG_SNAPSHOT_OPERATIONS = frozenset({'electrical_check', 'probe_voltage', 'inspect_waveform', 'set_spec'})


def analog_snapshot_enabled() -> bool:
    return external_tools_enabled() and os.environ.get('POWERX_AI_ANALOG_SNAPSHOT', '').strip() == '1'


def resistive_cosim_enabled() -> bool:
    return analog_snapshot_enabled() and os.environ.get('POWERX_AI_UNO_RESISTIVE_COSIM', '').strip() == '1'
