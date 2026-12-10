'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { API_URL } from '@/lib/api';

export function LogoutButton() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <button
      type="button"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          await fetch(`${API_URL}/auth/logout`, { method: 'POST', credentials: 'include' });
          router.refresh();
        })
      }
      className="rounded-full border border-subtle/60 px-4 py-1.5 text-sm font-bold transition hover:scale-[1.04] hover:border-foreground disabled:opacity-50"
    >
      {pending ? '登出中…' : '登出'}
    </button>
  );
}
