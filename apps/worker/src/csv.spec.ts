import type { JobTrack } from '@trackport/contracts';
import { describe, expect, it } from 'vitest';
import { tracksToCsv } from './csv.js';

const track = (over: Partial<JobTrack>): JobTrack => ({
  id: '00000000-0000-4000-8000-000000000000',
  position: 0,
  rawText: '周杰倫 - 晴天',
  artist: '周杰倫',
  title: '晴天',
  version: null,
  status: 'matched',
  youtube: {
    videoId: 'abc123',
    title: '周杰倫 Jay Chou【晴天】Official MV',
    channel: 'JVR Music',
    url: 'https://www.youtube.com/watch?v=abc123',
    score: 0.92,
    decidedBy: 'rule',
    source: 'search',
  },
  songlinkUrl: 'https://song.link/y/abc123',
  ...over,
});

describe('tracksToCsv', () => {
  it('starts with a UTF-8 BOM and uses CRLF line endings', () => {
    const csv = tracksToCsv([track({})]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.split('\r\n')).toHaveLength(3); // header, one row, trailing newline
  });

  it('quotes fields and doubles embedded quotes', () => {
    const csv = tracksToCsv([track({ title: 'Say "Hi", Bye' })]);
    expect(csv).toContain('"Say ""Hi"", Bye"');
  });

  it('keeps cells that look like formulas as text', () => {
    const csv = tracksToCsv([track({ title: '=1+1', artist: '@someone' })]);
    expect(csv).toContain(`"'=1+1"`);
    expect(csv).toContain(`"'@someone"`);
  });

  it('numbers rows from 1 and leaves missing matches empty', () => {
    const row = tracksToCsv([track({ status: 'failed', youtube: null, songlinkUrl: null })]).split(
      '\r\n',
    )[1];
    expect(row).toBe('"1","周杰倫 - 晴天","周杰倫","晴天","","failed","","",""');
  });
});
