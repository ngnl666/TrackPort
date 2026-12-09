import { describe, expect, it } from 'vitest';
import { linkToVideos, playlistLine } from './playlist-source.js';

const video = (videoId: string, title: string, channel: string) => ({
  videoId,
  title,
  channel,
  durationMs: null,
});

describe('playlist source', () => {
  const videos = [
    video('v1', 'Weight of my pride', 'Pay money To my Pain - Topic'),
    video('v2', 'YOASOBI「夜に駆ける」Official Music Video', 'Ayase / YOASOBI'),
    video('v3', 'my vlog in Tokyo', 'Someone'),
    video('v4', 'Weight of my pride', 'Pay money To my Pain - Topic'),
  ];

  it("writes one line per video, with the artist's name for a Topic channel", () => {
    expect(playlistLine(videos[0]!)).toBe('Weight of my pride [channel: Pay money To my Pain]');
  });

  it('traces each parsed track back to its video, in order and at most once per video', () => {
    const tracks = [
      { raw: 'Weight of my pride [channel: Pay money To my Pain]' },
      // The parser trimmed the line, or changed spacing and width
      { raw: 'YOASOBI「夜に駆ける」Official  Music Video' },
      // The same title twice: the second track gets the second video
      { raw: 'weight of my pride [channel: pay money to my pain]' },
      // Not from any line (the vlog was skipped, this one was invented)
      { raw: 'Something else entirely' },
    ];
    expect(linkToVideos(tracks, videos)).toEqual(['v1', 'v2', 'v4', null]);
  });
});
