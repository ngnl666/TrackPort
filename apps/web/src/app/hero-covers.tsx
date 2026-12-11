'use client';

import { motion } from 'motion/react';

/** Made-up album covers, drawn with gradients: no real artwork on the landing page */
const COVERS = [
  { from: '#ff7a1a', to: '#5c1d00', rotate: -10, x: -64, y: 18, label: 'Lo-fi' },
  { from: '#e8115b', to: '#4a0a24', rotate: 6, x: 0, y: -6, label: 'Pop' },
  { from: '#509bf5', to: '#14305c', rotate: 16, x: 62, y: 22, label: 'Indie' },
];

/** The hero's stack of covers: they fan out on load and drift a little */
export function HeroCovers() {
  return (
    <div aria-hidden className="relative mx-auto h-44 w-56 shrink-0 sm:h-52 sm:w-64">
      {COVERS.map((c, i) => (
        <motion.div
          key={c.label}
          initial={{ opacity: 0, x: 0, y: 40, rotate: 0, scale: 0.8 }}
          animate={{ opacity: 1, x: c.x, y: c.y, rotate: c.rotate, scale: 1 }}
          transition={{ type: 'spring', stiffness: 120, damping: 14, delay: 0.15 + i * 0.12 }}
          whileHover={{ y: c.y - 10, rotate: c.rotate * 0.6 }}
          className="absolute top-4 left-1/2 -ml-16 flex size-32 items-end rounded-lg p-3 shadow-2xl shadow-black/60 sm:size-36"
          style={{
            background: `linear-gradient(135deg, ${c.from}, ${c.to})`,
            zIndex: i === 1 ? 2 : 1,
          }}
        >
          <span className="text-lg font-extrabold tracking-tight text-white/90">{c.label}</span>
        </motion.div>
      ))}
    </div>
  );
}
