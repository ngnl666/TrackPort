import { cookies } from 'next/headers';
import { Suspense } from 'react';
import { fetchSession, loginUrl } from '@/lib/api';
import { AlbumMarquee } from './album-marquee';
import { CreateJobForm } from './create-job-form';
import { HeroCovers } from './hero-covers';
import { LogoutButton } from './logout-button';

const LOGIN_MESSAGES: Record<string, string> = {
  failed: '登入失敗，請再試一次。',
  expired: '登入逾時，請再試一次。',
  required: '請先登入。',
};

export default function Home({ searchParams }: PageProps<'/'>) {
  return (
    <div className="relative overflow-hidden">
      {/* Green glow behind the hero, fading into the page */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[520px] bg-gradient-to-b from-accent/25 via-accent/5 to-transparent"
      />
      <div className="mx-auto flex max-w-3xl flex-col gap-10 px-4 pt-12 pb-20 sm:pt-16">
        <section className="flex flex-col gap-6 sm:flex-row sm:items-center">
          <div className="flex-1">
            <h1 className="text-4xl leading-tight font-extrabold tracking-tight text-balance sm:text-5xl">
              任何歌曲，
              <br />
              一鍵變成播放清單
            </h1>
            <p className="mt-4 text-base text-muted">
              貼上文字、截圖或 YouTube 歌曲，自動找出每一首歌，幫你建好 YouTube 或 Spotify
              播放清單。
            </p>
          </div>
          <HeroCovers />
        </section>
        <Suspense fallback={<p className="text-muted">載入中…</p>}>
          <LoginNotice searchParams={searchParams} />
          <Account />
        </Suspense>
      </div>
    </div>
  );
}

async function LoginNotice({ searchParams }: Pick<PageProps<'/'>, 'searchParams'>) {
  const { login } = await searchParams;
  const message = typeof login === 'string' ? LOGIN_MESSAGES[login] : undefined;
  if (!message) return null;
  return (
    <p role="alert" className="rounded-lg bg-danger/15 px-4 py-3 text-sm text-danger">
      {message}
    </p>
  );
}

async function Account() {
  const session = await fetchSession((await cookies()).toString());

  if (!session) {
    return (
      <>
        <a
          href={loginUrl}
          className="inline-flex w-fit items-center rounded-full bg-accent px-8 py-3.5 text-base font-bold text-accent-ink transition hover:scale-[1.04] hover:bg-accent-hover"
        >
          使用 Google 登入
        </a>
        {/* Full width: out of the centred column, edge to edge */}
        <div className="mt-8 ml-[calc(50%-50vw)] w-screen">
          <AlbumMarquee />
        </div>
      </>
    );
  }

  const { me, usage } = session;
  const resetDate = new Date(usage.resetsAt).toLocaleDateString('zh-TW', {
    timeZone: 'Asia/Taipei',
    month: 'long',
    day: 'numeric',
  });

  return (
    <section className="flex flex-col gap-5 rounded-2xl bg-surface/90 p-5 shadow-2xl shadow-black/50 ring-1 ring-white/5 backdrop-blur sm:p-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <span
            aria-hidden
            className="grid size-10 place-items-center rounded-full bg-surface-3 text-base font-bold"
          >
            {(me.name ?? me.email).slice(0, 1).toUpperCase()}
          </span>
          <div>
            <p className="font-bold">{me.name ?? me.email}</p>
            <p className="text-sm text-muted">
              {me.email}
              {me.role === 'admin' && ' · 管理者'}
            </p>
          </div>
        </div>
        <LogoutButton />
      </div>
      <p className="w-fit rounded-full bg-surface-2 px-3 py-1 text-xs font-bold text-muted">
        {usage.remaining === null
          ? '管理者帳號不限次數'
          : usage.remaining > 0
            ? `本月剩 ${usage.remaining} 次（共 ${usage.limit} 次）`
            : `本月額度已用完，${resetDate}重置`}
      </p>
      <CreateJobForm disabled={usage.remaining === 0} />
    </section>
  );
}
