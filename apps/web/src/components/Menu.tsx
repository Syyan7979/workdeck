/**
 * Context menu with the reference's exact viewport-clamped positioning
 * (app.js showMenu): right-aligned to the anchor, flipped inside the
 * viewport with an 8px margin, opened 4px below the anchor. Closes on an
 * outside click or Escape. Fixed-position .menu styling from original.css.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/** Rectangle of the anchor element (a DOMRect subset is enough). */
export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface MenuPosition {
  left: number;
  top: number;
}

/**
 * The reference's clamp math, extracted verbatim for testing:
 *   left = max(8, min(viewport.width  - menuWidth  - 8, anchor.right - menuWidth))
 *   top  = max(8, min(viewport.height - menuHeight - 8, anchor.bottom + 4))
 */
export function menuPosition(
  anchor: AnchorRect,
  menuWidth: number,
  menuHeight: number,
  viewport: { width: number; height: number } = {
    width: window.innerWidth,
    height: window.innerHeight,
  },
): MenuPosition {
  const left = Math.max(8, Math.min(viewport.width - menuWidth - 8, anchor.right - menuWidth));
  const top = Math.max(8, Math.min(viewport.height - menuHeight - 8, anchor.bottom + 4));
  return { left, top };
}

export interface MenuProps {
  anchorRect: AnchorRect;
  onClose: () => void;
  /** Optional name for the menu container (e.g. "Terminal options"). */
  'aria-label'?: string;
  children: ReactNode;
}

export default function Menu({ anchorRect, onClose, 'aria-label': ariaLabel, children }: MenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<MenuPosition | null>(null);

  // Measure the rendered menu, then clamp it into the viewport like showMenu.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (el !== null) {
      setPosition(menuPosition(anchorRect, el.offsetWidth, el.offsetHeight));
    }
  }, [anchorRect]);

  useEffect(() => {
    // The reference closes the menu on an outside click — but the click
    // that OPENED the menu must not close it again. React 19 flushes the
    // discrete open update together with this effect's listener attach
    // before that same click finishes propagating to document, so the
    // opening click would otherwise land here and instantly close the
    // menu (browser-observed: menu added, removed ~10ms later by the very
    // click that opened it). The opening click's timeStamp always
    // predates the listener attach; every later click is genuinely
    // outside and must close.
    const openedAt = performance.now();
    const onPointerDown = (event: MouseEvent) => {
      if (event.timeStamp <= openedAt) {
        return;
      }
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('click', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('click', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  return (
    <div
      ref={menuRef}
      className="menu"
      aria-label={ariaLabel}
      style={
        position === null
          ? { visibility: 'hidden', left: 0, top: 0 }
          : { left: `${position.left}px`, top: `${position.top}px` }
      }
    >
      {children}
    </div>
  );
}
