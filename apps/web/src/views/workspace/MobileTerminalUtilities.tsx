import { useEffect, useRef, useState } from 'react';
import './MobileTerminalUtilities.css';

export interface MobileTerminalUtilitiesProps {
  panel: 'composer' | 'snippets' | 'more' | null;
  currentTerminalId: string | null;
  targetTerminalId: string | null;
  onClose(): void;
  onKey(key: string, modifiers?: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }): boolean;
  onPaste(text: string): boolean;
  onModifier(kind: 'ctrl' | 'alt' | 'shift'): void;
}

interface Snippet { id: string; name: string; content: string }
const STORAGE_KEY = 'workdeck.mobile-terminal-snippets.v1';

function loadSnippets(): Snippet[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Snippet =>
      item !== null && typeof item === 'object' &&
      typeof item.id === 'string' && typeof item.name === 'string' && typeof item.content === 'string');
  } catch { return []; }
}

const keyGroups: Array<{ name: string; keys: Array<{ label: string; key: string; modifiers?: { ctrl?: boolean; alt?: boolean; shift?: boolean }; modifier?: 'ctrl' | 'alt' | 'shift' }> }> = [
  { name: 'Modifiers', keys: ['Ctrl', 'Alt', 'Shift'].map((label) => ({ label, key: '', modifier: label.toLowerCase() as 'ctrl' | 'alt' | 'shift' })) },
  { name: 'Navigation', keys: [['↑', 'ArrowUp'], ['↓', 'ArrowDown'], ['←', 'ArrowLeft'], ['→', 'ArrowRight'], ['Home', 'Home'], ['End', 'End'], ['Page Up', 'PageUp'], ['Page Down', 'PageDown']].map(([label, key]) => ({ label: label!, key: key! })) },
  { name: 'Editing', keys: [['Escape', 'Escape'], ['Tab', 'Tab'], ['Shift+Tab', 'Tab'], ['Enter', 'Enter'], ['Backspace', 'Backspace'], ['Insert', 'Insert'], ['Delete', 'Delete']].map(([label, key]) => ({ label: label!, key: key!, ...(label === 'Shift+Tab' ? { modifiers: { shift: true } } : {}) })) },
  { name: 'Function keys', keys: Array.from({ length: 12 }, (_, i) => ({ label: `F${i + 1}`, key: `F${i + 1}` })) },
  { name: 'Common shortcuts', keys: [...['C', 'D', 'Z', 'L', 'R', 'A', 'E', 'B'].map((key) => ({ label: `Ctrl+${key}`, key, modifiers: { ctrl: true } })), { label: 'Shift+Tab', key: 'Tab', modifiers: { shift: true } }] },
];

export default function MobileTerminalUtilities({ panel, currentTerminalId, targetTerminalId, onClose, onKey, onPaste, onModifier }: MobileTerminalUtilitiesProps) {
  const [draft, setDraft] = useState('');
  const [snippets, setSnippets] = useState<Snippet[]>(loadSnippets);
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const allowed = currentTerminalId !== null && targetTerminalId === currentTerminalId;
  useEffect(() => {
    if (panel !== null) dialog.current?.focus();
  }, [panel]);
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snippets)); } catch { /* Storage can be disabled. */ }
  }, [snippets]);

  const paste = (text: string) => allowed && text.length > 0 && onPaste(text);
  const saveSnippet = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setSnippets((items) => editing
      ? items.map((item) => item.id === editing ? { ...item, name: trimmed, content } : item)
      : [...items, { id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`, name: trimmed, content }]);
    setName(''); setContent(''); setEditing(null);
  };
  const hidden = panel === null;
  return (
    <section ref={dialog} className="mt-utilities" role={hidden ? undefined : 'dialog'} aria-label={hidden ? undefined : panel === 'composer' ? 'Terminal composer' : panel === 'snippets' ? 'Terminal snippets' : 'Terminal keys'} aria-modal="false" tabIndex={-1} hidden={hidden}>
      <header className="mt-utilities-head"><strong>{panel === 'composer' ? 'Composer' : panel === 'snippets' ? 'Snippets' : 'More keys'}</strong><button type="button" className="icon ghost" aria-label="Close terminal utilities" onClick={onClose}>×</button></header>
      {!allowed && <p className="mt-utilities-warning" role="status">Select the terminal this panel was opened for before sending input.</p>}
      {panel === 'composer' && <>
        <textarea ref={textarea} aria-label="Composed terminal text" value={draft} onChange={(event) => setDraft(event.target.value)} disabled={!allowed} placeholder="Write or paste a prompt…" />
        <p className="mt-utilities-note">Shell behavior can vary by active application and paste mode. Insert does not press Enter. If clipboard access is unavailable, paste manually here using your device’s text-field paste menu.</p>
        <div className="mt-utilities-actions"><button type="button" disabled={!allowed || !draft} onClick={() => paste(draft)}>Insert</button><button type="button" className="primary" disabled={!allowed || !draft} onClick={() => { if (paste(draft)) onKey('Enter'); }}>Send + Enter</button><button type="button" disabled={!draft} onClick={() => setDraft('')}>Clear</button><button type="button" onClick={onClose}>Cancel</button></div>
      </>}
      {panel === 'snippets' && <>
        <input aria-label="Search snippets" placeholder="Search snippets" value={query} onChange={(event) => setQuery(event.target.value)} />
        <div className="mt-snippet-list">{snippets.filter((item) => `${item.name}\n${item.content}`.toLowerCase().includes(query.toLowerCase())).map((item) => <article key={item.id}>
          <strong>{item.name}</strong><pre>{item.content}</pre>
          <button type="button" disabled={!allowed || !item.content} onClick={() => paste(item.content)}>Insert</button>
          <button type="button" disabled={!allowed || !item.content} onClick={() => { if (paste(item.content)) onKey('Enter'); }}>Insert + Enter</button>
          <button type="button" aria-label={`Edit ${item.name}`} onClick={() => { setEditing(item.id); setName(item.name); setContent(item.content); }}>Edit</button>
          <button type="button" aria-label={`Delete ${item.name}`} onClick={() => setSnippets((all) => all.filter((snippet) => snippet.id !== item.id))}>Delete</button>
        </article>)}</div>
        <div className="mt-snippet-form"><input aria-label="Snippet name" placeholder="Snippet name" value={name} onChange={(event) => setName(event.target.value)} /><textarea aria-label="Snippet content" placeholder="Snippet content" value={content} onChange={(event) => setContent(event.target.value)} /><button type="button" disabled={!name.trim()} onClick={saveSnippet}>{editing ? 'Save snippet' : 'Create snippet'}</button>{editing && <button type="button" onClick={() => { setEditing(null); setName(''); setContent(''); }}>Cancel edit</button>}</div>
      </>}
      {panel === 'more' && <div className="mt-key-groups">{keyGroups.map((group) => <section key={group.name} aria-label={group.name}><h3>{group.name}</h3><div>{group.keys.map((item, index) => <button key={`${item.label}-${index}`} type="button" aria-label={item.label} disabled={!allowed} onClick={() => item.modifier ? onModifier(item.modifier) : onKey(item.key, item.modifiers)}>{item.label}</button>)}</div></section>)}</div>}
    </section>
  );
}
