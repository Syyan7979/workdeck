# KNOWN-DIFFERENCES — production vs the immutable reference baselines

Scope: `tests/visual/compare.spec.ts` (RUN_VISUAL=1) compares production
screens against the committed reference PNGs in `tests/visual/baseline/`.
The reference is the approved prototype (`design/reference/v1.1/`, byte
immutable); production removes prototype-only behavior by contract
(docs/UI-UX.md, "Production-only differences from exact exported
prototype"). Everything below is an **intentional** difference; anything
not on this list that moves the diff is drift and must be fixed in
production, never in the reference or the baselines.

## Intentional content differences (why maxDiffPixelRatio is generous)

| Area                     | Reference (prototype)                                                                                  | Production                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Landing label            | Topbar shows the "Interactive prototype" demo label                                                    | Removed entirely (no replacement)                                                                                                                                                                                                |
| Landing cards            | Three fictional seeded sessions (The Life Archives, Brandboom, Homelab) with fake hosts/paths/branches | First use is empty: no session cards, no fabricated data; the approved empty state only                                                                                                                                          |
| Wizard connection        | "Demo connection only. Do not enter real credentials." mock notices for SSH/key/password               | No mock notices; real inline connection errors appear only when a real connection attempt fails                                                                                                                                  |
| Wizard directory browser | Fictional example filesystem (brandboom, homelab, the-life-archives…)                                  | The real local filesystem — in the visual run, a temp directory (usually an empty listing)                                                                                                                                       |
| Wizard validation copy   | None at rest (prototype accepts anything)                                                              | Real validation appears only for invalid input (empty host/port/path); at rest the step matches                                                                                                                                  |
| Workspace                | Six seeded terminals, Props selected with sample shell history                                         | Empty project: desktop shows the approved "No terminals yet" empty-workspace pane; mobile shows the empty terminal list (the reference mobile baseline is the focused terminal screen, which is unreachable with zero terminals) |
| Terminal surface         | Simulated HTML prompt lines                                                                            | Real xterm.js over a live PTY (out of compare scope in G2; no terminal content is compared)                                                                                                                                      |
| Settings persistence     | localStorage prefs                                                                                     | API-backed per-user preferences (same modal chrome, switches, copy)                                                                                                                                                              |
| Time strings             | Hardcoded ("Just now", "2 minutes ago")                                                                | Real timestamps                                                                                                                                                                                                                  |
| Activity/artifacts       | Seeded notifications and synthetic artifact fixtures                                                   | Real event stream / real files (not compared in the G2 production set)                                                                                                                                                           |

## Comparison policy

- The point is **structural/token fidelity**: fixed 258px sidebar geometry,
  topbar/chrome, modal hierarchy, charcoal surfaces (#141414/#191919/
  #1b1b1b/#111111), type, spacing, footer composition — not font
  rasterization or the data differences above.
- `maxDiffPixelRatio`, tuned at integration against the real production
  screens (measured with Playwright's reported per-state ratios, then set
  to ~2× the measured maximum as the honest ceiling — every value below
  still fails loudly on structural drift: a missing 258px sidebar alone
  moves ~0.17 of all pixels):
  - `landing` 0.03 — measured ≤0.01: the demo label is removed and the
    seeded card region is replaced by the approved empty state.
  - `wizard-connection` 0.03 — measured ≤0.01: mock demo notices absent;
    only the dimmed backdrop cards differ.
  - `wizard-directory` 0.07 — measured 0.03 desktop / 0.05 mobile: the
    file listing is the real filesystem instead of the fictional one.
  - `workspace` 0.10 — measured 0.03 desktop / 0.07 mobile: the reference
    shows a fully populated workspace (six-card sidebar + Props
    terminal); production shows the approved empty state (mobile's
    reference baseline is the focused terminal screen, the largest
    legitimate diff).
  - `settings` 0.04 — measured ≤0.02: same dialog; only the dimmed
    backdrop differs (empty vs seeded workspace).
- Never run `playwright --update-snapshots` against
  `tests/visual/playwright.config.ts`: its `snapshotPathTemplate` points
  at the committed baselines, and updating would overwrite the immutable
  reference images in place.
