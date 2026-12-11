import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { CopySharedResponse, SharedPlaylist, ShareResponse } from '@trackport/contracts';
import type { conversionJobs } from '@trackport/db';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';
import { CurrentJob, JobAccessGuard } from './job-access.guard.js';
import { ShareService } from './share.service.js';

type JobRow = typeof conversionJobs.$inferSelect;

/** Turning a job's public page on and off: the owner only */
@Controller('jobs')
@UseGuards(SessionGuard)
export class JobShareController {
  constructor(@Inject(ShareService) private readonly shares: ShareService) {}

  @Post(':id/share')
  @UseGuards(JobAccessGuard)
  share(@CurrentSession() session: Session, @CurrentJob() job: JobRow): Promise<ShareResponse> {
    return this.shares.share(job, session.userId);
  }

  @Delete(':id/share')
  @HttpCode(204)
  @UseGuards(JobAccessGuard)
  unshare(@CurrentSession() session: Session, @CurrentJob() job: JobRow): Promise<void> {
    return this.shares.unshare(job, session.userId);
  }
}

/** The public page's data: no session, read-only */
@Controller('share')
export class ShareController {
  constructor(@Inject(ShareService) private readonly shares: ShareService) {}

  @Get(':slug')
  async get(@Param('slug') slug: string): Promise<SharedPlaylist> {
    const playlist = await this.shares.playlist(slug);
    if (!playlist) {
      throw new NotFoundException({
        code: 'share_not_found',
        message: '這個分享連結不存在或已關閉',
      });
    }
    return playlist;
  }

  /** A copy of the shared songs as the viewer's own job, to export to their accounts */
  @Post(':slug/copy')
  @UseGuards(SessionGuard)
  copy(
    @CurrentSession() session: Session,
    @Param('slug') slug: string,
  ): Promise<CopySharedResponse> {
    return this.shares.copy(slug, session.userId);
  }
}
