import {
  createParamDecorator,
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { SESSION_COOKIE, SessionService, type Session } from './session.service.js';

type AuthedRequest = Request & { session?: Session };

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(SessionService) private readonly sessions: SessionService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token: unknown = req.cookies?.[SESSION_COOKIE];
    const session = typeof token === 'string' ? await this.sessions.verifySession(token) : null;
    if (!session) throw new UnauthorizedException();
    req.session = session;
    return true;
  }
}

/** Use after SessionGuard to get the current session */
export const CurrentSession = createParamDecorator((_: unknown, ctx: ExecutionContext): Session => {
  const session = ctx.switchToHttp().getRequest<AuthedRequest>().session;
  if (!session) throw new UnauthorizedException();
  return session;
});
