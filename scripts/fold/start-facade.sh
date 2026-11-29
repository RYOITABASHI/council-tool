#!/bin/sh
set -eu

COUNCIL_HOME=${COUNCIL_HOME:-"$HOME/.council-tool"}
COUNCIL_HTTP_PORT=${COUNCIL_HTTP_PORT:-8790}
COUNCIL_PIDFILE=${COUNCIL_PIDFILE:-"$COUNCIL_HOME/facade.pid"}
COUNCIL_TERMUX_LIBS=${COUNCIL_TERMUX_LIBS:-/data/user/0/dev.shelly.terminal/files/termux-libs}

if [ -z "${COUNCIL_HTTP_TOKEN:-}" ]; then
    printf '%s\n' 'COUNCIL_HTTP_TOKEN must be set' >&2
    exit 1
fi

APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
mkdir -p "$COUNCIL_HOME"
export COUNCIL_HOME COUNCIL_HTTP_PORT COUNCIL_PIDFILE

# First-run pairing: ask the facade to arm its one-shot loopback claim
# endpoint. The facade itself grants the arm only when COUNCIL_HOME holds
# no claimed record for the current token generation, so restarts after a
# claim stay disarmed and a new token re-arms. Set COUNCIL_PAIRING_ARM=0 to
# opt out; any value other than 1 leaves the facade disarmed.
COUNCIL_PAIRING_ARM=${COUNCIL_PAIRING_ARM-1}
export COUNCIL_PAIRING_ARM

# A pidfile PID is trusted only when the process behind it is verifiably
# the facade: a recycled PID can belong to an unrelated process, which
# must not suppress startup. The facade's launch form is
# `node dist/http/server.js` (see the launcher below and run-facade.sh);
# /proc/<pid>/cmdline exposes it on the Linux and Android userlands these
# scripts target. When the cmdline cannot be read (or is empty, e.g. a
# zombie), the PID counts as unverified and the port health check below
# stays the arbiter. Keep in sync with check-facade.sh.
facade_pid_verified() {
    _fpid=$1
    case $_fpid in
        ''|*[!0-9]*) return 1 ;;
    esac
    [ "$_fpid" -gt 1 ] || return 1
    kill -0 "$_fpid" 2>/dev/null || return 1
    _fcmd=$(cat "/proc/$_fpid/cmdline" 2>/dev/null | tr '\0' ' ')
    [ -n "$_fcmd" ] || return 1
    case $_fcmd in
        node\ *|*/node\ *) ;;
        *) return 1 ;;
    esac
    case $_fcmd in
        *\ dist/http/server.js\ *|*\ dist/http/server.js|\
*\ */dist/http/server.js\ *|*\ */dist/http/server.js) ;;
        *) return 1 ;;
    esac
    return 0
}

if [ -f "$COUNCIL_PIDFILE" ]; then
    pid=$(cat "$COUNCIL_PIDFILE")
    if facade_pid_verified "$pid"; then
        printf 'Facade already running (pid %s)\n' "$pid"
        exit 0
    fi
fi

if curl --max-time 2 -fsS "http://127.0.0.1:$COUNCIL_HTTP_PORT/health" >/dev/null 2>&1; then
    printf 'Port %s is already served by another process; not starting\n' "$COUNCIL_HTTP_PORT" >&2
    exit 1
fi

if [ -d "$COUNCIL_TERMUX_LIBS" ]; then
    LD_LIBRARY_PATH=$COUNCIL_TERMUX_LIBS${LD_LIBRARY_PATH:+":$LD_LIBRARY_PATH"}
    export LD_LIBRARY_PATH
fi

# Fold profile default: on Shelly the Codex CLI is exposed as `codex_exec`
# (it already includes the `exec` subcommand, so the preset's leading
# `exec` argument must be dropped). Default to it when the operator has
# not configured a command, so watchdog restarts carry the same profile
# as an interactive start. An explicit COUNCIL_CODEX_COMMAND always wins.
if [ -z "${COUNCIL_CODEX_COMMAND:-}" ] && command -v codex_exec >/dev/null 2>&1; then
    COUNCIL_CODEX_COMMAND=codex_exec
    if [ -z "${COUNCIL_CODEX_ARGS+set}" ]; then
        # No model pin: the bundled Codex is 0.167.0 (verified on-device
        # 2026-11-25), whose built-in default model is served. The former
        # 0.142.x codex-auto-review pin was removed with the client update.
        COUNCIL_CODEX_ARGS="--skip-git-repo-check -"
    fi
    export COUNCIL_CODEX_COMMAND COUNCIL_CODEX_ARGS
fi

logfile=$COUNCIL_HOME/facade.log
# Keep relative operator paths anchored to the launcher's working directory.
COUNCIL_HOME=$(CDPATH= cd -- "$COUNCIL_HOME" && pwd)
(
    cd "$APP_DIR"
    exec nohup node dist/http/server.js
) </dev/null >> "$logfile" 2>&1 &
pid=$!
if ! printf '%s\n' "$pid" > "$COUNCIL_PIDFILE"; then
    kill "$pid" 2>/dev/null || :
    exit 1
fi

deadline=$(( $(date +%s) + 30 ))
while [ "$(date +%s)" -le $((deadline - 2)) ]; do
    sleep 1 &
    interval=$!
    if curl --max-time 1 -fsS "http://127.0.0.1:$COUNCIL_HTTP_PORT/health" >/dev/null 2>&1 &&
        kill -0 "$pid" 2>/dev/null &&
        [ "$(date +%s)" -le $((deadline - 4)) ]; then
        sleep 2
        if kill -0 "$pid" 2>/dev/null &&
            curl --max-time 1 -fsS "http://127.0.0.1:$COUNCIL_HTTP_PORT/health" >/dev/null 2>&1; then
            printf 'Facade started (pid %s)\nOK\n' "$pid"
            exit 0
        fi
    fi
    wait "$interval"
done

kill "$pid" 2>/dev/null || :
rm -f "$COUNCIL_PIDFILE"
printf '%s\n' 'Facade did not become healthy within 30 seconds' >&2
tail -n 20 "$logfile" >&2
exit 1
