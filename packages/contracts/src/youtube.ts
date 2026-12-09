const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const VIDEO_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
]);

/**
 * The video id in anything a user may paste: a bare id, watch?v=, youtu.be/, shorts/, embed/,
 * live/ or a YouTube Music link. Null for anything else, including other sites.
 */
export function parseVideoId(input: string): string | null {
  const text = input.trim();
  if (VIDEO_ID.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!VIDEO_HOSTS.has(url.hostname.toLowerCase())) return null;
  const candidate =
    url.hostname === 'youtu.be'
      ? url.pathname.split('/')[1]
      : (url.searchParams.get('v') ??
        /^\/(?:shorts|embed|live|v)\/([^/]+)/.exec(url.pathname)?.[1]);
  return candidate && VIDEO_ID.test(candidate) ? candidate : null;
}
