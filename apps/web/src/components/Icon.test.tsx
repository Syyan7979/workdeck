/**
 * Icon tests: every reference icon name renders as the reference's
 * <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"> carrying the
 * sanctioned path data from design/reference/v1.1/frontend/app.js.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import Icon, { ICON_PATHS, type IconName } from './Icon';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

it('renders every named icon with the reference svg attributes', () => {
  const names = Object.keys(ICON_PATHS) as IconName[];
  expect(names.length).toBeGreaterThanOrEqual(31);

  act(() => {
    root.render(
      <div>
        {names.map((name) => (
          <Icon key={name} name={name} />
        ))}
      </div>,
    );
  });

  const svgs = container.querySelectorAll('svg.ico');
  expect(svgs.length).toBe(names.length);
  for (const svg of svgs) {
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.innerHTML.length).toBeGreaterThan(0);
  }
});

it('carries the exact reference path data', () => {
  act(() => {
    root.render(
      <div>
        <Icon name="terminal" />
        <Icon name="folder" />
        <Icon name="settings" />
        <Icon name="codefile" />
        <Icon name="download" />
      </div>,
    );
  });

  const svgs = container.querySelectorAll('svg.ico');
  expect(svgs[0]?.innerHTML).toContain('m4 6 6 6-6 6m9 0h7');
  expect(svgs[1]?.innerHTML).toContain('M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z');
  expect(svgs[2]?.innerHTML).toContain('cx="12" cy="12" r="3"');
  expect(svgs[3]?.innerHTML).toContain('M11 12l-2 2 2 2m3-4 2 2-2 2');
  expect(svgs[4]?.innerHTML).toContain('M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5');
});

it('appends custom class names after .ico', () => {
  act(() => {
    root.render(<Icon name="back" className="wd-extra" />);
  });
  const svg = container.querySelector('svg.ico.wd-extra');
  expect(svg).not.toBeNull();
  expect(svg?.innerHTML).toContain('m12 5-7 7 7 7M5 12h15');
});
