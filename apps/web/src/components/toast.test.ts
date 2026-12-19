/**
 * Toast lifecycle tests: #toast semantics (role=status, fixed bottom-center
 * via original.css), 3-second auto-hide and timer replacement.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { showToast } from './toast';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.getElementById('toast')?.remove();
});

it('creates a single #toast status element with the message', () => {
  showToast('Session created');

  const element = document.getElementById('toast');
  expect(element).not.toBeNull();
  expect(document.querySelectorAll('#toast').length).toBe(1);
  expect(element?.getAttribute('role')).toBe('status');
  expect(element?.textContent).toBe('Session created');
  expect(element?.style.display).toBe('block');
});

it('auto-hides after three seconds', () => {
  showToast('Renamed');

  const element = document.getElementById('toast');
  expect(element?.style.display).toBe('block');

  vi.advanceTimersByTime(3000);
  expect(element?.style.display).toBe('none');
});

it('replaces the message and restarts the timer on a second toast', () => {
  showToast('First');
  vi.advanceTimersByTime(2000);
  showToast('Second');

  const element = document.getElementById('toast');
  expect(element?.textContent).toBe('Second');
  expect(document.querySelectorAll('#toast').length).toBe(1);

  // The first timer was cleared: 2s after "Second" it is still visible...
  vi.advanceTimersByTime(2000);
  expect(element?.style.display).toBe('block');
  // ...and hides 3s after the last toast.
  vi.advanceTimersByTime(1000);
  expect(element?.style.display).toBe('none');
});
