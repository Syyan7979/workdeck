# Visual reference review

The desktop and mobile HTML reference pages embed the original source at exact CSS viewport dimensions. No visual layer, fixture, stylesheet or script inside the app has been changed. The wrapper's label is outside the design. Static PNG captures are not included: the local Chromium executable was unavailable. These interactive references are preferable to fabricated screenshots and are renderable in any ordinary browser.

## Desktop (1440 × 810, 16:9)

1. Landing: Sessions title, search, New session, inline folder/name and whole-card navigation. No sidebar.
2. New session: Connection → Directory → Name; try SSH and directory browse in the demo without real secrets.
3. Existing The Life Archives session: click card, inspect 258px terminal list, selected Props card, terminal header, full-height shell surface, right-pane branch/UTF-8/xterm/font footer.
4. Activity: open Activity; select a notification and verify it targets the associated terminal.
5. New terminal: pick Automatic worktree, type a terminal name, inspect generated branch, searchable base selector, and directory preview; try Custom directory.
6. Artifacts: open project header folder icon, inspect badge overlap and consolidated files; select Props artifacts from terminal card, filter/search, select multiple and download ZIP, open Markdown/JSON/image/ZIP previews and return. Activity artifact entry opens the matching scope. All downloadable examples are simulated.
7. Settings: sound and push switches; no Done CTA. Font size is in the terminal footer.

## Mobile (390 × 844)

Repeat steps above. Opening a project shows the terminal list. Selecting a terminal opens the terminal-focused screen. Observe back navigation, compact header, keyboard helper row, bottom metadata, activity navigation and scrollable modal states. The same responsive CSS, not an independently designed mobile app, powers this reference.

Designer review: the approved source takes precedence over generic UI advice. No additional decoration, tabs, dashboard, collapsible sidebar or prompt interface.

On mobile, verify artifact icon and count in the compact header, terminal-specific count links, full-screen scrollable artifact list and preview, selection/download action at bottom and navigation back to prior screen. The 390×844 v4 artifact screen was visually reviewed in a browser; subsequent badge spacing changes are narrowly scoped; v8 exact source is preserved.
