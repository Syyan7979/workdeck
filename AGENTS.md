# Workdeck implementer rules (distilled)

## Read-first order

1. `README.md`
2. `docs/UI-UX.md` (approved product behavior)
3. `docs/ARCHITECTURE.md`
4. `docs/API-CONTRACTS.md`
5. `docs/ROADMAP.md`
6. `docs/ARTIFACTS.md`
7. `docs/STACK.md`
8. Then running state: `docs/DECISIONS.md`, `docs/WORKLOG.md`

The immutable historical contract docs live under `design/reference/v1.1/docs/`; the active successor design is `design/reference/v1.2/`. `docs/` is the engineering baseline and later gates update it to reflect implemented reality. When they disagree, the active reference wins on design, the production docs win on implementation state.

## Design lock

`design/reference/v1.2/` is the active approved design reference, superseding v1.1 for current design behavior. `design/reference/v1.1/` is preserved as an immutable historical snapshot (Site version 8).

- **Never modify anything under `design/reference/v1.1/`.** Read and copy from it only.
- Verify both references from their respective roots using `sha256sum -c verification/SHA256SUMS`.
- Production reuses CSS and markup: `apps/web/src/styles/original.css` remains the sanctioned byte-for-byte v1.1 CSS copy; do not change it in design-only work.
- Do not redesign. Retain the fixed 258px sidebar, no tabs, full-height right terminal, terminal-only footer, card navigation, notifications popover-only interaction, unchanged Artifacts drawer, and responsive mobile flow. The immutable visual baseline is `tests/visual/baseline/`.
- Production removes the demo label, mock data and fake SSH notices; those prototype behaviors must not be re-created.

## Per-gate evidence and honest reporting

- Every gate runs its real checks and records the exact commands and actual outcomes in `docs/WORKLOG.md`.
- Never claim a capability, CLI integration or device compatibility that was not actually tested. No fake running/done signals.
- Report blockers and unresolved risks explicitly; do not work around failures with fake code.

## No mock data in production

Production code paths never ship demo/seed/simulated data. Terminal/SSH/Git/artifact behavior is either really implemented (per the roadmap gate) or clearly absent — never faked. Synthetic content is permitted only inside the non-production design references `design/reference/v1.1/` and `design/reference/v1.2/`.
