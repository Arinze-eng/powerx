#!/bin/bash
set -e

# Auto-generate SECRET_KEY if not provided so the app boots out-of-the-box
# without requiring the user to create backend/.env first. Persists in the
# data volume so JWTs survive container restarts.
if [ -z "$SECRET_KEY" ]; then
    SECRET_FILE="${DATA_DIR:-/app/data}/.secret_key"
    mkdir -p "$(dirname "$SECRET_FILE")"
    if [ ! -f "$SECRET_FILE" ]; then
        echo "🔑 No SECRET_KEY provided — generating one (saved to $SECRET_FILE)"
        head -c 48 /dev/urandom | base64 | tr -d '\n' > "$SECRET_FILE"
    fi
    export SECRET_KEY="$(cat "$SECRET_FILE")"
fi

# Ensure arduino-cli config and board manager URLs are set up
if [ ! -f /root/.arduino15/arduino-cli.yaml ]; then
    echo "📦 Initializing arduino-cli config..."
    arduino-cli config init 2>/dev/null || true
    arduino-cli config add board_manager.additional_urls \
        https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json 2>/dev/null || true
    arduino-cli config add board_manager.additional_urls \
        https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json 2>/dev/null || true
    # ATTinyCore (Spence Konde) — needed for ATtiny85 FQBNs.
    # Without this URL `core install ATTinyCore:avr` fails with
    #   "Platform 'ATTinyCore:avr' not found: platform not installed".
    # See https://github.com/SpenceKonde/ATTinyCore
    arduino-cli config add board_manager.additional_urls \
        http://drazzy.com/package_drazzy.com_index.json 2>/dev/null || true
    # STM32duino (STMicroelectronics:stm32) — needed for STM32 Blue/Black Pill
    # FQBNs. Without this URL `core install STMicroelectronics:stm32` fails with
    #   "Platform 'STMicroelectronics:stm32' not found: platform not installed".
    # Registered only where STM32 can actually run: STM32 emulation is a paid
    # feature of velxio.dev and Velxio Desktop, and the self-hosted image has no
    # libqemu-arm, so the ~350 MB toolchain would only ever be downloaded to
    # compile sketches nothing can execute. See install_cores below.
    if [ "${ENABLE_PRO:-}" = "true" ] || [ "${VELXIO_INSTALL_STM32:-}" = "1" ]; then
        arduino-cli config add board_manager.additional_urls \
            https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json 2>/dev/null || true
    fi
fi

# Seed board-manager indexes vendored into the image (issue #254).
# A /root/.arduino15 volume created by an older image can lack an index
# file that the config references; arduino-cli then fails instance init
# outright, which breaks EVERY compile — not just the boards from that
# index. A stale index is harmless, a missing one is fatal, so copy any
# vendored index the volume does not already have. `core update-index`
# below still refreshes whatever is reachable.
if [ -d /opt/arduino15-seed ]; then
    for seed in /opt/arduino15-seed/package_*.json; do
        [ -f "$seed" ] || continue
        dest="/root/.arduino15/$(basename "$seed")"
        if [ ! -f "$dest" ]; then
            echo "Seeding board index $(basename "$seed") (missing from volume)"
            cp "$seed" "$dest"
        fi
    done
fi

# ESP32 compilation uses ESP-IDF 5.5.4 + arduino-esp32 3.3.10 (the velxio.dev
# pair). Sourcing its environment is local and fast, so it stays synchronous.
if [ -f /opt/esp-idf/export.sh ]; then
    echo "🔧 Sourcing ESP-IDF environment..."
    . /opt/esp-idf/export.sh || true
    echo "✅ ESP-IDF $(cat /opt/esp-idf/version.txt 2>/dev/null || echo 'unknown') ready"
fi

# Core downloads (arduino-cli cores from the internet, hundreds of MB) are
# NOT done before the server starts. On a fresh container they took minutes,
# and nothing listened on port 80 until they finished, so the platform's
# health check failed and the deploy never went live. They now run in the
# background after nginx is up; a sketch compiled before its core lands gets
# a normal compile error and succeeds once the install completes.
install_cores() {
    # Northflank replaces containers on deploy. If /root/.arduino15 is not a
    # persistent volume, setup will still be needed on a fresh container; with
    # a persistent volume, avoid downloading and unpacking the same cores and
    # indexes on every restart.
    local core_list
    core_list="$(arduino-cli core list 2>/dev/null || true)"
    has_core() {
        awk -v id="$1" -v version="${2:-}" \
            '$1 == id && $2 != "No" && (version == "" || $2 == version) { found=1 } END { exit !found }' \
            <<< "$core_list"
    }

    local need_avr=false need_rp2040=false need_attiny=false need_stm32=false need_esp32=false
    has_core arduino:avr || need_avr=true
    has_core rp2040:rp2040 || need_rp2040=true
    has_core ATTinyCore:avr 1.4.1 || need_attiny=true

    if [ "${ENABLE_PRO:-}" = "true" ] || [ "${VELXIO_INSTALL_STM32:-}" = "1" ]; then
        has_core STMicroelectronics:stm32 || need_stm32=true
    fi

    # ESP-IDF is the ESP32 compiler. arduino-cli's ESP32 core is only the
    # fallback for images where ESP-IDF is absent.
    if [ ! -f /opt/esp-idf/export.sh ]; then
        if ! has_core esp32:esp32 3.3.9; then
            need_esp32=true
        fi
    fi

    if [ "$need_avr" = false ] && [ "$need_rp2040" = false ] \
        && [ "$need_attiny" = false ] && [ "$need_stm32" = false ] \
        && [ "$need_esp32" = false ]; then
        echo "✅ Required Arduino cores already installed; skipping index refresh"
        return 0
    fi

    arduino-cli core update-index 2>/dev/null || true
    if [ "$need_avr" = true ]; then
        arduino-cli core install arduino:avr 2>/dev/null || true
    fi
    if [ "$need_rp2040" = true ]; then
        arduino-cli core install rp2040:rp2040 2>/dev/null || true
    fi
    if [ "$need_attiny" = true ]; then
        arduino-cli core install ATTinyCore:avr@1.4.1 2>/dev/null || true
    fi
    # STM32 (STMicroelectronics:stm32) is paid-only (velxio.dev + Velxio Desktop),
    # and the OSS image cannot emulate it at all, so its toolchain (xpack gcc
    # 271 MiB + core + SVD, ~350 MiB from GitHub releases) is not pulled here.
    # The pro image sets ENABLE_PRO=true; a self-hoster who really wants the
    # compiler can opt in with VELXIO_INSTALL_STM32=1 (compile only, no run).
    if [ "$need_stm32" = true ]; then
        arduino-cli core install STMicroelectronics:stm32 2>/dev/null || true
    fi

    if [ "$need_esp32" = true ]; then
        echo "⚠️  ESP-IDF not found — falling back to arduino-cli for ESP32"
        # 3.3.9 is the newest 3.x version in the board index; the image uses
        # ESP-IDF 5.5.4 + arduino-esp32 3.3.10 whenever available.
        arduino-cli core install esp32:esp32@3.3.9 2>/dev/null || true
    fi
    echo "✅ Arduino cores install pass finished"
}

# Start FastAPI backend in the background on port 8001
echo "🚀 Starting Velxio Backend..."
uvicorn app.main:app --host 127.0.0.1 --port 8001 &
UVICORN_PID=$!

# Do not let the container appear ready just because Nginx opened port 80.
# Northflank's readiness probe checks /health through Nginx, so keep the
# listener closed until FastAPI (including lifespan startup hooks) is healthy.
wait_for_backend() {
    local timeout="${BACKEND_STARTUP_TIMEOUT_SECONDS:-600}"
    if ! [[ "$timeout" =~ ^[0-9]+$ ]] || [ "$timeout" -lt 1 ]; then
        echo "❌ BACKEND_STARTUP_TIMEOUT_SECONDS must be a positive integer"
        return 1
    fi

    local elapsed=0
    while [ "$elapsed" -lt "$timeout" ]; do
        if curl --fail --silent --max-time 2 --output /dev/null \
            http://127.0.0.1:8001/health; then
            echo "✅ Backend readiness check passed after ${elapsed}s"
            return 0
        fi
        if ! kill -0 "$UVICORN_PID" 2>/dev/null; then
            echo "❌ Backend exited before becoming healthy"
            return 1
        fi
        if [ $((elapsed % 30)) -eq 0 ]; then
            echo "⏳ Waiting for backend readiness (${elapsed}s/${timeout}s)..."
        fi
        sleep 2
        elapsed=$((elapsed + 2))
    done

    echo "❌ Backend did not become healthy within ${timeout}s"
    return 1
}

if ! wait_for_backend; then
    kill "$UVICORN_PID" 2>/dev/null || true
    wait "$UVICORN_PID" 2>/dev/null || true
    exit 1
fi

# Start Nginx in the background (not exec — we need to monitor both)
echo "🌐 Starting Nginx Web Server on port 80..."
nginx -g "daemon off;" &
NGINX_PID=$!

# Core installs run after the server is listening (see install_cores above).
install_cores &

# Exit as soon as either process dies so Docker can restart the container.
# wait -n requires bash 4.3+ (standard on Debian Bullseye / Ubuntu 20.04+).
wait -n $UVICORN_PID $NGINX_PID
EXIT_CODE=$?

echo "⚠️  A process exited (code $EXIT_CODE) — shutting down container"
kill $UVICORN_PID $NGINX_PID 2>/dev/null || true
wait $UVICORN_PID $NGINX_PID 2>/dev/null || true
exit $EXIT_CODE
