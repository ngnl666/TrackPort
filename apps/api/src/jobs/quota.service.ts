import { Injectable } from '@nestjs/common';
import { quotaPeriod } from '@trackport/contracts';
import { usageCounters, type Database } from '@trackport/db';
import { lt, sql } from 'drizzle-orm';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Monthly job quota (spec: "扣次數必須是原子操作"). Checking first and charging second races:
 * two requests could both see 9 used and both pass. One upsert does both — it only increments
 * while jobs_used is below the limit, and a new month starts a new row on its own.
 */
@Injectable()
export class QuotaService {
  /**
   * Charges one job inside the caller's transaction. Returns false when the quota is used up.
   * Admins (limit null) are charged without a ceiling so their usage still shows up.
   */
  async charge(tx: Tx, userId: string, limit: number | null): Promise<boolean> {
    // The first job of a month inserts without checking setWhere, so a zero quota needs this
    if (limit !== null && limit <= 0) return false;
    const { period } = quotaPeriod();
    const rows = await tx
      .insert(usageCounters)
      .values({ userId, period, jobsUsed: 1 })
      .onConflictDoUpdate({
        target: [usageCounters.userId, usageCounters.period],
        set: { jobsUsed: sql`${usageCounters.jobsUsed} + 1` },
        ...(limit === null ? {} : { setWhere: lt(usageCounters.jobsUsed, limit) }),
      })
      .returning({ jobsUsed: usageCounters.jobsUsed });
    return rows.length > 0;
  }
}
