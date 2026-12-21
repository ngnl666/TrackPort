'use client';

import {
  LIMITS,
  parsePlaylistLink,
  songLines,
  UNSUPPORTED_PLAYLIST_MESSAGE,
} from '@trackport/contracts';
import {
  useActionState,
  useEffect,
  useRef,
  useState,
  useTransition,
  type DragEvent,
  type FormEvent,
} from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { rememberPendingLines } from '@/lib/pending-lines';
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
  const [dragging, setDragging] = useState(false);

  const lines = text.split('\n').filter((l) => l.trim() !== '').length;
  // Songs, not lines: a list copied from a music app takes several lines per song
  const songs = songLines(text);
  const playlist = parsePlaylistLink(text);
  const unsupported = !!playlist && 'unsupported' in playlist;
  const tooMany = !playlist && songs.length > LIMITS.maxTracksPerJob;
  const usingShots = shots.length > 0;
  const busy = disabled || pending || shrinking;

  // Free the preview URLs when the shots change or the form goes away
  useEffect(() => () => shots.forEach((s) => URL.revokeObjectURL(s.preview)), [shots]);

  async function addFiles(input: FileList | File[] | null) {
    const files = [...(input ?? [])].filter((f) => f.type.startsWith('image/'));
    if (files.length === 0) return;
    setImageError(null);
    const room = LIMITS.maxScreenshotsPerJob - shots.length;
    const picked = files.slice(0, room);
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

  // A screenshot pasted anywhere on the page (⌘V / Ctrl+V), e.g. straight from the system's
  // screenshot tool. Pastes without an image (text into the box) behave as usual. The listener
  // lives on window, so it calls the latest addFiles through a ref (it reads shots.length)
  const addFilesRef = useRef(addFiles);
  useEffect(() => {
    addFilesRef.current = addFiles;
  });
  useEffect(() => {
    if (disabled) return;
    const onPaste = (e: ClipboardEvent) => {
      const images = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (images.length === 0) return;
      e.preventDefault();
      void addFilesRef.current(images);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [disabled]);

  /** Screenshots dragged onto the form */
  function onDragOver(e: DragEvent<HTMLFormElement>) {
    if (busy || ![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault();
    setDragging(true);
  }
  function onDrop(e: DragEvent<HTMLFormElement>) {
    if (busy || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    setDragging(false);
    void addFiles(e.dataTransfer.files);
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    // The job page shows these as placeholder cards until the parser answers
    rememberPendingLines(usingShots ? [] : songs);
    if (!usingShots) return; // a plain form post with the text
    e.preventDefault();
    const data = new FormData();
    data.set('idempotencyKey', idempotencyKey);
    shots.forEach((s, i) => data.append('images', s.blob, `screenshot-${i + 1}.jpg`));
    startTransition(() => formAction(data));
  }

  const submittedLines = songs.slice(0, 12);

  return (
    <form
      action={formAction}
      onSubmit={onSubmit}
      onDragOver={onDragOver}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      className={`flex flex-col gap-4 rounded-xl transition ${dragging ? 'outline-2 outline-offset-4 outline-dashed outline-accent' : ''}`}
    >
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      {usingShots ? (
        <p className="text-sm font-bold">歌單截圖</p>
      ) : (
        <label htmlFor="playlist-text" className="text-sm font-bold">
          貼上歌單
        </label>
      )}
      {/* Screenshots in: the text box folds away (what was typed stays in state) and comes back
          once the last screenshot is removed. The negative margin folds the form's gap too, so
          nothing jumps when the box unmounts */}
      <AnimatePresence initial={false}>
        {!usingShots && (
          <motion.div
            key="text"
            initial={{ height: 0, opacity: 0, marginBottom: '-1rem' }}
            animate={{ height: 'auto', opacity: 1, marginBottom: 0 }}
            exit={{ height: 0, opacity: 0, marginBottom: '-1rem' }}
            transition={{ type: 'spring', stiffness: 300, damping: 34 }}
            className="relative overflow-hidden"
          >
            <textarea
              id="playlist-text"
              name="text"
              rows={8}
              required
              maxLength={LIMITS.maxSourceTextLength}
              placeholder={PLACEHOLDER}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={busy}
              className={`block w-full resize-y rounded-lg border border-transparent bg-surface-2 px-4 py-3 font-mono text-sm leading-relaxed transition placeholder:text-subtle hover:border-surface-3 focus:border-foreground/40 focus:outline-none disabled:opacity-50 ${
                pending && submittedLines.length > 0 ? 'invisible' : ''
              }`}
            />
            {/* Sent: each line turns into a card on its way to the job page */}
            <AnimatePresence>
              {pending && submittedLines.length > 0 && <SubmittedLines lines={submittedLines} />}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="flex flex-col gap-2 text-sm">
        <label className="flex w-fit cursor-pointer items-center gap-2 rounded-full border border-subtle/60 px-4 py-1.5 font-bold transition hover:scale-[1.03] hover:border-foreground">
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
          {shrinking
            ? '處理圖片中…'
            : usingShots
              ? `加入更多截圖（最多 ${LIMITS.maxScreenshotsPerJob} 張）`
              : `或上傳歌單截圖（最多 ${LIMITS.maxScreenshotsPerJob} 張）`}
        </label>
        {!usingShots && (
          <p className="text-xs text-subtle">
            也可以直接貼上截圖（<kbd>⌘</kbd> <kbd>V</kbd>／<kbd>Ctrl</kbd> <kbd>V</kbd>）或拖進來。
          </p>
        )}
        {usingShots && (
          <>
            <ul className="flex flex-wrap gap-3" aria-label="已選的截圖">
              <AnimatePresence initial={false}>
                {shots.map((s, i) => (
                  <motion.li
                    key={s.preview}
                    layout
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.8 }}
                    className="relative"
                  >
                    <img
                      src={s.preview}
                      alt={`截圖 ${i + 1}：${s.name}`}
                      className="h-28 w-auto rounded-lg object-cover shadow-lg shadow-black/40"
                    />
                    <button
                      type="button"
                      onClick={() => setShots((prev) => prev.filter((p) => p !== s))}
                      className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-full bg-black/70 text-xs"
                      aria-label={`移除截圖 ${i + 1}`}
                    >
                      ✕
                    </button>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
              <p className="text-subtle">連續捲動的截圖可一併上傳，重複曲目會自動合併</p>
              {/* An action instead of an explanation: dropping the screenshots brings the text
                  box back, with what was typed still in it */}
              <button
                type="button"
                onClick={() => setShots([])}
                disabled={busy}
                className="font-bold text-muted underline-offset-4 transition hover:text-foreground hover:underline disabled:opacity-40"
              >
                {lines > 0 ? `改回文字（保留 ${lines} 行）` : '改用文字輸入'}
              </button>
            </div>
          </>
        )}
        {imageError && (
          <p role="alert" className="text-danger">
            {imageError}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-4 text-sm">
        <span
          className={!usingShots && (tooMany || unsupported) ? 'text-danger' : 'text-subtle'}
          aria-live="polite"
        >
          {usingShots
            ? `${shots.length} / ${LIMITS.maxScreenshotsPerJob} 張截圖`
            : unsupported
              ? UNSUPPORTED_PLAYLIST_MESSAGE
              : playlist
                ? `YouTube 播放清單：會讀取前 ${LIMITS.maxTracksPerJob} 支可播放的影片`
                : `${songs.length} / ${LIMITS.maxTracksPerJob} 首`}
        </span>
        <motion.button
          type="submit"
          whileTap={{ scale: 0.96 }}
          disabled={busy || (!usingShots && (lines === 0 || tooMany || unsupported))}
          className="rounded-full bg-accent px-7 py-3 text-base font-bold text-accent-ink transition hover:scale-[1.04] hover:bg-accent-hover disabled:scale-100 disabled:opacity-40"
        >
          {pending ? '建立中…' : '開始轉換'}
        </motion.button>
      </div>
      {state.error && (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      )}
    </form>
  );
}

/**
 * The sent lines, first as text where they were typed, then folding into a grid of small
 * cards (a layout animation between the two arrangements) while the server creates the job
 */
function SubmittedLines({ lines }: { lines: string[] }) {
  const [asCards, setAsCards] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setAsCards(true));
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <motion.ul
      aria-hidden
      exit={{ opacity: 0 }}
      className={`absolute inset-0 overflow-hidden rounded-lg bg-surface-2 p-3 ${
        asCards ? 'grid grid-cols-4 content-start gap-2 sm:grid-cols-6' : 'flex flex-col gap-0.5'
      }`}
    >
      {lines.map((line, i) => (
        <motion.li
          key={i}
          layout
          transition={{ type: 'spring', stiffness: 260, damping: 26, delay: i * 0.035 }}
          className={
            asCards
              ? 'flex aspect-square items-end overflow-hidden rounded-md bg-surface-3 p-1.5 text-[10px] leading-tight font-bold text-muted shadow-lg shadow-black/40'
              : 'truncate px-1 font-mono text-sm leading-relaxed'
          }
        >
          <motion.span layout="position" className="line-clamp-3">
            {line}
          </motion.span>
        </motion.li>
      ))}
    </motion.ul>
  );
}
