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

/**
 * Playlist ids the Data API can list. PL = user playlists, OLAK5uy_ = album playlists on
 * YouTube Music, RDCLAK5uy_ = YouTube Music's curated playlists, UU = a channel's uploads.
 * Other RD ids are personal mixes, and LL / WL (liked videos, watch later) are private to their
 * owner: the API cannot read either.
 */
const LISTABLE_PLAYLIST = /^(?:PL|OLAK5uy_|RDCLAK5uy_|UU)[A-Za-z0-9_-]{10,64}$/;

export type PlaylistLink = { playlistId: string } | { unsupported: true };

/**
 * A YouTube playlist in a pasted link (playlist?list=, or watch?v=...&list= copied while
 * playing one) or a bare playlist id. `unsupported` for a playlist link the API cannot read
 * (personal mixes, liked videos, watch later); null when the input is not a playlist link.
 */
export function parsePlaylistLink(input: string): PlaylistLink | null {
  const text = input.trim();
  if (LISTABLE_PLAYLIST.test(text)) return { playlistId: text };
  if (/\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!VIDEO_HOSTS.has(url.hostname.toLowerCase())) return null;
  const list = url.searchParams.get('list');
  if (!list) return null;
  return LISTABLE_PLAYLIST.test(list) ? { playlistId: list } : { unsupported: true };
}

export const playlistLink = (playlistId: string) =>
  `https://www.youtube.com/playlist?list=${playlistId}`;
