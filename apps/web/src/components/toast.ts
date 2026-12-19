/**
 * Toast system with the reference's #toast semantics (frontend/app.js):
 * one fixed bottom-center element with role=status, shown immediately and
 * auto-hidden after 3 seconds; a newer toast replaces the previous text and
 * restarts the timer. The element reuses the #toast rule in original.css,
 * so no new styling is introduced. Pure messaging — no data.
 */

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function showToast(message: string): void {
  let element = document.getElementById('toast');
  if (element === null) {
    element = document.createElement('div');
    element.id = 'toast';
    element.setAttribute('role', 'status');
    document.body.append(element);
  }
  element.textContent = message;
  element.style.display = 'block';
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    element.style.display = 'none';
  }, 3000);
}
