import { Inject, Injectable } from '@nestjs/common';
import { users, type Database, type User } from '@trackport/db';
import { eq } from 'drizzle-orm';
import { ENV, type Env } from '../config/env.js';
import { DB } from '../infra/tokens.js';
import type { GoogleIdentity } from './google-oauth.service.js';

@Injectable()
export class UsersService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Creates the account on first login and refreshes the profile afterwards. Listed subs become admin (removal from the list does not demote) */
  async upsertFromGoogle(identity: GoogleIdentity): Promise<User> {
    const isAdmin = this.env.ADMIN_GOOGLE_SUBS.includes(identity.sub);
    const profile = { email: identity.email, name: identity.name, avatarUrl: identity.picture };
    const [user] = await this.db
      .insert(users)
      .values({ googleSub: identity.sub, ...profile, role: isAdmin ? 'admin' : 'user' })
      .onConflictDoUpdate({
        target: users.googleSub,
        set: isAdmin ? { ...profile, role: 'admin' } : profile,
      })
      .returning();
    return user!;
  }

  async findById(id: string): Promise<User | undefined> {
    return this.db.query.users.findFirst({ where: eq(users.id, id) });
  }
}
