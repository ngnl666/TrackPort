/** A line that is only a track length, as music apps print it: 3:58, 1:02:10 */
const DURATION = /^\d{1,2}:\d{2}(?::\d{2})?$/;
/** Lines one song takes in an app copy (title, artist, album, plays…); more means not that format */
const MAX_GROUP = 6;

/**
 * One label per song the pasted text probably holds: the song limit on POST /jobs, and the
 * placeholder cards before the parser answers. A plain list is one song per line. A list copied
 * from a music app puts each song's columns on separate lines, each song ending with its
 * duration ("Inside Out / keshi / Requiem (Deluxe) / 3:58"): with two or more duration lines,
 * each run of lines up to a duration counts as one song, labelled by its first line. A guess
 * about the shape only; the parser decides what the songs really are.
 */
export function songLines(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.filter((l) => DURATION.test(l)).length < 2) return lines;

  const groups: string[][] = [[]];
  for (const line of lines) {
    if (DURATION.test(line)) groups.push([]);
    else groups.at(-1)!.push(line);
  }
  const songs = groups.filter((g) => g.length > 0);
  if (songs.some((g) => g.length > MAX_GROUP)) return lines;
  return songs.map((g) => g[0]!);
}
