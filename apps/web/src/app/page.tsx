import { cookies } from 'next/headers';
import { Suspense } from 'react';
import { fetchSession, loginUrl } from '@/lib/api';
import { CreateJobForm } from './create-job-form';
import { LogoutButton } from './logout-button';

const LOGIN_MESSAGES: Record<string, string> = {
  failed: '登入失敗，請再試一次。',
  expired: '登入逾時，請再試一次。',
  required: '請先登入。',
};

export default function Home({ searchParams }: PageProps<'/'>) {
  return (
    <div className="flex flex-col gap-8">
      <section>
        <h1 className="text-2xl font-semibold">TrackPort</h1>
        <p className="mt-2 text-muted">
          把文字、截圖或 YouTube 歌單轉成 YouTube 或 Spotify 播放清單。
        </p>
      </section>
      <Suspense fallback={<p className="text-muted">載入中…</p>}>
        <LoginNotice searchParams={searchParams} />
        <Account />
      </Suspense>
    </div>
  );
}

async function LoginNotice({ searchParams }: Pick<PageProps<'/'>, 'searchParams'>) {
  const { login } = await searchParams;
  const message = typeof login === 'string' ? LOGIN_MESSAGES[login] : undefined;
  if (!message) return null;
  return (
    <p
      role="alert"
      className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
    >
      {message}
    </p>
  );
}

async function Account() {
  const session = await fetchSession((await cookies()).toString());

  if (!session) {
    return (
      <a
        href={loginUrl}
        className="inline-flex w-fit items-center rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background hover:opacity-90"
      >
        使用 Google 登入
      </a>
    );
  }

  const { me, usage } = session;
  const resetDate = new Date(usage.resetsAt).toLocaleDateString('zh-TW', {
    timeZone: 'Asia/Taipei',
    month: 'long',
    day: 'numeric',
  });

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-border bg-card p-5">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="font-medium">{me.name ?? me.email}</p>
          <p className="text-sm text-muted">
            {me.email}
            {me.role === 'admin' && ' · 管理者'}
          </p>
        </div>
        <LogoutButton />
      </div>
      <p className="text-sm">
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
