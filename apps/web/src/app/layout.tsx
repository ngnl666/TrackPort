import type { Metadata, Viewport } from 'next';
import { Figtree } from 'next/font/google';
import Link from 'next/link';
import { Logo } from '@/components/logo';
import './globals.css';
import { Providers } from './providers';

const figtree = Figtree({
  subsets: ['latin'],
  weight: ['400', '500', '700', '800'],
  variable: '--font-figtree',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'TrackPort',
  description: '把任何形式的歌單轉成 YouTube 或 Spotify 播放清單',
};

export const viewport: Viewport = { themeColor: '#121212', colorScheme: 'dark' };

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="zh-Hant" className={`h-full antialiased ${figtree.variable}`}>
      <body className="flex min-h-full flex-col">
        <Providers>
          <header className="sticky top-0 z-30 border-b border-white/5 bg-background/70 backdrop-blur-xl">
            <nav className="mx-auto flex max-w-6xl items-center gap-6 px-4 py-3 text-sm">
              <Link href="/" className="flex items-center gap-2 font-extrabold tracking-tight">
                <Logo className="size-7" />
                <span className="text-base">TrackPort</span>
              </Link>
            </nav>
          </header>
          <main className="relative flex-1">{children}</main>
          {/* Google's OAuth verification looks for the privacy policy linked from the home page */}
          <footer className="border-t border-white/5">
            <div className="mx-auto flex max-w-6xl gap-6 px-4 py-6 text-xs text-muted">
              <span>© 2026 TrackPort</span>
              <Link href="/privacy" className="hover:text-foreground">
                隱私權政策
              </Link>
            </div>
          </footer>
        </Providers>
      </body>
    </html>
  );
}
