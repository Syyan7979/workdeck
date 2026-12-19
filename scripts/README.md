# scripts

`workdeck.mjs` is the runtime-agnostic Workdeck artifact CLI deployed into each
local/SSH terminal session's private context bin dir (see `docs/ARTIFACTS.md`).

- `workdeck artifact add [--registration-id <id>] [--timeout-ms <ms>] <path...>`
- Reads `WORKDECK_ARTIFACT_CONTEXT`, a private 0600 context JSON containing the
  scoped registration token and per-session request/response spool paths.
- Paths resolve relative to the invoking terminal's actual `process.cwd()` and
  spaces/Unicode are preserved; one batch produces one request/response and one
  deduplicated activity event. It uses only the Node standard library and never
  prints or logs the token.

## Requirements and limitations

- Both local and SSH terminal targets must have Node.js installed and executable
  (`node`) to run `workdeck artifact add`. Non-Node targets are unsupported.
- Registration tokens live only in the server's in-memory registry, so CLI
  artifact context is unavailable until a new terminal session is launched after
  a server restart.
- Context cleanup removes the owned session generation directory, but may leave
  empty owned parent directories behind (unrelated user files are preserved).
