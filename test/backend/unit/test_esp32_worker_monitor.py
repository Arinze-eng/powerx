"""
The per-worker CPU and memory watch (app.services.esp32_worker_monitor).

The monitor takes its reader and clock as parameters, so these tests feed it
fixed readings and check the arithmetic, the memory ceiling and the pid
bookkeeping without starting a worker or touching /proc.
"""
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', '..', 'backend'))

from app.services import esp32_worker_monitor as mon  # noqa: E402


MB = 1024 * 1024


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class Readings:
    """reader(pid) -> the next reading queued for that pid, or None (gone)."""

    def __init__(self):
        self.queue: dict[int, list] = {}

    def push(self, pid, cpu_seconds, rss_bytes):
        self.queue.setdefault(pid, []).append((cpu_seconds, rss_bytes))

    def __call__(self, pid):
        items = self.queue.get(pid)
        if not items:
            return None
        return items.pop(0)


class MonitorMath(unittest.TestCase):

    def setUp(self):
        self.clock = FakeClock()
        self.readings = Readings()
        self.live: list[tuple[str, int]] = []
        self.over: list[tuple[str, int]] = []
        self.monitor = mon.WorkerMonitor(
            live=lambda: list(self.live),
            on_over_limit=lambda cid, rss: self.over.append((cid, rss)),
            max_rss_bytes=0,
            reader=self.readings,
            clock=self.clock,
        )

    def test_first_sample_has_no_cpu_share_yet(self):
        self.live = [('a', 10)]
        self.readings.push(10, 5.0, 300 * MB)
        self.monitor.sample()
        self.assertEqual(self.monitor.usage['a'], {'cpu_percent': 0.0, 'rss_mb': 300.0})

    def test_cpu_percent_is_the_share_of_one_core_over_the_interval(self):
        self.live = [('a', 10)]
        self.readings.push(10, 5.0, 300 * MB)
        self.monitor.sample()
        self.clock.now = 2.0
        self.readings.push(10, 6.0, 300 * MB)  # one CPU-second in two wall seconds
        self.monitor.sample()
        self.assertEqual(self.monitor.usage['a']['cpu_percent'], 50.0)

    def test_a_worker_pinning_a_core_reads_as_one_hundred(self):
        self.live = [('a', 10)]
        self.readings.push(10, 0.0, 10 * MB)
        self.monitor.sample()
        self.clock.now = 5.0
        self.readings.push(10, 5.0, 10 * MB)
        self.monitor.sample()
        self.assertEqual(self.monitor.usage['a']['cpu_percent'], 100.0)

    def test_a_reload_under_the_same_client_does_not_inherit_the_old_pid_cpu(self):
        # The new process has a fresh cpu counter; a delta against the old one
        # would come out negative.
        self.live = [('a', 10)]
        self.readings.push(10, 50.0, 10 * MB)
        self.monitor.sample()
        self.clock.now = 5.0
        self.live = [('a', 11)]
        self.readings.push(11, 0.2, 10 * MB)
        self.monitor.sample()
        self.assertEqual(self.monitor.usage['a']['cpu_percent'], 0.0)

    def test_a_worker_that_is_gone_drops_out_of_the_usage(self):
        self.live = [('a', 10)]
        self.readings.push(10, 1.0, 10 * MB)
        self.monitor.sample()
        self.assertIn('a', self.monitor.usage)
        self.live = []
        self.monitor.sample()
        self.assertNotIn('a', self.monitor.usage)
        self.assertEqual(self.monitor.usage, {})

    def test_a_reading_that_fails_mid_sample_is_skipped(self):
        self.live = [('a', 10)]  # no reading queued: reader returns None
        self.monitor.sample()
        self.assertEqual(self.monitor.usage, {})


class MemoryCeiling(unittest.TestCase):

    def _monitor(self, max_mb, over):
        readings = Readings()
        live = [('a', 10)]
        m = mon.WorkerMonitor(
            live=lambda: list(live),
            on_over_limit=lambda cid, rss: over.append((cid, rss)),
            max_rss_bytes=max_mb * MB,
            reader=readings,
            clock=FakeClock(),
        )
        return m, readings

    def test_a_worker_over_the_ceiling_is_reported(self):
        over = []
        m, r = self._monitor(400, over)
        r.push(10, 1.0, 512 * MB)
        m.sample()
        self.assertEqual(over, [('a', 512 * MB)])

    def test_a_worker_at_or_under_the_ceiling_is_left_alone(self):
        over = []
        m, r = self._monitor(400, over)
        r.push(10, 1.0, 400 * MB)
        r.push(10, 1.0, 300 * MB)
        m.sample()
        m.sample()
        self.assertEqual(over, [])

    def test_zero_means_no_ceiling(self):
        over = []
        m, r = self._monitor(0, over)
        r.push(10, 1.0, 4096 * MB)
        m.sample()
        self.assertEqual(over, [])


class SamplingSupport(unittest.TestCase):

    def test_start_is_a_no_op_without_proc(self):
        m = mon.WorkerMonitor(live=lambda: [], on_over_limit=lambda c, r: None)
        with patch.object(mon, 'sampling_supported', return_value=False):
            m.start()
        self.assertIsNone(m._thread)

    @unittest.skipUnless(sys.platform.startswith('linux'), 'needs /proc')
    def test_read_usage_reads_this_process(self):
        got = mon.read_usage(os.getpid())
        self.assertIsNotNone(got)
        cpu_seconds, rss = got
        self.assertGreaterEqual(cpu_seconds, 0.0)
        self.assertGreater(rss, MB)  # a Python interpreter is well over a megabyte

    @unittest.skipUnless(sys.platform.startswith('linux'), 'needs /proc')
    def test_read_usage_of_a_missing_pid_is_none(self):
        self.assertIsNone(mon.read_usage(2 ** 22 + 12345))


if __name__ == '__main__':
    unittest.main()
