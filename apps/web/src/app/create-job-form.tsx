'use client';

import { LIMITS, parsePlaylistLink, UNSUPPORTED_PLAYLIST_MESSAGE } from '@trackport/contracts';
import { useActionState, useState } from 'react';
import { createJob, type CreateJobState } from './actions';

const PLACEHOLDER = `每行一首，格式不拘，例如：
周杰倫 - 晴天
告五人《愛人錯過》
Bohemian Rhapsody / Queen
03:15 YOASOBI 夜に駆ける (Official MV)

也可以只貼一個 YouTube 播放清單網址`;

const initialState: CreateJobState = { error: null };

export function CreateJobForm({ disabled }: { disabled: boolean }) {
  const [state, formAction, pending] = useActionState(createJob, initialState);
  // One key per form instance: resubmitting after an error or a double click reuses it,
  // so the API returns the same job instead of charging the quota twice
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [text, setText] = useState('');
  const lines = text.split('\n').filter((l) => l.trim() !== '').length;
  const playlist = parsePlaylistLink(text);
  const unsupported = !!playlist && 'unsupported' in playlist;
  const tooMany = !playlist && lines > LIMITS.maxTracksPerJob;

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <label htmlFor="playlist-text" className="text-sm font-medium">
        貼上歌單
      </label>
      <textarea
        id="playlist-text"
        name="text"
        rows={8}
        required
        maxLength={LIMITS.maxSourceTextLength}
        placeholder={PLACEHOLDER}
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={disabled || pending}
        className="rounded-md border border-border bg-background px-3 py-2 font-mono text-sm disabled:opacity-50"
      />
      <div className="flex items-center justify-between gap-4 text-sm">
        <span className={tooMany || unsupported ? 'text-red-600' : 'text-muted'} aria-live="polite">
          {unsupported
            ? UNSUPPORTED_PLAYLIST_MESSAGE
            : playlist
              ? `YouTube 播放清單：會讀取前 ${LIMITS.maxTracksPerJob} 支可播放的影片`
              : `${lines} / ${LIMITS.maxTracksPerJob} 行`}
        </span>
        <button
          type="submit"
          disabled={disabled || pending || lines === 0 || tooMany || unsupported}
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
