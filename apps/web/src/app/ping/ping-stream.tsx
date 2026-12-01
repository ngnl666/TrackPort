'use client';

import { PingEvent } from '@trackport/contracts';
import { useEffect, useState } from 'react';
import { API_URL } from '@/lib/api';

type Status = 'connecting' | 'open' | 'done' | 'error';

const STATUS_LABEL: Record<Status, string> = {
  connecting: '連線中…',
  open: '已連線，接收中',
  done: '30 則都收到了，測試通過',
  error: '連線失敗：請先登入，或檢查 CORS／cookie 網域設定',
};

export function PingStream() {
  const [events, setEvents] = useState<(PingEvent & { receivedAt: number })[]>([]);
  const [status, setStatus] = useState<Status>('connecting');

  useEffect(() => {
    const source = new EventSource(`${API_URL}/events/ping`, { withCredentials: true });
    let received = 0;

    source.onopen = () => setStatus('open');
    source.addEventListener('ping', (e) => {
      const event = PingEvent.parse(JSON.parse((e as MessageEvent<string>).data));
      received += 1;
      setEvents((prev) => [{ ...event, receivedAt: Date.now() }, ...prev]);
      if (event.seq === 29) {
        setStatus('done');
        source.close();
      }
    });
    // The server closes the stream after 30 events, which fires error and a reconnect; not a failure once all arrived
    source.onerror = () => {
      if (received >= 30) return;
      setStatus('error');
      source.close();
    };
    return () => source.close();
  }, []);

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium" aria-live="polite">
        {STATUS_LABEL[status]}（已收到 {events.length} 則）
      </p>
      <ol className="divide-y divide-border rounded-lg border border-border bg-card font-mono text-xs">
        {events.map((e) => (
          <li key={e.seq} className="flex justify-between px-3 py-1.5">
            <span>#{e.seq}</span>
            <span className="text-muted">
              伺服器 {new Date(e.at).toLocaleTimeString('zh-TW')} · 延遲{' '}
              {Math.max(0, e.receivedAt - new Date(e.at).getTime())} ms
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
