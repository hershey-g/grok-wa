#!/usr/bin/env bash
# Linux supervisor for one listener. The lock stays open for the life of run.
set -u
set +m
umask 077

script=$(realpath -- "${BASH_SOURCE[0]}") || exit 1
export STATE_DIR=${STATE_DIR:-"${XDG_STATE_HOME:-$HOME/.local/state}/wa-agent-listener"}
run_dir=${WA_BOX_RUN_DIR:-"$STATE_DIR/box"}
lock_dir=${WA_BOX_LOCK_DIR:-"$STATE_DIR"}
log_dir=${WA_BOX_LOG_DIR:-"$run_dir"}
pid_file=$run_dir/supervisor.pid
listener_pid_file=$run_dir/listener.pid
log_file=$log_dir/listener.log
lock_file=$lock_dir/supervisor.lock
# Match Node's trim for the six ASCII whitespace characters.
whitespace=$' \t\r\n\v\f'
heartbeat=${HEARTBEAT_FILE:-}
heartbeat=${heartbeat#"${heartbeat%%[!$whitespace]*}"}
heartbeat=${heartbeat%"${heartbeat##*[!$whitespace]}"}
stale=${WA_BOX_HEARTBEAT_STALE_SECONDS:-600}
check=${WA_BOX_CHECK_SECONDS:-1}
stop_timeout=${WA_BOX_STOP_TIMEOUT_SECONDS:-10}
backoff_min=${WA_BOX_BACKOFF_INITIAL_SECONDS:-1}
backoff_max=${WA_BOX_BACKOFF_MAX_SECONDS:-60}
healthy=${WA_BOX_HEALTHY_SECONDS:-60}

log() { printf '%(%FT%T%z)T %s\n' -1 "$*"; }

# Match the kernel's process start time as well as the PID, and ignore zombies.
process_stamp() {
    local stat
    local -a fields
    { IFS= read -r stat < "/proc/$1/stat"; } 2>/dev/null || return 1
    read -ra fields <<< "${stat##*) }"
    [[ ${fields[0]} != Z && ${fields[0]} != X ]] || return 1
    printf '%s\n' "${fields[19]}"
}

process_matches() {
    [[ -n $2 && $(process_stamp "$1") == "$2" ]]
}

read_pid() {
    local file=$1 record_boot extra
    [[ -f $file && ! -L $file ]] &&
        { read -r pid pid_stamp record_boot extra < "$file"; } 2>/dev/null &&
        [[ $pid =~ ^[1-9][0-9]*$ && $pid_stamp =~ ^[0-9]+$ && $record_boot == "${2:-}" && -z $extra ]] &&
        process_matches "$pid" "$pid_stamp"
}

prepare_runtime_file() {
    local file=$1
    if [[ -L $file || ( -e $file && ! -f $file ) ]]; then
        log "refusing unsafe runtime file: ${file##*/}"
        return 1
    fi
    if [[ -e $file ]] && ! chmod 600 -- "$file" 2>/dev/null && [[ -e $file ]]; then
        log "could not set permissions on runtime file: ${file##*/}"
        return 1
    fi
}

# An async wait lets TERM wake the supervisor immediately, including in backoff.
pause() {
    sleep "$1" 9>&- &
    local timer=$!
    wait "$timer" 2>/dev/null || {
        kill "$timer" 2>/dev/null || true
        wait "$timer" 2>/dev/null || true
    }
}

terminate_listener() {
    local target=$1 stamp=$2 deadline=$((SECONDS + stop_timeout + 1))
    if ! process_matches "$target" "$stamp"; then return 0; fi
    kill -TERM "$target" 2>/dev/null || true
    while process_matches "$target" "$stamp"; do
        if (( SECONDS >= deadline )); then
            log 'listener did not stop after TERM; sending KILL'
            if process_matches "$target" "$stamp"; then
                kill -KILL "$target" 2>/dev/null || true
            fi
            deadline=$((SECONDS + 2))
            while process_matches "$target" "$stamp"; do
                if (( SECONDS >= deadline )); then
                    log 'listener did not exit after KILL'
                    return 1
                fi
                pause 0.1
            done
            break
        fi
        pause 0.1
    done
}

# Called with the supervisor lock held so cleanup and launch cannot overlap.
handle_orphan() {
    if read_pid "$listener_pid_file" "$boot_id"; then
        log "supervisor is stopped; orphaned listener is running (pid $pid)"
        if [[ $1 == status ]]; then return 1; fi
        terminate_listener "$pid" "$pid_stamp" || return 1
        log 'orphaned listener stopped'
    fi
    if [[ $1 == status ]]; then
        log 'supervisor is stopped'
        return 1
    fi
    rm -f -- "$listener_pid_file" "$pid_file" || return 1
    if [[ $1 == stop ]]; then log 'supervisor is stopped'; fi
}

launch_listener() {
    trap - EXIT
    local listener_pid=$BASHPID stamp
    stamp=$(process_stamp "$listener_pid") || return 1
    # Inherit the flock until the record is complete. exec keeps the recorded PID.
    set -o noclobber
    if [[ -L $listener_pid_file ]] ||
        ! printf '%s %s %s\n' "$listener_pid" "$stamp" "$boot_id" > "$listener_pid_file"; then
        log 'could not record listener PID'
        return 1
    fi
    exec node "$app_dir/src/main.js" 9>&-
}

run() {
    local stopping=0 child child_stamp started stamp modified code stalled delay=$backoff_min
    exec 9>>"$lock_file" || return 1
    if ! flock -n 9; then
        log 'another supervisor holds the lock'
        return 1
    fi
    trap 'stopping=1' TERM INT
    handle_orphan run || return 1
    if (( stopping )); then return 0; fi
    trap 'rm -f -- "$pid_file"' EXIT
    stamp=$(process_stamp "$$") || return 1
    printf '%s %s\n' "$$" "$stamp" > "$pid_file" || return 1
    log "supervisor started (pid $$)"

    while (( ! stopping )); do
        if [[ -n $heartbeat ]] && ! rm -f -- "$heartbeat"; then
            log 'could not clear heartbeat at listener startup'
        fi
        started=$SECONDS
        stalled=0
        launch_listener &
        child=$!
        child_stamp=$(process_stamp "$child") || child_stamp=
        while (( ! stopping )) && process_matches "$child" "$child_stamp"; do
            if [[ -n $heartbeat ]] && (( SECONDS - started > stale )); then
                modified=$(stat -Lc %Y -- "$heartbeat" 2>/dev/null) || modified=0
                # A future mtime is fresh after a backward clock adjustment.
                if (( EPOCHSECONDS - modified > stale )); then
                    log 'heartbeat stale or missing; restarting listener'
                    stalled=1
                    break
                fi
            fi
            pause "$check"
        done
        if (( stopping || stalled )); then
            terminate_listener "$child" "$child_stamp" || return 1
        fi
        # The child may already have exited; wait still retains its status.
        wait "$child"
        code=$?
        rm -f -- "$listener_pid_file" || return 1
        if (( stopping )); then
            log 'supervisor stopped'
            return 0
        fi
        if (( code == 78 )); then
            log 'listener exited 78 (bad configuration); supervisor stopped'
            return 78
        fi
        if (( ! stalled && SECONDS - started >= healthy )); then delay=$backoff_min; fi
        log "listener exited $code; restarting in ${delay}s"
        pause "$delay"
        delay=$((delay * 2))
        if (( delay > backoff_max )); then delay=$backoff_max; fi
    done
    log 'supervisor stopped'
}

start() {
    local launched deadline=$((SECONDS + stop_timeout + 7))
    prepare_runtime_file "$log_file" || return 1
    setsid bash "$script" run </dev/null >>"$log_file" 2>&1 &
    launched=$!
    while (( SECONDS < deadline )); do
        if read_pid "$pid_file" && [[ $pid == "$launched" ]]; then
            log "supervisor started (pid $pid)"
            return 0
        fi
        if ! kill -0 "$launched" 2>/dev/null; then
            wait "$launched"
            local code=$?
            log 'supervisor start failed; see listener.log'
            return "$code"
        fi
        sleep 0.05
    done
    kill -TERM "$launched" 2>/dev/null || true
    log 'supervisor failed to become ready; see listener.log'
    return 1
}

inspect() {
    local attempt
    exec 9>>"$lock_file" || return 1
    for ((attempt=0; attempt<100; attempt++)); do
        if flock -n 9; then
            handle_orphan "$1"
            return
        fi
        if read_pid "$pid_file"; then break; fi
        sleep 0.05
    done
    if (( attempt == 100 )); then
        log 'supervisor lock held but no valid PID is available'
        return 1
    fi
    if [[ $1 == status ]]; then
        log "supervisor is running (pid $pid)"
        return 0
    fi
    if process_matches "$pid" "$pid_stamp"; then
        kill -TERM "$pid" 2>/dev/null || true
    fi
    if flock -w "$((stop_timeout + 5))" 9; then
        handle_orphan stop
    else
        log 'supervisor did not release its lock after shutdown'
        return 1
    fi
}

case ${1:-} in
    start|run|stop|status) ;;
    *) printf 'Usage: %s {start|run|stop|status}\n' "${0##*/}" >&2; exit 2 ;;
esac
for seconds in "$stale" "$stop_timeout" "$backoff_min" "$backoff_max" "$healthy"; do
    if [[ ! $seconds =~ ^[1-9][0-9]{0,8}$ ]]; then
        log 'timing settings must be positive whole seconds'
        exit 2
    fi
done
if [[ ! $check =~ ^([1-9][0-9]*([.][0-9]+)?|0[.][0-9]*[1-9][0-9]*)$ ]] || (( backoff_max < backoff_min )); then
    log 'check interval must be positive and maximum backoff must be at least the initial backoff'
    exit 2
fi
mkdir -p -- "$run_dir" "$lock_dir" "$log_dir" || exit 1
for file in "$lock_file" "$pid_file" "$listener_pid_file"; do
    prepare_runtime_file "$file" || exit 1
done
read -r boot_id < /proc/sys/kernel/random/boot_id || exit 1
# Resolve the application path without changing the meaning of relative env paths.
app_dir=$(dirname -- "$(dirname -- "$(dirname -- "$script")")")
case $1 in
    run) run ;;
    start) start ;;
    stop|status) inspect "$1" ;;
esac
