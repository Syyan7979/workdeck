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
