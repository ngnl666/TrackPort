'use client';

import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { ambientGradient, useCoverColors } from '@/lib/cover-colors';

/** What the glow needs from a song (a job track or a shared one) */
interface AmbientTrack {
  id: string;
  coverUrl: string | null;
  youtube: { videoId: string } | null;
}

/**
 * The page's colour: the main colours of the focused (or playing) song's cover as two soft
 * glows behind the header, crossfading as you move around. Falls back to the first cover
 */
export function Ambient({ track }: { track: AmbientTrack | null }) {
  // Wait a moment before changing, so sweeping the pointer across cards does not flicker
  const [shown, setShown] = useState(track);
  useEffect(() => {
    const id = setTimeout(() => setShown(track), 160);
    return () => clearTimeout(id);
  }, [track]);
  const colors = useCoverColors(shown?.coverUrl ?? null, shown?.youtube?.videoId);
  const background = colors ? ambientGradient(colors) : null;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[640px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_25%,transparent)]"
    >
      <AnimatePresence>
        {background && (
          <motion.div
            key={background}
            initial={{ opacity: 0 }}
            animate={{ opacity: 0.5 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.9, ease: 'easeOut' }}
            className="absolute inset-0"
            style={{ background }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
