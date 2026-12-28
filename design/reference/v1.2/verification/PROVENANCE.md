# Export provenance and limitations

## Successor revision v1.2

Revision v1.2 is a complete copy of the v1.1 package, with narrow updates to notification UX instructions and the packaged prototype's notification panel. All v1.1 files remain unchanged in their historical directory. The only intended interaction change is to make the bell popover the sole interface for recent and historical notifications; the Artifacts drawer, layout, other interactions, and CSS foundations are preserved. `design/desktop.html` and `design/mobile.html` remain unchanged: each embeds the packaged prototype and therefore presents the updated popover behavior without wrapper changes.

Provenance source: `design/reference/v1.1/` at the approved Site version 8 snapshot. The v1.2 `verification/SHA256SUMS` covers every packaged file other than itself, including prototype and docs. Regenerate and verify from this package root. This revision does not change production app code or `apps/web/src/styles/original.css`.

Revision: v1.1 handoff, approved interactive Site version 8, exported 2026-12-18 (Asia/Manila). Supersedes the original v1.0 handoff, which was recovered from Library and SHA-256 checked against its original receipt (f2fe67d6adfbc8b4db37f1aa62c0f53f622271f18ba5d95b38438264cd70d608).

Site project: appgprj_6b24e29c7db481919e1305fe84e10dfe
Site URL: https://workdeck-terminal-prototype-s19ys.sparklingpanda32.chatgpt.site
Saved version number: 8 (latest confirmed by Sites API)
Version ID: appgprj_6b24e29c7db481919e1305fe84e10dfe~appgver_9d78a44289a08191807ebc2c2467a0a8
Deployment ID: appgdep_6b24f3ed4c10819190ddb65d91384d5e
Confirmed successful publication: 2026-12-18T08:51:07.668764Z
Source commit: f569686e815e2e4891e1ecee7bf7be437c1bcf02

The original Site workspace repository was available, clean HEAD exactly matched version metadata, and each of the three runnable dist files was copied byte-for-byte with no reconstruction. Each was compared against the Git blob and corresponding local v8 deployment archive entry. All runnable frontend files included; source is buildless HTML/CSS/JS, not actual production React or real xterm service. JavaScript syntax validated with node --check.

The platform stored tar hash is sha256:11a1a3332225d5c394a9f7190f694dad6cc9d8ae53479308abfc47af6f2ddf40. The local upload archive hash is e6074d0a83dbb12f656e8ad0cc062e08d20885daa65fafa01569e2ecbdff2cce (gzip); decompressed tar SHA-256 e000ef16d995de083641d9f78dfbed4c96ac74b025372de31c86e4cb285c6a17 (102400 bytes). Remote stored tar hash differs; remote archive container and live HTTP asset hashes were not re-downloaded. Verification of the source uses the exact Git commit and local deployment artifact, not an independent remote tar byte comparison. No site changes were made in this export turn.

Excluded: .git internals, platform-specific .openai/hosting.json and dist/.openai/hosting.json, credentials, platform state. These are not necessary to run the prototype. Embedded fixture data, generated example artifact bytes and simulated commands are retained for accurate design review. Real production must start empty and use authentic backend services.

Visual references remain source-backed interactive HTML wrappers at 1440×810 desktop and 390×844 mobile. Artifact drawer and preview were tested in browser on version 4 and the header badge changes were visually reviewed on versions 5–7; the final approved 2px change on version 8 was source-checked and published. No new PNG screenshots or independent live pixel comparison are claimed in this export. The original live site remains the published visual reference. Updated backend, stack, artifacts specification and implementation prompt are new engineering documents, not implemented services.

SHA256SUMS contains every packaged file except itself. Validate from archive root: sha256sum -c verification/SHA256SUMS.
