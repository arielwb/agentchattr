#!/usr/bin/env sh
# agentchattr for OpenCode sessions: start | stop | restart | status | open
# The server runs in the background on 127.0.0.1; its log and PID live in ./data.
cd "$(dirname "$0")/.." || exit 1
umask 077  # history, uploads, tokens and the log (which shows the session token) stay owner-only

PORT=8300
PID_FILE="data/server.pid"
LOG_FILE="data/server.log"

running_pid() {
    [ -f "$PID_FILE" ] || return 1
    pid=$(cat "$PID_FILE")
    # A stale PID file may name a reused PID: only trust it if that process is our server.
    case "$(ps -p "$pid" -o command= 2>/dev/null)" in
        *.venv/bin/python\ run.py*) ;;
        *) return 1 ;;
    esac
    # ...started from this checkout, not another copy of agentchattr.
    [ "$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')" = "$(pwd -P)" ] && echo "$pid"
}

ensure_venv() {
    [ -x ".venv/bin/python" ] && return 0
    echo "Creating .venv (Python 3.11+)..."
    if command -v uv >/dev/null 2>&1; then
        uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt
    else
        python3 -m venv .venv && .venv/bin/python -m pip install -q -r requirements.txt
    fi || { echo "Error: could not set up .venv"; exit 1; }
}

start() {
    if pid=$(running_pid); then
        echo "agentchattr already running (PID $pid): http://127.0.0.1:$PORT"
        return 0
    fi
    if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
        echo "Error: port $PORT is in use by another process."
        exit 1
    fi
    ensure_venv
    mkdir -p data
    nohup .venv/bin/python run.py >"$LOG_FILE" 2>&1 &
    echo $! >"$PID_FILE"
    i=0
    while [ "$i" -lt 40 ]; do
        if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
            echo "agentchattr running (PID $(cat "$PID_FILE")): http://127.0.0.1:$PORT"
            return 0
        fi
        running_pid >/dev/null || break
        sleep 0.25
        i=$((i + 1))
    done
    echo "Error: agentchattr did not start. See $LOG_FILE"
    exit 1
}

stop() {
    if pid=$(running_pid); then
        kill "$pid"
        i=0
        while running_pid >/dev/null && [ "$i" -lt 20 ]; do sleep 0.25; i=$((i + 1)); done
        running_pid >/dev/null && kill -9 "$pid"
        echo "agentchattr stopped."
    else
        echo "agentchattr is not running."
    fi
    rm -f "$PID_FILE"
}

case "${1:-}" in
    start) start ;;
    stop) stop ;;
    restart) stop; start ;;
    status)
        if pid=$(running_pid); then echo "agentchattr running (PID $pid): http://127.0.0.1:$PORT"
        else echo "agentchattr is not running."; exit 1; fi ;;
    open) start && open "http://127.0.0.1:$PORT" ;;
    *) echo "Usage: $0 start|stop|restart|status|open"; exit 2 ;;
esac
