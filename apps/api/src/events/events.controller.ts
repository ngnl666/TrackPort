import { Controller, type MessageEvent, Sse, UseGuards } from '@nestjs/common';
import type { PingEvent } from '@trackport/contracts';
import { map, take, timer, type Observable } from 'rxjs';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';

const PING_INTERVAL_MS = 2_000;
const PING_COUNT = 30;

/**
 * 第 1 週驗收用：瀏覽器從 app. 直連 api. 的 SSE，驗證跨網域 cookie 與 Caddy 不會緩衝串流。
 * 第 2 週的 GET /jobs/:id/events 會沿用同一套設定。
 */
@Controller('events')
@UseGuards(SessionGuard)
export class EventsController {
  @Sse('ping')
  ping(@CurrentSession() session: Session): Observable<MessageEvent> {
    return timer(0, PING_INTERVAL_MS).pipe(
      take(PING_COUNT),
      map((seq) => {
        const data: PingEvent = { seq, at: new Date().toISOString(), userId: session.userId };
        return { id: String(seq), type: 'ping', data };
      }),
    );
  }
}
