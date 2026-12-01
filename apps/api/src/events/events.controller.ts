import { Controller, type MessageEvent, Sse, UseGuards } from '@nestjs/common';
import type { PingEvent } from '@trackport/contracts';
import { map, take, timer, type Observable } from 'rxjs';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';

const PING_INTERVAL_MS = 2_000;
const PING_COUNT = 30;

/**
 * Week 1 acceptance check: the browser on app. opens SSE directly against api. to verify the
 * cross-subdomain cookie and that Caddy does not buffer the stream.
 * GET /jobs/:id/events (week 2) reuses the same setup.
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
