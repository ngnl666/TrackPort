/**
 * TrackPort's own mark: a list of lines turning into a play arrow (a list goes in, a playlist
 * comes out). Deliberately unlike Spotify's logo, which only appears on Spotify buttons
 */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="9" fill="var(--accent)" />
      <path d="M7 10h9M7 16h7M7 22h9" stroke="#000" strokeWidth="2.6" strokeLinecap="round" />
      <path
        d="M19 10.5v11l7-5.5z"
        fill="#000"
        stroke="#000"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}
