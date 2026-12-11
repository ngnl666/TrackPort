'use client';

import { useSyncExternalStore } from 'react';

/**
 * 30-second previews from the iTunes Search API, looked up straight from the browser: no key,
 * CORS allowed, and each listener's own rate limit (about 20 lookups a minute), so the API
 * server never waits on it. Looked up only when someone presses play, cached per page.
 * One <audio> for the whole page: starting a song stops the one before.
 */

export type PreviewStatus = 'idle' | 'loading' | 'playing' | 'none';

interface State {
  key: string | null;
  status: PreviewStatus;
  /** 0..1 of the current preview */
  progress: number;
  /** Playing the whole list, one preview after another */
  queued: boolean;
}

export interface PreviewItem {
  key: string;
  artist: string | null;
  title: string;
}

const IDLE: State = { key: null, status: 'idle', progress: 0, queued: false };
let state: State = IDLE;
let queue: PreviewItem[] = [];
const listeners = new Set<() => void>();
const lookups = new Map<string, Promise<string | null>>();
let audio: HTMLAudioElement | null = null;
let fade: number | null = null;

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');

/** One contains the other once spaces, punctuation and case are gone */
const alike = (a: string | undefined, b: string) => {
  if (!a) return false;
  const x = normalize(a);
  const y = normalize(b);
  return x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x));
};

interface ItunesSong {
  trackName?: string;
  artistName?: string;
  previewUrl?: string;
}

async function lookup(artist: string | null, title: string): Promise<string | null> {
  const term = [artist, title].filter(Boolean).join(' ');
  // Taiwan's store first (Chinese names as written here), then the US store
  for (const country of ['TW', 'US']) {
    const url = new URL('https://itunes.apple.com/search');
    url.search = new URLSearchParams({ term, entity: 'song', limit: '10', country }).toString();
    const res = await fetch(url).catch(() => null);
    if (!res?.ok) continue;
    const { results = [] } = (await res.json().catch(() => ({}))) as { results?: ItunesSong[] };
    const playable = results.filter((r) => r.previewUrl && alike(r.trackName, title));
    // Same title and artist; else the best-ranked same title (the query had the artist too)
    const hit = playable.find((r) => !artist || alike(r.artistName, artist)) ?? playable[0];
    if (hit?.previewUrl) return hit.previewUrl;
  }
  return null;
}

function findPreview(artist: string | null, title: string) {
  const key = `${artist ?? ''}|${title}`;
  let found = lookups.get(key);
  if (!found) {
    found = lookup(artist, title);
    lookups.set(key, found);
  }
  return found;
}

function stop() {
  if (fade !== null) cancelAnimationFrame(fade);
  audio?.pause();
  queue = [];
  set(IDLE);
}

/** The next song of the list, skipping those without a preview */
function next() {
  const at = queue.findIndex((q) => q.key === state.key);
  const following = queue[at + 1];
  if (!following) return stop();
  void start(following, true);
}

/** Store previews are mastered loud: play them well below full volume */
const VOLUME = 0.15;

/** A gentle fade-in, so a preview does not start with a jolt */
function fadeIn(el: HTMLAudioElement) {
  const start = performance.now();
  el.volume = 0;
  const step = (now: number) => {
    // A frame's timestamp can be a little earlier than `start`: clamp, or the volume goes
    // negative, the setter throws and the preview stays silent
    const t = Math.min(1, Math.max(0, (now - start) / 600));
    el.volume = t * VOLUME;
    if (t < 1) fade = requestAnimationFrame(step);
  };
  fade = requestAnimationFrame(step);
}

async function start({ key, artist, title }: PreviewItem, queued: boolean) {
  if (fade !== null) cancelAnimationFrame(fade);
  audio?.pause();
  set({ key, status: 'loading', progress: 0, queued });
  const url = await findPreview(artist, title);
  if (state.key !== key) return; // another song was pressed meanwhile
  if (!url) {
    if (queued) return next();
    return set({ status: 'none' });
  }
  if (!audio) {
    audio = new Audio();
    audio.preload = 'none';
    audio.addEventListener('timeupdate', () => {
      if (audio && audio.duration > 0) set({ progress: audio.currentTime / audio.duration });
    });
    audio.addEventListener('ended', () => (state.queued ? next() : stop()));
  }
  audio.src = url;
  fadeIn(audio);
  try {
    await audio.play();
    if (state.key === key) set({ status: 'playing' });
  } catch {
    set({ status: 'none' });
  }
}

function toggle(item: PreviewItem) {
  if (state.key === item.key && state.status !== 'none' && !state.queued) return stop();
  queue = [];
  void start(item, false);
}

/** Plays the list's previews in order (the hero's play button); pressing again stops */
export function togglePlayAll(items: PreviewItem[]) {
  if (state.queued) return stop();
  queue = items;
  if (items[0]) void start(items[0], true);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;
const serverSnapshot = (): State => IDLE;

/** The preview state of one song, and a play/stop toggle for it */
export function usePreview(key: string, artist: string | null, title: string) {
  const current = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const mine = current.key === key;
  return {
    status: mine ? current.status : ('idle' as PreviewStatus),
    progress: mine ? current.progress : 0,
    toggle: () => toggle({ key, artist, title }),
  };
}

/** Which song is playing, and whether the whole list is */
export function useNowPlaying() {
  const current = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return { key: current.status === 'idle' ? null : current.key, queued: current.queued };
}

/** Stops whatever is playing (leaving the page, opening another view) */
export const stopPreview = stop;
