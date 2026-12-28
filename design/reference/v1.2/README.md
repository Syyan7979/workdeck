# Workdeck — v1.1 design and engineering handoff

**Status:** Approved interactive prototype; backend implementation not started in this package.
**Design baseline:** Site version 8, 2026-12-18, Git `f569686e815e2e4891e1ecee7bf7be437c1bcf02`.
**Site project:** `appgprj_6b24e29c7db481919e1305fe84e10dfe`
**Published reference:** https://workdeck-terminal-prototype-s19ys.sparklingpanda32.chatgpt.site

## v1.2 successor design

This revision is a byte-preserving copy of `../v1.1/` with a narrowly scoped notification interaction update: the bell popover is the only notification interface for recent and historical items. There is no history button, drawer, modal, or page. The Artifacts drawer and all unrelated design remain unchanged. See `verification/PROVENANCE.md` for lineage and `verification/SHA256SUMS` for integrity.

## View the actual approved design

From this directory:

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

- http://127.0.0.1:8080/frontend/ — original interactive prototype; no install or build.
- http://127.0.0.1:8080/design/desktop.html — 1440 × 810 (16:9) desktop viewport.
- http://127.0.0.1:8080/design/mobile.html — 390 × 844 mobile viewport.

The reference wrappers frame the unmodified app in its own viewport. Scroll the outer page if the display cannot fit the frame. For a fresh fixture use a private browser window or clear storage for the local origin. Both frames on the same origin share prototype storage. Do not enter real credentials. The example projects and statuses are simulated, and the prototype uses localStorage (not SQLite).

## Package map

| Path | Purpose |
|---|---|
| frontend/ | Byte-identical deployed HTML, CSS and JS, including approved interactions and responsive styles |
| design/ | Interactive desktop/mobile references and review instructions |
| docs/UI-UX.md | Final product UX and production-only differences |
| docs/ARCHITECTURE.md | Proposed backend architecture, persistence and security |
| docs/API-CONTRACTS.md | Proposed API, transport, errors and event semantics |
| docs/ROADMAP.md | Implementation gates, acceptance tests and sequencing |
| docs/ARTIFACTS.md | Approved artifact UI, attribution, registry, streaming and security |
| docs/STACK.md | Selected React/Fastify production stack |
| MASTER-IMPLEMENTATION-PROMPT.md | Complete initialization and end-to-end coding instructions |
| AGENTS.md | Engineering constraints and starting instructions |
| verification/ | Source provenance and integrity manifest |

## Engineering direction

Workdeck is a project-scoped browser terminal manager, not an AI agent manager. Run a genuine xterm.js terminal backed by tmux on a local or SSH host. Claude Code, OpenCode and ordinary shells remain native tools. SQLite stores project/terminal metadata, activity and artifact metadata. The actual artifact bytes stay on their target host. Use React + TypeScript + Vite, Fastify + Node.js, Drizzle, and the selected stack in docs/STACK.md. Build the backend and replace simulated integrations behind the existing UI; maintain the visual baseline rather than redesigning it.

The frontend is the design authority. The engineering contracts are proposed implementation decisions, not implemented functionality. See the production differences in UI-UX.md and unresolved choices in ROADMAP.md. No hosted service credentials, proprietary hosting metadata, or Git internals are included.

## Revision notes

Supersedes v1.0. Version 8 adds project-wide and terminal-scoped artifacts, project activity notifications for artifacts, and icon-only header actions with the exact approved badge overlap. Sample artifacts and downloads are simulated; production accesses real authorized files. Original v1.0 remains separately saved.
