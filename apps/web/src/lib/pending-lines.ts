/**
 * The lines just sent from the home page, so the job page can show them as placeholder cards
 * while the parser works (the text itself is not part of the job response). Session-only and
 * short-lived; missing storage just means plain placeholders
 */
const KEY = 'trackport:pending-lines';
const MAX_AGE_MS = 5 * 60_000;

export function rememberPendingLines(lines: string[]) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now(), lines: lines.slice(0, 50) }));
  } catch {
    // private mode or storage blocked
  }
}

export function readPendingLines(): string[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as {
      at: number;
      lines: string[];
    } | null;
    if (!saved || Date.now() - saved.at > MAX_AGE_MS || !Array.isArray(saved.lines)) return [];
    return saved.lines.filter((l) => typeof l === 'string');
  } catch {
    return [];
  }
}
