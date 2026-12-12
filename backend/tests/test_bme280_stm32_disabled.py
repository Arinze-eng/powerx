"""Exercise initial and live STM32 registration through the real worker."""
import base64
import json
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize('initial_addr,live_addr', [(0x76, 0x77), (0x77, 0x76)])
def test_stm32_bme280_never_acknowledges_without_wire_routing(initial_addr, live_addr):
    # Mock just the native QEMU library; the worker's actual callback,
    # initialization and command loop still execute in a subprocess.
    harness = r'''
import ctypes, importlib.util, sys
class Function:
    def __init__(self, fn): self.fn = fn
    def __call__(self, *args): return self.fn(*args)
class Library:
    def __init__(self):
        self.callbacks = None
        self.qemu_picsimlab_register_callbacks = Function(self.register)
        self.qemu_picsimlab_set_pin = Function(lambda *args: self.probe('live'))
        self.qemu_init = Function(lambda *args: self.probe('initial'))
        self.qemu_main_loop = Function(lambda: None)
    def register(self, pointer): self.callbacks = pointer._obj
    def probe(self, stage):
        for bus in (0, 1):
            for addr in (0x76, 0x77):
                result = self.callbacks.picsimlab_i2c_event(bus, addr, 1)
                print(f'PROBE {stage} {bus} {addr} {result}', file=sys.stderr, flush=True)
        return 0
lib = Library()
ctypes.CDLL = lambda path: lib
spec = importlib.util.spec_from_file_location('worker', sys.argv[1])
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
worker.main()
'''
    worker = Path(__file__).resolve().parents[1] / 'app/services/stm32_worker.py'
    records = [
        {'lib_path': 'mock', 'firmware_b64': base64.b64encode(b'fake').decode(),
         'sensors': [{'sensor_type': 'bme280', 'addr': initial_addr, 'pin': 42}]},
        {'cmd': 'sensor_attach', 'sensor_type': 'bme280', 'addr': live_addr, 'pin': 43},
        {'cmd': 'sensor_update', 'pin': 43, 'humidity': 80},
        {'cmd': 'set_pin', 'pin': 1, 'value': 1},
        {'cmd': 'stop'},
    ]
    proc = subprocess.Popen([sys.executable, '-c', harness, str(worker)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, bufsize=1)
    try:
        # Wait for boot before sending commands so readline() doesn't buffer
        # commands before the worker duplicates stdin's file descriptor.
        proc.stdin.write(json.dumps(records[0]) + '\n')
        proc.stdin.flush()
        assert json.loads(proc.stdout.readline())['event'] == 'booted'
        _, stderr = proc.communicate(''.join(json.dumps(x) + '\n' for x in records[1:]), timeout=15)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
    assert proc.returncode == 0, stderr
    probes = [line for line in stderr.splitlines() if line.startswith('PROBE ')]
    assert len(probes) == 8, stderr
    assert all(line.endswith(' 1') for line in probes), probes  # NACK both addresses, both buses
    assert 'BME280 disabled on STM32' in stderr
