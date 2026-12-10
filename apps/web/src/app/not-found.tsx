import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="mx-auto flex max-w-xl flex-col items-start gap-4 px-4 pt-24 pb-24">
      <p className="text-sm font-bold text-accent">404</p>
      <h1 className="text-4xl font-extrabold tracking-tight">找不到這個頁面</h1>
      <p className="text-muted">連結可能打錯了，或分享已經關閉。</p>
      <Link
        href="/"
        className="rounded-full bg-foreground px-6 py-2.5 font-bold text-black transition hover:scale-[1.04]"
      >
        回到首頁
      </Link>
    </div>
  );
}
