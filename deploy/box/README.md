# Run the listener without systemd

Run the WhatsApp listener on a dedicated Linux box. Use a user account
with Bash 5, Node.js 22 or newer, `flock`, `setsid`, and GNU coreutils.

Keep credentials in a private shell environment file outside the source and install
directories. Use `.env.example` for the supported listener settings and set
permissions to `0600`. Set `STATE_DIR` to an absolute, persistent path writable
by your account. Export the same settings before every install and supervisor
command. For example, with the environment file already configured:

```bash
set -a
. "$HOME/.config/wa-agent-listener/env"
set +a

export WA_BOX_INSTALL_DIR="$HOME/.local/opt/wa-agent-listener"
bash deploy/box/install.sh                       # From the release checkout
bash "$WA_BOX_INSTALL_DIR/deploy/box/supervisor.sh" status
```

The installer stages the application and runs `node --test test/*.test.js` in
that copy. Once the tests pass, it backs up the previous application files to
a timestamped directory beside the target, stops the supervisor, installs the
tested files and starts the supervisor detached. Run the same command from a
new release checkout to update. The installer handles application files and
the example configuration only. Keep the environment file and durable state
in their existing locations across releases. To install into an isolated test
directory, pass it as the first argument or set `WA_BOX_INSTALL_DIR`. Set
`WA_BOX_SKIP_RESTART=1` to skip both supervisor commands.

## Supervisor commands

```bash
supervisor="$WA_BOX_INSTALL_DIR/deploy/box/supervisor.sh"
bash "$supervisor" start    # Detached via setsid
bash "$supervisor" status
bash "$supervisor" stop
bash "$supervisor" run      # Foreground, after stopping a detached copy
```

Detached logs go to `listener.log` in the log directory. The supervisor
restarts after a listener exit with exponential backoff. Exit 78 indicates a
configuration or state error and stops the supervisor. Read the log, resolve
the error, then start again. If the supervisor exits unexpectedly while its
listener is still running, `status` reports the orphan and exits with status 1.
Both `stop` and `start` stop the orphan before proceeding.

To rotate `listener.log`, run `stop`, rename the log in the log directory, then
run `start`. The new log is created with mode `0600`.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `STATE_DIR` | `${XDG_STATE_HOME:-$HOME/.local/state}/wa-agent-listener` | Durable listener state |
| `WA_BOX_RUN_DIR` | `$STATE_DIR/box` | Supervisor and listener PID file directory |
| `WA_BOX_LOCK_DIR` | `$STATE_DIR` | Supervisor lock directory. Use the same lock directory for a given listener state. |
| `WA_BOX_LOG_DIR` | `$WA_BOX_RUN_DIR` | Detached log directory |
| `HEARTBEAT_FILE` | unset | Absolute path, for example `$STATE_DIR/listener.heartbeat`. Enables listener heartbeat writes and the supervisor watchdog. |
| `WA_BOX_HEARTBEAT_STALE_SECONDS` | 600 | Maximum heartbeat age and startup grace period. Allow time for long polls, message processing and retries. |
| `WA_BOX_CHECK_SECONDS` | 1 | Check interval in seconds. A decimal value such as `0.5` is supported. |
| `WA_BOX_STOP_TIMEOUT_SECONDS` | 10 | Seconds to allow the listener to exit after TERM before sending KILL |
| `WA_BOX_BACKOFF_INITIAL_SECONDS` | 1 | Initial restart delay |
| `WA_BOX_BACKOFF_MAX_SECONDS` | 60 | Maximum restart delay |
| `WA_BOX_HEALTHY_SECONDS` | 60 | A run this long resets the restart delay |

Use a dedicated heartbeat path. The supervisor trims leading and trailing ASCII
whitespace from `HEARTBEAT_FILE`. An empty result disables the watchdog.
When enabled, the supervisor clears the heartbeat before each listener launch
and gives the listener time to write its first heartbeat. The listener updates
it on every poll cycle, including empty polls and backoff cycles. A stale or
missing heartbeat after the startup grace period causes a logged restart.
A future heartbeat timestamp is considered fresh.
