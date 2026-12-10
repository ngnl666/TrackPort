import { ImageResponse } from 'next/og';
import { fetchSharedPlaylist } from '@/lib/api';

export const alt = 'TrackPort 分享的歌單';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

/** A picture as a data URL, or null when it does not load (no cover art for that release) */
async function load(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !/^image\/(jpeg|png)/.test(type)) return null;
    return `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * Noto Sans TC with only the characters on the card (a few KB): the built-in font has no
 * Chinese. Google serves TrueType to a client without a browser User-Agent
 */
async function chineseFont(text: string): Promise<ArrayBuffer | null> {
  try {
    const css = await (
      await fetch(
        `https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@800&text=${encodeURIComponent(text)}`,
        { signal: AbortSignal.timeout(4000) },
      )
    ).text();
    const src = css.match(/src: url\((.+?)\) format\('(opentype|truetype)'\)/)?.[1];
    return src
      ? await (await fetch(src, { signal: AbortSignal.timeout(4000) })).arrayBuffer()
      : null;
  } catch {
    return null;
  }
}

/** The link preview in LINE, IG, Slack…: a 2x2 cover collage and the first song titles */
export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const playlist = await fetchSharedPlaylist((await params).slug);
  const tracks = playlist?.tracks ?? [];
  const covers = (
    await Promise.all(
      tracks.slice(0, 4).map(async (t) => {
        const art = t.coverUrl ? await load(t.coverUrl) : null;
        // 320x180 without the letterbox bars of hqdefault; cropped to a square below
        return (
          art ??
          (t.youtube
            ? await load(`https://i.ytimg.com/vi/${t.youtube.videoId}/mqdefault.jpg`)
            : null)
        );
      }),
    )
  ).filter((c): c is string => !!c);
  const tiles = covers.length >= 4 ? covers.slice(0, 4) : covers.slice(0, 1);

  const heading = `${tracks.length} 首歌的歌單`;
  const lines = tracks.slice(0, 4).map((t) => [t.title, t.artist].filter(Boolean).join(' · '));
  const font = await chineseFont(`TrackPort${heading}${lines.join('')}…等首`);

  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        gap: 56,
        padding: 60,
        background: 'linear-gradient(135deg, #1f3d2b 0%, #121212 55%)',
        color: '#fff',
        fontFamily: font ? 'Noto Sans TC' : 'sans-serif',
      }}
    >
      <div
        style={{
          width: 510,
          height: 510,
          display: 'flex',
          flexWrap: 'wrap',
          borderRadius: 12,
          overflow: 'hidden',
          background: '#282828',
          boxShadow: '0 24px 60px rgba(0,0,0,.6)',
        }}
      >
        {tiles.map((src, i) => (
          // oxlint-disable-next-line jsx-a11y/alt-text -- a picture inside a generated image
          <img
            key={i}
            src={src}
            width={tiles.length === 4 ? 255 : 510}
            height={tiles.length === 4 ? 255 : 510}
            style={{ objectFit: 'cover' }}
          />
        ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, gap: 18 }}>
        <div style={{ display: 'flex', fontSize: 30, color: '#1db954', fontWeight: 800 }}>
          TrackPort
        </div>
        <div style={{ display: 'flex', fontSize: 76, fontWeight: 800, lineHeight: 1.05 }}>
          {font ? heading : `${tracks.length} songs`}
        </div>
        {font && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              fontSize: 30,
              color: '#b3b3b3',
            }}
          >
            {lines.map((line, i) => (
              <div key={i} style={{ display: 'flex' }}>
                {line.length > 22 ? `${line.slice(0, 21)}…` : line}
              </div>
            ))}
            {tracks.length > 4 && <div style={{ display: 'flex' }}>等 {tracks.length} 首</div>}
          </div>
        )}
      </div>
    </div>,
    {
      ...size,
      fonts: font ? [{ name: 'Noto Sans TC', data: font, weight: 800, style: 'normal' }] : [],
    },
  );
}
