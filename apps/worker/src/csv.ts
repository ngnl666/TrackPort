import type { JobTrack } from '@trackport/contracts';

const HEADER = [
  '#',
  '原始文字',
  '歌手',
  '歌名',
  '版本',
  '狀態',
  'YouTube 影片',
  'YouTube 連結',
  'song.link',
];

/** Byte order mark: tells Excel the file is UTF-8 so Chinese titles display correctly */
const BOM = String.fromCharCode(0xfeff);

/** Leading characters that spreadsheet apps treat as the start of a formula */
const FORMULA_START = new Set(['=', '+', '-', '@', '\t', '\r']);

/**
 * Song titles come from users, so a cell that would start a formula gets an apostrophe
 * prefix and stays plain text when the CSV is opened in a spreadsheet.
 */
function quote(value: string | number | null): string {
  let text = value === null ? '' : String(value);
  if (typeof value === 'string' && FORMULA_START.has(text.charAt(0))) text = "'" + text;
  return '"' + text.split('"').join('""') + '"';
}

export function tracksToCsv(tracks: JobTrack[]): string {
  const rows = tracks.map((t) => [
    t.position + 1,
    t.rawText,
    t.artist,
    t.title,
    t.version,
    t.status,
    t.youtube?.title ?? null,
    t.youtube?.url ?? null,
    t.songlinkUrl,
  ]);
  const lines = [HEADER, ...rows].map((r) => r.map(quote).join(','));
  return BOM + lines.join('\r\n') + '\r\n';
}
