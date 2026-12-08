"""
CPU and memory of the esp32_worker subprocesses.

Each ESP32 board is one worker process (esp32_lib_manager). A worker that
keeps a host core busy is the cost of a board, so the server samples every
live worker's CPU share and resident memory and shows them in the worker's
status. An optional ceiling (VELXIO_ESP32_WORKER_MAX_RSS_MB, 0 = off) stops a
worker that grows past it, so one board cannot take the machine's memory.

The figures come from /proc, which only Linux has. Elsewhere (the Windows
desktop build) sampling is off and the status simply carries no numbers.
Nothing here throttles a worker's CPU: the guest's clock runs on host time
for most sketches, so a host-side CPU cap would change the firmware's timing.
"""

import logging
import os
import sys
import threading
import time
from typing import Callable, Iterable, Optional

logger = logging.getLogger(__name__)

_CLK_TCK = os.sysconf('SC_CLK_TCK') if hasattr(os, 'sysconf') else 100
_PAGE_SIZE = os.sysconf('SC_PAGE_SIZE') if hasattr(os, 'sysconf') else 4096


def read_usage(pid: int) -> Optional[tuple[float, int]]:
    """(cpu seconds used, resident bytes) for a process, or None when /proc
    is absent or the process has gone."""
    try:
        with open(f'/proc/{pid}/stat', 'rb') as f:
            stat = f.read()
        # The command name sits in parentheses and may hold spaces, so the
        # fields are counted from the last ')'. After it, field 3 (state) is
        # index 0: utime (field 14) is index 11 and stime (field 15) is 12.
        fields = stat[stat.rindex(b')') + 2:].split()
        cpu_seconds = (int(fields[11]) + int(fields[12])) / _CLK_TCK
        with open(f'/proc/{pid}/statm', 'rb') as f:
            resident_pages = int(f.read().split()[1])
    except (OSError, ValueError, IndexError):
        return None
    return cpu_seconds, resident_pages * _PAGE_SIZE


def sampling_supported() -> bool:
    return sys.platform.startswith('linux') and os.path.isdir('/proc/self')


class WorkerMonitor:
    """Samples the live workers every `interval_s` seconds on a daemon thread.

    `live` returns (client_id, pid) for every worker that should be sampled.
    `on_over_limit(client_id, rss_bytes)` is called once per sample that finds
    a worker above `max_rss_bytes`; the owner decides what stopping means.
    """

    def __init__(self,
                 live: Callable[[], Iterable[tuple[str, int]]],
                 on_over_limit: Callable[[str, int], None],
                 interval_s: float = 5.0,
                 max_rss_bytes: int = 0,
                 reader: Callable[[int], Optional[tuple[float, int]]] = read_usage,
                 clock: Callable[[], float] = time.monotonic):
        self._live = live
        self._on_over_limit = on_over_limit
        self.interval_s = interval_s
        self.max_rss_bytes = max_rss_bytes
        self._reader = reader
        self._clock = clock
        # client_id -> latest {'cpu_percent', 'rss_mb'}; read by get_status
        self.usage: dict[str, dict] = {}
        # (client_id, pid) -> (cpu_seconds, clock time) of the previous sample.
        # Keyed by pid too: a reload starts a new process under the same client.
        self._last: dict[tuple[str, int], tuple[float, float]] = {}
        self._thread: Optional[threading.Thread] = None
        self._thread_lock = threading.Lock()

    def start(self) -> None:
        """Start the sampling thread once. A no-op where /proc is missing."""
        if not sampling_supported():
            return
        with self._thread_lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(
                target=self._run, name='esp32-worker-monitor', daemon=True)
            self._thread.start()

    def _run(self) -> None:
        while True:
            time.sleep(self.interval_s)
            try:
                self.sample()
            except Exception:
                logger.exception('esp32 worker monitor sample failed')

    def sample(self) -> None:
        now = self._clock()
        seen: set[tuple[str, int]] = set()
        for client_id, pid in list(self._live()):
            got = self._reader(pid)
            if got is None:
                continue
            cpu_seconds, rss = got
            key = (client_id, pid)
            seen.add(key)
            cpu_percent = 0.0
            prev = self._last.get(key)
            if prev is not None and now > prev[1]:
                cpu_percent = 100.0 * (cpu_seconds - prev[0]) / (now - prev[1])
            self._last[key] = (cpu_seconds, now)
            self.usage[client_id] = {
                'cpu_percent': round(max(cpu_percent, 0.0), 1),
                'rss_mb': round(rss / (1024 * 1024), 1),
            }
            logger.debug('[%s] esp32 worker pid %d: cpu %.1f%%, rss %.1f MB',
                         client_id, pid, cpu_percent, rss / (1024 * 1024))
            if self.max_rss_bytes and rss > self.max_rss_bytes:
                self._on_over_limit(client_id, rss)

        # Workers that are gone: forget their samples.
        for key in [k for k in self._last if k not in seen]:
            del self._last[key]
        live_clients = {c for c, _ in seen}
        for client_id in [c for c in self.usage if c not in live_clients]:
            del self.usage[client_id]
