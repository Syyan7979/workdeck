# OpenCode activity adapter

Workdeck configures this plugin through an isolated `OPENCODE_CONFIG_DIR`;
global and user OpenCode configuration is not modified. The plugin consumes
documented session lifecycle and permission events, not terminal output.
Completion is emitted only when the event includes session metadata proving
that the session has no parent. OpenCode has no generic needs-input event.

Spool delivery from a live model/API session has not yet been verified.
