import { useEffect, useState } from 'react';

/**
 * Viewport media-query hook for the reference's 680px mobile breakpoint
 * (the same query original.css gates `.mobile-only`/`.kbd-bar` on).
 * Environments without matchMedia (jsdom by default) report `false`.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return;
    }
    const mediaQueryList = window.matchMedia(query);
    const onChange = (): void => {
      setMatches(mediaQueryList.matches);
    };
    onChange();
    mediaQueryList.addEventListener('change', onChange);
    return () => {
      mediaQueryList.removeEventListener('change', onChange);
    };
  }, [query]);

  return matches;
}
