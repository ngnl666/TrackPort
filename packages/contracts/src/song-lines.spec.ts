import { describe, expect, it } from 'vitest';
import { songLines } from './song-lines.js';

// Copied from a music app: title, artist, album, a blank-looking line, then the duration
const APP_COPY = [
  'Inside Out',
  'keshi',
  'Requiem (Deluxe)',
  '',
  '  ',
  '',
  '3:58',
  '',
  'feelings',
  'starfall',
  'alone tonight',
  '',
  '2:38',
  '',
  'WESTSIDE',
  'keshi',
  'GABRIEL',
  '3:05',
  '日常',
  'OFFICIAL HIGE DANDISM',
  'Rejoice',
  '5:53',
].join('\n');

describe('songLines', () => {
  it('counts one song per line in a plain list', () => {
    expect(songLines('周杰倫 晴天\r\n五月天 倔強\n\n  蔡依林 日不落  ')).toEqual([
      '周杰倫 晴天',
      '五月天 倔強',
      '蔡依林 日不落',
    ]);
  });

  it('folds an app copy into one song per duration, labelled by its first line', () => {
    expect(songLines(APP_COPY)).toEqual(['Inside Out', 'feelings', 'WESTSIDE', '日常']);
  });

  it('keeps a last song that has no duration after it', () => {
    expect(songLines('a\nb\n3:58\nc\nd\n4:01\ne\nf')).toEqual(['a', 'c', 'e']);
  });

  it('reads hour-long durations', () => {
    expect(songLines('Mix\nDJ\n1:02:10\nSong\nArtist\n3:01')).toEqual(['Mix', 'Song']);
  });

  it('stays line by line when the text does not look like an app copy', () => {
    // A single duration line is just a line
    expect(songLines('a\nb\n3:58')).toEqual(['a', 'b', '3:58']);
    // Too many lines before a duration: a plain list that happens to contain lengths
    const long = ['1', '2', '3', '4', '5', '6', '7', '3:58', 'x', '4:00'].join('\n');
    expect(songLines(long)).toHaveLength(10);
  });

  it('finds nothing in blank text', () => {
    expect(songLines('  \n \n')).toEqual([]);
  });
});
