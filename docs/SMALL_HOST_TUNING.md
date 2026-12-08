# Running Velxio on a small host

If the container is pinned at 100% CPU and memory climbs to ~500 MB the moment
someone opens an ESP32 project, the host is smaller than the defaults assume.
This is a configuration problem, not a bug: every default is sized for a
multi-core machine, and nothing in the codebase asks *how much CPU this
container was actually given*.

## Why it spikes

Two independent causes.

**1. Compile burst.** `app/services/espidf_compiler.py` passes no `-j` to
ninja unless told to, so ninja picks `nproc + 2`. `nproc` reports the *node's*
core count, not the container's share. On a 0.2-vCPU container that is a thread
storm fighting over a fraction of a core.

**2. QEMU worker.** Each running ESP32 is a separate Python process
(`app/services/esp32_worker.py`) that loads `libqemu-xtensa` and runs
`qemu_main_loop()` on a dedicated thread. That thread spins for as long as the
board runs — it is *supposed* to hold a core. The admission cap in
`app/services/esp32_qemu_access.py` defaults to `max(2, os.cpu_count())`, so on
a small host two workers are admitted onto a fraction of one core.

## The settings

Apply as service environment variables (no image rebuild required):

| Variable | Value | Effect |
| --- | --- | --- |
| `VELXIO_NINJA_JOBS` | `1` | One compile thread instead of `nproc+2`. |
| `VELXIO_NINJA_LOAD_LIMIT` | `0.8` | ninja `-l`: pause when 1-min load passes this. |
| `VELXIO_HEAVY_BUILD_SLOTS` | `1` | One ESP-IDF / antlr build at a time. |
| `VELXIO_LIGHT_BUILD_SLOTS` | `1` | One arduino-cli build at a time. |
| `VELXIO_ESP32_QEMU_MAX_INSTANCES` | `1` | One ESP32 worker; the rest get `esp32_qemu_busy`. |
| `VELXIO_ESP32_WORKER_MAX_RSS_MB` | `400` | Stop a worker past 400 MB (default `0` = off). |
| `VELXIO_ESP32_MONITOR_INTERVAL_S` | `2` | Enforce the ceiling before the OOM killer does. |
| `IDF_CCACHE_ENABLE` | `1` | ccache hits across rebuilds. |
| `VELXIO_PERSISTENT_BUILD_DIR` | `1` | Warm ninja cache: ~5-7 min rebuild → ~5-30 s. |

`docker-compose.yml` already carries this set; `small-host.env` is the same
list as a flat file for platform env-var import.

## What to expect afterwards

- A build shows **one** busy thread in `top`, not thirty.
- Each `esp32_worker` process shows ~100% of one *core* — correct and expected.
- A second simultaneous ESP32 user receives
  *"All the ESP32 simulators on this server are busy right now."* That is the
  designed behaviour on a single-worker host, not an error.
- Compiles are slower in wall-clock terms. That is the trade: the box stays
  responsive instead of thrashing.

## The honest floor

These settings make a **1 GB / 0.5–1 vCPU** host serve cleanly. They make a
**512 MB** host *fail politely* rather than die, but they cannot make it work:

- one ESP32 worker is ~300–400 MB resident
- uvicorn + nginx add ~120 MB
- that is already past 512 MB before a build starts

If the container is limited to 512 MB, the worker ceiling plus
`VELXIO_ESP32_QEMU_MAX_INSTANCES=1` will keep the process alive, but an ESP32
session will often be stopped by the RSS guard. Raise the plan, or keep ESP32
projects off that instance and let it serve AVR/RP2040 boards (which run in the
browser and cost the server nothing).

## Verifying

```sh
top -b -n1 | head -15                 # one build => ~1 busy thread
ps -o pid,pcpu,rss,cmd -C python      # esp32_worker: ~100% of one core
curl -fsS localhost/health
```

## What these do NOT fix

They do not make a fractional-core host run a QEMU worker at real time. One
worker wants one core; at 0.2 vCPU a session runs at roughly a fifth of real
speed no matter how it is configured. The guards exist so that slowness stays
*predictable and bounded* instead of taking the whole service down.
## Firmware cache (no env var needed, on by default)

`VELXIO_FW_CACHE_MB` (default 64, `0` disables) sizes a cache of successful
builds keyed on the source files, board FQBN, board options, library scope,
owner, the hardware flag, the arduino-cli version and a per-instance generation
that bumps whenever a core is installed.

A repeat of the same sketch therefore skips arduino-cli entirely — which matters
more than any thread cap, because it removes the compile instead of slowing it
down. On a teaching site where most builds are small edits of the same few
sketches, hit rates are high; a single change to any input misses correctly.

Only successful builds are stored, entries are written atomically, and a torn
write is treated as a miss rather than served, so a cache fault cannot boot the
wrong firmware. The cache lives under `$DATA_DIR/fw-cache`.
