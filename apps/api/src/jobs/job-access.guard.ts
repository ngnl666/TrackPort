import {
  createParamDecorator,
  Inject,
  Injectable,
  NotFoundException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { conversionJobs } from '@trackport/db';
import type { Request } from 'express';
import { z } from 'zod';
import type { Session } from '../auth/session.service.js';
import { JobsService } from './jobs.service.js';

type JobRow = typeof conversionJobs.$inferSelect;
type JobRequest = Request & { session?: Session; job?: JobRow };

const JobId = z.uuid();

/**
 * Runs after SessionGuard on /jobs/:id routes. Loads the job and rejects anyone but its owner
 * (or an admin) with 404, so job ids cannot be probed. Being a guard matters for SSE: it fails
 * before the handler, while a real 404 can still be sent instead of an open stream.
 */
@Injectable()
export class JobAccessGuard implements CanActivate {
  constructor(@Inject(JobsService) private readonly jobs: JobsService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<JobRequest>();
    const id = JobId.safeParse(req.params.id);
    const session = req.session;
    if (!id.success || !session) throw new NotFoundException();
    const job = await this.jobs.findForUser(id.data, session.userId, session.role === 'admin');
    if (!job) throw new NotFoundException();
    req.job = job;
    return true;
  }
}

/** Use after JobAccessGuard to get the loaded job */
export const CurrentJob = createParamDecorator((_: unknown, ctx: ExecutionContext): JobRow => {
  const job = ctx.switchToHttp().getRequest<JobRequest>().job;
  if (!job) throw new NotFoundException();
  return job;
});
