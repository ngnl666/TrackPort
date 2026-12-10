/**
 * Cover art for a song card. The Cover Art Archive serves a release group's front cover by id
 * (a redirect to archive.org, no API call and no key); 404 when nobody uploaded one, so clients
 * fall back to the selected video's thumbnail. Both send `Access-Control-Allow-Origin: *`.
 */
export const coverArtUrl = (releaseGroupMbid: string) =>
  `https://coverartarchive.org/release-group/${releaseGroupMbid}/front-500`;

/** 480x360 with letterbox bars on 16:9 videos: crop it (object-cover + scale) for a square */
export const youtubeThumbnail = (videoId: string) =>
  `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
