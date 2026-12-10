'use client';

import { MotionConfig } from 'motion/react';

/**
 * Motion follows the system's "reduce motion" setting: transforms are dropped (cards appear
 * in place, no flying or flipping) while opacity fades stay, so nothing pops in abruptly
 */
export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={{ type: 'spring', stiffness: 380, damping: 32 }}>
      {children}
    </MotionConfig>
  );
}
