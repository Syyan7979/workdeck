/**
 * Built-in runtime CLIs are commonly installed outside the noninteractive
 * SSH PATH. Expand HOME on the target (never the Workdeck server) and keep
 * the target's existing PATH available after these user install locations.
 */
export function runtimePathExport(): string {
  return 'export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"; ';
}

/** Run a built-in runtime lookup under the same policy used by tmux launches. */
export function runtimeLookupScript(): string {
  return `${runtimePathExport()}command -v "$1" >/dev/null 2>&1`;
}
