# OpenCode activity adapter

Workdeck configures this local plugin through a per-invocation
`OPENCODE_CONFIG_DIR` and private `opencode.json`; global and user OpenCode
configuration is not modified. The plugin consumes documented session
lifecycle and permission events, not terminal output. It queries the
documented session API to reject child/unknown scope; completion is emitted
only when metadata proves the session has no parent. OpenCode has no generic
needs-input event.

Spool delivery from a live model/API session has not yet been verified.
