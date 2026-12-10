'use client';

import { LIMITS, parsePlaylistLink, UNSUPPORTED_PLAYLIST_MESSAGE } from '@trackport/contracts';
import { useActionState, useEffect, useState, useTransition, type FormEvent } from 'react';
import { shrinkImage } from '@/lib/shrink-image';
import { createJob, type CreateJobState } from './actions';

const PLACEHOLDER = `每行一首，格式不拘，例如：
周杰倫 - 晴天
告五人《愛人錯過》
Bohemian Rhapsody / Queen
03:15 YOASOBI 夜に駆ける (Official MV)

也可以只貼一個 YouTube 播放清單網址`;

const initialState: CreateJobState = { error: null };

interface Shot {
  name: string;
  blob: Blob;
  preview: string;
}

export function CreateJobForm({ disabled }: { disabled: boolean }) {
  const [state, formAction, pending] = useActionState(createJob, initialState);
  const [, startTransition] = useTransition();
  // One key per form instance: resubmitting after an error or a double click reuses it,
  // so the API returns the same job instead of charging the quota twice
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [text, setText] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [shrinking, setShrinking] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);

  const lines = text.split('\n').filter((l) => l.trim() !== '').length;
  const playlist = parsePlaylistLink(text);
  const unsupported = !!playlist && 'unsupported' in playlist;
  const tooMany = !playlist && lines > LIMITS.maxTracksPerJob;
  const usingShots = shots.length > 0;
  const busy = disabled || pending || shrinking;

  // Free the preview URLs when the shots change or the form goes away
  useEffect(() => () => shots.forEach((s) => URL.revokeObjectURL(s.preview)), [shots]);

  async function addFiles(files: FileList | null) {
    if (!files?.length) return;
    setImageError(null);
    const room = LIMITS.maxScreenshotsPerJob - shots.length;
    const picked = [...files].filter((f) => f.type.startsWith('image/')).slice(0, room);
    if (files.length > room) setImageError(`一次最多 ${LIMITS.maxScreenshotsPerJob} 張截圖`);
    setShrinking(true);
    try {
      const added: Shot[] = [];
      for (const file of picked) {
        try {
          const blob = await shrinkImage(file);
          added.push({ name: file.name, blob, preview: URL.createObjectURL(blob) });
        } catch {
          setImageError(`無法讀取「${file.name}」，請改用 PNG 或 JPEG 截圖`);
        }
      }
      setShots((prev) => [...prev, ...added]);
    } finally {
      setShrinking(false);
    }
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    if (!usingShots) return; // a plain form post with the text
    e.preventDefault();
    const data = new FormData();
    data.set('idempotencyKey', idempotencyKey);
    shots.forEach((s, i) => data.append('images', s.blob, `screenshot-${i + 1}.jpg`));
    startTransition(() => formAction(data));
  }

  return (
    <form action={formAction} onSubmit={onSubmit} className="flex flex-col gap-3">
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <label htmlFor="playlist-text" className="text-sm font-medium">
        貼上歌單
      </label>
      <textarea
        id="playlist-text"
        name="text"
        rows={8}
        required={!usingShots}
        maxLength={LIMITS.maxSourceTextLength}
        placeholder={PLACEHOLDER}
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={busy || usingShots}
        className="rounded-md border border-border bg-background px-3 py-2 font-mono text-sm disabled:opacity-50"
      />

      <div className="flex flex-col gap-2 text-sm">
        <label className="flex w-fit cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-1.5 hover:bg-card">
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            className="sr-only"
            disabled={busy || shots.length >= LIMITS.maxScreenshotsPerJob}
            onChange={(e) => {
              void addFiles(e.target.files);
              e.target.value = '';
            }}
          />
          {shrinking ? '處理圖片中…' : `或上傳歌單截圖（最多 ${LIMITS.maxScreenshotsPerJob} 張）`}
        </label>
        {usingShots && (
          <>
            <ul className="flex flex-wrap gap-2" aria-label="已選的截圖">
              {shots.map((s, i) => (
                <li key={s.preview} className="relative">
                  <img
                    src={s.preview}
                    alt={`截圖 ${i + 1}：${s.name}`}
                    className="h-28 w-auto rounded-md border border-border object-cover"
                  />
                  <button
                    type="button"
                    onClick={() => setShots((prev) => prev.filter((p) => p !== s))}
                    className="absolute right-1 top-1 rounded bg-background/90 px-1.5 text-xs"
                    aria-label={`移除截圖 ${i + 1}`}
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-muted">
              會用截圖建立任務（上方文字不會送出）。連續捲動的截圖可以一起上傳，重疊的歌只算一次。
            </p>
          </>
        )}
        {imageError && (
          <p role="alert" className="text-red-600">
            {imageError}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-4 text-sm">
        <span
          className={!usingShots && (tooMany || unsupported) ? 'text-red-600' : 'text-muted'}
          aria-live="polite"
        >
          {usingShots
            ? `${shots.length} / ${LIMITS.maxScreenshotsPerJob} 張截圖`
            : unsupported
              ? UNSUPPORTED_PLAYLIST_MESSAGE
              : playlist
                ? `YouTube 播放清單：會讀取前 ${LIMITS.maxTracksPerJob} 支可播放的影片`
                : `${lines} / ${LIMITS.maxTracksPerJob} 行`}
        </span>
        <button
          type="submit"
          disabled={busy || (!usingShots && (lines === 0 || tooMany || unsupported))}
          className="rounded-md bg-foreground px-4 py-2 font-medium text-background hover:opacity-90 disabled:opacity-50"
        >
          {pending ? '建立中…' : '開始轉換'}
        </button>
      </div>
      {state.error && (
        <p role="alert" className="text-sm text-red-600">
          {state.error}
        </p>
      )}
    </form>
  );
}
