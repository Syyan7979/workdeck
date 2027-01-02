import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MobileTerminalUtilities from './MobileTerminalUtilities';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
let host: HTMLDivElement;
let root: Root;
let onPaste: (text: string) => boolean;
let onKey: (key: string, modifiers?: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }) => boolean;
let onModifier: (kind: 'ctrl' | 'alt' | 'shift') => void;
let pasteSpy: ReturnType<typeof vi.fn>;
let keySpy: ReturnType<typeof vi.fn>;
const renderPanel = (panel: 'composer' | 'snippets' | 'more' | null, current = 't1', target = 't1') => act(() => root.render(<MobileTerminalUtilities panel={panel} currentTerminalId={current} targetTerminalId={target} onClose={vi.fn()} onKey={onKey} onPaste={onPaste} onModifier={onModifier} />));
const click = (selector: string) => act(() => (host.querySelector<HTMLButtonElement>(selector) ?? fail(selector)).click());
const fail = (selector: string): HTMLButtonElement => { throw new Error(`Missing ${selector}`); };
const input = (selector: string, value: string) => act(() => {
  const element = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(element.constructor.prototype, 'value')?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
});

beforeEach(() => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  pasteSpy = vi.fn<(text: string) => boolean>(() => true);
  keySpy = vi.fn<(key: string, modifiers?: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }) => boolean>(() => true);
  onModifier = vi.fn();
  onPaste = pasteSpy as unknown as (text: string) => boolean;
  onKey = keySpy as unknown as (key: string, modifiers?: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }) => boolean;
  localStorage.clear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('MobileTerminalUtilities', () => {
  it('preserves composer draft across dismissal and distinguishes insert from explicit submit', () => {
    renderPanel('composer');
    input('textarea[aria-label="Composed terminal text"]', 'first line\nsecond line');
    click('button[aria-label="Close terminal utilities"]');
    renderPanel(null); renderPanel('composer');
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Composed terminal text"]')?.value).toBe('first line\nsecond line');
    click('.mt-utilities-actions button:first-child');
    expect(pasteSpy).toHaveBeenCalledWith('first line\nsecond line');
    expect(keySpy).not.toHaveBeenCalled();
    click('.mt-utilities-actions button.primary');
    expect(keySpy).toHaveBeenCalledWith('Enter');
  });

  it('blocks composer actions when target and active terminals differ', () => {
    renderPanel('composer', 't2', 't1');
    input('textarea[aria-label="Composed terminal text"]', 'unsafe');
    expect(host.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('.mt-utilities-actions button')?.disabled).toBe(true);
    expect(pasteSpy).not.toHaveBeenCalled();
  });

  it('supports snippet create, search, multiline insert/edit/delete, and versioned storage', () => {
    renderPanel('snippets');
    input('input[aria-label="Snippet name"]', 'Deploy');
    input('textarea[aria-label="Snippet content"]', 'echo one\necho two');
    click('.mt-snippet-form button');
    expect(JSON.parse(localStorage.getItem('workdeck.mobile-terminal-snippets.v1') ?? 'null')).toMatchObject([{ name: 'Deploy', content: 'echo one\necho two' }]);
    expect(host.textContent).toContain('echo one\necho two');
    input('input[aria-label="Search snippets"]', 'absent');
    expect(host.querySelector('.mt-snippet-list article')).toBeNull();
    input('input[aria-label="Search snippets"]', 'deploy');
    click('button[aria-label="Edit Deploy"]');
    input('textarea[aria-label="Snippet content"]', 'updated\ncontent');
    click('.mt-snippet-form button');
    expect(JSON.parse(localStorage.getItem('workdeck.mobile-terminal-snippets.v1') ?? 'null')[0].content).toBe('updated\ncontent');
    click('button[aria-label="Delete Deploy"]');
    expect(JSON.parse(localStorage.getItem('workdeck.mobile-terminal-snippets.v1') ?? 'null')).toEqual([]);
  });

  it('safely ignores malformed storage and routes full key groups and shortcuts through callbacks', () => {
    localStorage.setItem('workdeck.mobile-terminal-snippets.v1', '{bad');
    renderPanel('snippets');
    expect(host.querySelector('.mt-snippet-list')?.textContent).toBe('');
    renderPanel('more');
    expect(host.querySelectorAll('.mt-key-groups button').length).toBeGreaterThan(35);
    click('.mt-key-groups button[aria-label="Ctrl+C"]');
    expect(keySpy).toHaveBeenCalledWith('C', { ctrl: true });
    click('.mt-key-groups button[aria-label="Shift+Tab"]');
    expect(keySpy).toHaveBeenCalledWith('Tab', { shift: true });
    click('.mt-key-groups button[aria-label="Ctrl"]');
    expect(onModifier).toHaveBeenCalledWith('ctrl');
    expect(keySpy).not.toHaveBeenCalledWith('Ctrl', expect.anything());
    expect(host.querySelector('[aria-label="Function keys"]')?.textContent).toContain('F12');
  });
});
