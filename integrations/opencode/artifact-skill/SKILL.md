---
name: workdeck-artifact
description: Register intentional final deliverables with the Workdeck artifact registry.
---

# Hand off final deliverables to Workdeck

After completing a task, identify only intentional final deliverable files or ZIPs. Do not register source edits, secrets, temporary files, or the whole project. Directories are unsupported: zip a folder first or tell the user to configure an artifact root.

From the managed session's current working directory, run `{{WORKDECK_ARTIFACT_CLI}} artifact add <path...>` with the exact final paths. Use this generation-scoped absolute executable path rather than relying on PATH or inherited environment variables. Verify the real CLI output and report failures or that no artifacts were registered honestly. Never claim a file was registered unless the CLI confirms it. If the executable reports that its context is unavailable, the managed runtime predates the current Workdeck session generation; restart that terminal from Workdeck before retrying.
