# Claude Code activity adapter

The adapter uses Claude Code's documented `Stop`, `StopFailure`, and
`Notification` hooks. Workdeck supplies settings with `--settings` for the
individual invocation; it does not edit Claude user/project settings. Hook
input is treated as untrusted JSON. Agent-scoped hooks are ignored and a
`Stop` is recorded only when the foreground session has stopped.

Each managed invocation also gets a private Claude plugin directory with the
`workdeck-artifact` skill and an `--append-system-prompt-file` reminder to
register only intentional final deliverables. These files are generation-scoped
alongside the activity adapter, including for SSH launches.

The hook writes one atomic JSON event per invocation into the Workdeck-owned
spool directory supplied by Workdeck. It does not inspect the transcript or
terminal output. Delivery from a live model/API session has not yet been
verified.
