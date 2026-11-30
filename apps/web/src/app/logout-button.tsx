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
      className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-background disabled:opacity-50"
    >
      {pending ? '登出中…' : '登出'}
    </button>
  );
}
