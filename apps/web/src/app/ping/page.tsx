import type { Metadata } from 'next';
import { PingStream } from './ping-stream';

export const metadata: Metadata = { title: 'SSE 連線測試 · TrackPort' };

export default function PingPage() {
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">SSE 連線測試</h1>
      <p className="text-sm text-muted">
        瀏覽器直接連到 API 的 <code>/events/ping</code>，每 2 秒收到一則事件，共 30 則。
        收得到代表跨網域 cookie 有帶上，而且反向代理沒有把串流緩衝住。
      </p>
      <PingStream />
    </div>
  );
}
