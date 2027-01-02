// @vitest-environment node
/**
 * PWA/mobile asset validation: the manifest is a real standalone web app
 * manifest with existing valid PNG icons of the declared sizes, index.html
 * wires manifest/theme/apple/icon metadata while keeping viewport-fit=cover,
 * and app.css carries the ≤680px visualViewport/safe-area overrides without
 * touching the sanctioned original.css copy.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const publicDir = fileURLToPath(new URL('../../public/', import.meta.url));
const webDir = fileURLToPath(new URL('../../', import.meta.url));

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface Manifest {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
}

function readPngSize(file: string): { width: number; height: number } {
  const header = readFileSync(file).subarray(0, 24);
  expect(header.subarray(0, 8).toString('hex'), `${file} must be a PNG`).toBe('89504e470d0a1a0a');
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

function resolvePublicAsset(src: string): string {
  expect(src.startsWith('/')).toBe(true);
  const relative = src.slice(1).split('/').map((part) => decodeURIComponent(part));
  const resolved = path.resolve(publicDir, ...relative);
  expect(resolved.startsWith(path.resolve(publicDir))).toBe(true);
  return resolved;
}

describe('PWA manifest and icons', () => {
  const manifestPath = path.join(publicDir, 'manifest.webmanifest');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;

  it('declares a standalone installable app at / with the approved colors', () => {
    expect(manifest.name).toBe('Workdeck');
    expect(manifest.short_name).toBe('Workdeck');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBe('#111318');
    expect(manifest.theme_color).toBe('#111318');
  });

  it('lists existing valid 192/512 PNG icons plus a maskable purpose icon', () => {
    const icons = manifest.icons;
    expect(Array.isArray(icons)).toBe(true);
    const declared = icons.map((icon) => {
      expect(icon.type).toBe('image/png');
      const file = resolvePublicAsset(icon.src);
      expect(existsSync(file), `${icon.src} must exist`).toBe(true);
      expect(statSync(file).size).toBeGreaterThan(0);
      const [declaredWidth, declaredHeight] = icon.sizes.split('x').map((part) => Number(part));
      const png = readPngSize(file);
      expect(png).toEqual({ width: declaredWidth, height: declaredHeight });
      return icon;
    });
    expect(declared.some((icon) => icon.sizes === '192x192')).toBe(true);
    expect(declared.some((icon) => icon.sizes === '512x512')).toBe(true);
    expect(declared.some((icon) => (icon.purpose ?? '').split(/\s+/).includes('maskable'))).toBe(true);
  });

  it('provides the referenced apple-touch icon and /sw.js in public assets', () => {
    const apple = path.join(publicDir, 'icons/apple-touch-icon.png');
    expect(existsSync(apple)).toBe(true);
    expect(readPngSize(apple)).toEqual({ width: 180, height: 180 });
    const sw = path.join(publicDir, 'sw.js');
    expect(existsSync(sw)).toBe(true);
    expect(statSync(sw).size).toBeGreaterThan(0);
  });
});

describe('index.html PWA metadata', () => {
  const html = readFileSync(path.join(webDir, 'index.html'), 'utf8');

  it('links the manifest, theme color, terminal favicon and apple metadata while keeping viewport-fit=cover', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest">');
    expect(html).toContain('<meta name="theme-color" content="#111318">');
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Workdeck">');
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/terminal.svg">');
    expect(existsSync(path.join(publicDir, 'terminal.svg'))).toBe(true);
    expect(readFileSync(path.join(publicDir, 'terminal.svg'), 'utf8')).toContain(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 6 6-6 6m9 0h7"/></svg>',
    );
  });
});

describe('mobile keyboard/safe-area CSS overrides', () => {
  const appCss = readFileSync(path.join(webDir, 'src/styles/app.css'), 'utf8');
  const originalCss = readFileSync(path.join(webDir, 'src/styles/original.css'), 'utf8');

  it('scopes mobile layout to narrow or coarse-pointer viewports up to 1200px', () => {
    const mediaStart = appCss.indexOf(
      '@media (max-width: 680px), (pointer: coarse) and (max-width: 1200px)',
    );
    expect(mediaStart).toBeGreaterThanOrEqual(0);
    const mobileBlock = appCss.slice(mediaStart);
    expect(mobileBlock).toContain('height: var(--wd-viewport-height, 100dvh)');
    expect(mobileBlock).toContain('env(safe-area-inset-bottom)');
    expect(mobileBlock).toContain('calc(54px + env(safe-area-inset-top))');
    expect(mobileBlock).toContain('.topbar.landing');
    expect(mobileBlock).toContain('.settings-dialog');
    expect(mobileBlock).toContain('padding-top: env(safe-area-inset-top)');
    expect(mobileBlock).toContain('.workspace.mobile-terminal .terminal-pane');
    expect(mobileBlock).toContain('.artifact-feed');
    expect(mobileBlock).toContain('max-width: 100%');
  });

  it('enables native vertical touch scrolling only on the focused terminal viewport', () => {
    const mediaStart = appCss.indexOf(
      '@media (max-width: 680px), (pointer: coarse) and (max-width: 1200px)',
    );
    const mobileBlock = appCss.slice(mediaStart);
    const terminalViewportRule = mobileBlock.match(
      /\.workspace\.mobile-terminal \.wd-term-pane\[data-wd-buffer="normal"\] \.wd-term-host \.xterm-viewport\s*\{([^}]*)\}/,
    );
    expect(terminalViewportRule).not.toBeNull();
    const declarations = terminalViewportRule?.[1] ?? '';
    expect(declarations).toContain('overflow-y: auto');
    expect(declarations).toContain('-webkit-overflow-scrolling: touch');
    expect(declarations).toContain('touch-action: pan-y');

    const alternateViewportRule = mobileBlock.match(
      /\.workspace\.mobile-terminal \.wd-term-pane\[data-wd-buffer="alternate"\] \.wd-term-host \.xterm-viewport\s*\{([^}]*)\}/,
    );
    expect(alternateViewportRule?.[1]).toContain('touch-action: none');
  });

  it('constrains the terminal host and xterm to the available pane width', () => {
    expect(appCss).toMatch(/\.wd-term-host\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
    expect(appCss).toMatch(/\.wd-term-host \.xterm\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
  });

  it('bundles regular and bold Noto Sans Mono faces for the terminal', () => {
    expect(appCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*'Workdeck Noto Sans Mono'[^}]*NotoSansMono-Regular\.woff[^}]*font-weight:\s*400/s);
    expect(appCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*'Workdeck Noto Sans Mono'[^}]*NotoSansMono-Bold\.woff[^}]*font-weight:\s*700/s);
    expect(existsSync(path.join(publicDir, 'fonts/NotoSansMono-Regular.woff'))).toBe(true);
    expect(existsSync(path.join(publicDir, 'fonts/NotoSansMono-Bold.woff'))).toBe(true);
  });

  it('bundles Unicode and Nerd Font terminal fallback assets with their license', () => {
    const serviceWorker = readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
    expect(appCss).toContain("font-family: 'Workdeck TUI Symbols'");
    expect(appCss).toContain("url('/fonts/NotoSansSymbols2-Subset.woff')");
    expect(appCss).toContain("font-family: 'Workdeck Nerd Font'");
    expect(appCss).toContain("url('/fonts/JetBrainsMonoNerdFontMono-Subset.woff')");
    expect(appCss).toContain('unicode-range: U+2300-27FF');
    expect(appCss).toContain('unicode-range: U+E0A0-E0FF, U+F0000-F1AFF');
    expect(serviceWorker).toContain("new Set(['script', 'style', 'font', 'image', 'manifest'])");
    for (const asset of [
      'fonts/NotoSansSymbols2-Subset.woff',
      'fonts/JetBrainsMonoNerdFontMono-Subset.woff',
      'fonts/LICENSE-NotoSansSymbols2.txt',
      'fonts/LICENSE-JetBrainsMonoNerdFont.txt',
    ]) {
      const file = path.join(publicDir, asset);
      expect(existsSync(file), `${asset} must be included in the PWA public assets`).toBe(true);
      expect(statSync(file).size).toBeGreaterThan(0);
    }
    expect(readFileSync(path.join(publicDir, 'fonts/LICENSE-JetBrainsMonoNerdFont.txt'), 'utf8')).toContain(
      'SIL OPEN FONT LICENSE Version 1.1',
    );
  });

  it('configures xterm to use Noto first, then the symbol and Nerd Font fallbacks', () => {
    const terminalPane = readFileSync(path.join(webDir, 'src/terminal/TerminalPane.tsx'), 'utf8');
    expect(terminalPane).toMatch(
      /const TERMINAL_FONT_FAMILY\s*=\s*[\s\S]*?"Workdeck Noto Sans Mono", "Workdeck TUI Symbols", "Workdeck Nerd Font", monospace/,
    );
    expect(terminalPane).toContain('document.fonts.load(`400 ${terminal.fontPx}px "Workdeck TUI Symbols"`');
    expect(terminalPane).toContain('document.fonts.load(`400 ${terminal.fontPx}px "Workdeck Nerd Font"`');
  });

  it('leaves the sanctioned original.css copy free of G5 overrides', () => {
    expect(originalCss).not.toContain('--wd-viewport-height');
    expect(originalCss).not.toContain('overscroll-behavior');
  });
});
