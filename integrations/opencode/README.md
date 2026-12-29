# OpenCode activity adapter

Workdeck launches OpenCode with `--standalone` and adds this local plugin,
artifact skill, and final-deliverable instructions through an `OPENCODE_CONFIG`
overlay, clearing an inherited `OPENCODE_CONFIG_DIR` so the normal user config
is discovered. The overlay preserves the user's global and project
configuration, including the selected default agent and other plugins.
Standalone mode gives each Workdeck generation a private OpenCode server, so a
pre-existing user-managed `opencode serve --service` cannot supply its already-initialized
config and hide Workdeck's skill. Workdeck does not stop, reconfigure, or
otherwise modify that user-managed service or the user's configuration files.
The plugin uses the OpenCode V2 server-plugin `id`/`setup` definition and event
subscription API. It consumes documented session lifecycle and permission
events, not terminal output. It queries the documented session API to reject
child/unknown scope; completion is emitted only when metadata proves the
session has no parent. OpenCode has no generic needs-input event.

The config overlay uses OpenCode v2.6.4's `plugins` array with a local plugin
directory, a `skills` array for the Workdeck artifact skill directory, and
`instructions` for its always-on final-deliverable reminder. The skill asks the
runtime to register only intentional final files/ZIPs via its injected
generation-scoped absolute CLI path and to report actual CLI results honestly;
tool subprocesses need not inherit the terminal's PATH or environment. The
overlay, plugin, and skill are generation-scoped for local and SSH launches.

Spool delivery from a live model/API session has not yet been verified.
