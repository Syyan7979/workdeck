# OpenCode activity adapter

Workdeck launches OpenCode with `--standalone` and configures this local plugin
through a per-invocation `OPENCODE_CONFIG_DIR` and private `opencode.json`.
Standalone mode gives each Workdeck generation a private OpenCode server, so a
pre-existing user-managed `opencode serve --service` cannot supply its own
already-initialized config or hide Workdeck's skills. Workdeck does not stop,
reconfigure, or otherwise modify that user-managed service, and global and user
OpenCode configuration is not modified. The plugin consumes documented session
lifecycle and permission events, not terminal output. It queries the
documented session API to reject child/unknown scope; completion is emitted
only when metadata proves the session has no parent. OpenCode has no generic
needs-input event.

The private config uses OpenCode v2.6.4's `plugins` array for the existing
activity plugin, a `skills` array for the Workdeck artifact skill directory,
and `instructions` for its always-on final-deliverable reminder. The skill asks
the runtime to register only intentional final files/ZIPs via its injected
generation-scoped absolute CLI path and to report actual CLI results honestly;
tool subprocesses need not inherit the terminal's PATH or environment.
The config and skill are generation-scoped for local and SSH launches.

Spool delivery from a live model/API session has not yet been verified.
