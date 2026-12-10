'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** Rows rendered before the browser has measured anything (server render, first paint) */
const INITIAL_ROWS = 20;

/**
 * Virtual scrolling for a list that scrolls with the page (no inner scroll box). Only the rows
 * near the viewport are rendered; spacers keep the list's full height, so the scrollbar and
 * page layout stay right. Rows have different heights (the open review row is several times
 * taller), so each rendered row is measured with a ResizeObserver and unmeasured rows count as
 * `estimate` px.
 */
export function useWindowVirtual({
  keys,
  estimate,
  overscan = 6,
  enabled,
}: {
  keys: string[];
  estimate: number;
  overscan?: number;
  enabled: boolean;
}) {
  const listRef = useRef<HTMLOListElement | null>(null);
  const heights = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0);
  /** The viewport in list coordinates (px from the list's top), once known */
  const [viewport, setViewport] = useState<{ top: number; bottom: number } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const update = () => {
      const el = listRef.current;
      if (!el) return;
      const top = -el.getBoundingClientRect().top;
      setViewport({ top, bottom: top + window.innerHeight });
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [enabled]);

  const observer = useMemo(
    () =>
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((entries) => {
            let changed = false;
            for (const entry of entries) {
              const key = (entry.target as HTMLElement).dataset.key;
              const height =
                entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
              if (key && Math.abs((heights.current.get(key) ?? -1) - height) > 0.5) {
                heights.current.set(key, height);
                changed = true;
              }
            }
            if (changed) setMeasured((n) => n + 1);
          }),
    [],
  );
  useEffect(() => () => observer?.disconnect(), [observer]);

  /** Ref callback for each rendered row (needs data-key); stops observing when it unmounts */
  const measure = useCallback(
    (el: HTMLElement | null) => {
      if (!el || !observer) return;
      observer.observe(el);
      return () => observer.unobserve(el);
    },
    [observer],
  );

  // Row i spans offsets[i]..offsets[i + 1]
  const offsets = useMemo(() => {
    const out = [0];
    for (const key of keys) out.push(out.at(-1)! + (heights.current.get(key) ?? estimate));
    return out;
    // `measured` changes whenever a height does
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, estimate, measured]);

  let start = 0;
  let end = keys.length;
  if (enabled) {
    if (viewport) {
      const first = offsets.findIndex((_, i) => offsets[i + 1]! > viewport.top);
      const last = offsets.findIndex((o) => o >= viewport.bottom);
      start = Math.max(0, (first === -1 ? keys.length : first) - overscan);
      end = Math.min(keys.length, (last === -1 ? keys.length : last) + overscan);
    } else {
      end = Math.min(keys.length, INITIAL_ROWS);
    }
  }

  return {
    listRef,
    measure,
    start,
    end,
    padTop: offsets[start]!,
    padBottom: offsets.at(-1)! - offsets[end]!,
    isRendered: (index: number) => index >= start && index < end,
    /** Scrolls the page so row `index` sits a third of the way down the viewport */
    scrollToIndex(index: number) {
      const el = listRef.current;
      if (!el) return;
      const listTop = el.getBoundingClientRect().top + window.scrollY;
      window.scrollTo({ top: listTop + offsets[index]! - window.innerHeight / 3 });
    },
  };
}
