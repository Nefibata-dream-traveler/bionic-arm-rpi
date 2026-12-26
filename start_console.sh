#!/bin/bash
# Default: simulated control. Use --hardware only after the wiring is checked.
set -euo pipefail
APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ARM_PYTHON="$APP_DIR/.venv/bin/python"
ARM_STATE="${XDG_CACHE_HOME:-$HOME/.cache}/robot-arm-rpi"
ARM_PROFILE="${XDG_DATA_HOME:-$HOME/.local/share}/robot-arm-rpi/chromium"
ARM_URL=http://127.0.0.1:8080
ARM_EXPECT_DRY=true
ARM_SERVER_ARGS=(--dry-run)
if [[ ${1:-} == --hardware ]]; then
    ARM_EXPECT_DRY=false
    ARM_SERVER_ARGS=()
elif [[ $# -gt 0 ]]; then
    echo 'Usage: bash start_console.sh [--hardware]'
    exit 1
fi
if [[ ! -x "$ARM_PYTHON" ]]; then
    echo 'Install application dependencies first; .venv/bin/python was not found.'
    exit 1
fi
if ! command -v chromium >/dev/null; then
    echo 'Chromium was not found. Install it before launching the console.'
    exit 1
fi
mkdir -p "$ARM_STATE" "$ARM_PROFILE"
chmod 700 "$ARM_STATE" "$ARM_PROFILE"
exec 9>"$ARM_STATE/launcher.lock"
if ! flock -n 9; then
    echo 'A console launch is already in progress.'
    exit 0
fi

probe() {
    "$ARM_PYTHON" - "$ARM_EXPECT_DRY" <<'PY'
import json, sys, urllib.request
try:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open('http://127.0.0.1:8080/healthz', timeout=1) as response:
        data = json.load(response)
    if data.get('service') != 'robot-arm-rpi':
        sys.exit(2)
    sys.exit(0 if data.get('dry_run') == (sys.argv[1] == 'true') else 3)
except Exception:
    sys.exit(2)
PY
}
if probe; then
    echo 'Reusing the running controller service.'
else
    probe_status=$?
    if [[ $probe_status == 3 ]]; then
        echo 'The running service uses a different hardware/simulation mode. Stop it before changing modes.'
        exit 1
    fi
    if "$ARM_PYTHON" - <<'PY'
import socket, sys
with socket.socket() as sock:
    sys.exit(0 if sock.connect_ex(('127.0.0.1', 8080)) == 0 else 1)
PY
    then
        echo 'Port 8080 is occupied by another service or an older controller. Stop that service first.'
        exit 1
    fi
    nohup "$ARM_PYTHON" "$APP_DIR/server.py" "${ARM_SERVER_ARGS[@]}" \
        >"$ARM_STATE/server.log" 2>&1 </dev/null 9>&- &
    echo "$!" >"$ARM_STATE/server.pid"
    service_ready=false
    for attempt in {1..50}; do
        if probe; then service_ready=true; break; fi
        sleep 0.2
    done
    if [[ $service_ready != true ]]; then
        echo "Controller startup failed. Log: $ARM_STATE/server.log"
        tail -n 15 "$ARM_STATE/server.log"
        exit 1
    fi
fi
# Keep one dedicated browser profile so every launch uses the camera workaround.
if pgrep -u "$(id -u)" -f -- "--user-data-dir=$ARM_PROFILE" >/dev/null; then
    echo 'The console browser is already running. Switch to its existing window.'
    exit 0
fi
nohup chromium --user-data-dir="$ARM_PROFILE" \
    --disable-features=WebRtcPipeWireCamera --no-first-run "$ARM_URL" \
    >"$ARM_STATE/browser.log" 2>&1 </dev/null 9>&- &
echo "Console: $ARM_URL"
echo "Logs: $ARM_STATE"
