import {
  and,
  canonicalTracks,
  desc,
  eq,
  mappingVotes,
  platformMappings,
  sql,
  trackAliases,
  trackCandidates,
  type Database,
} from '@trackport/db';
import type { Redis } from 'ioredis';

export type DecidedBy = 'rule' | 'llm' | 'user';

export interface MappedVideo {
  canonicalTrackId: string;
  videoId: string;
  /** Display fields from the candidate that was chosen when the mapping was made */
  title: string;
  channel: string | null;
  confidence: number;
  source: DecidedBy;
}

export interface CanonicalInput {
  mbid: string | null;
  isrc: string | null;
  artist: string;
  title: string;
  durationMs: number | null;
  /** For the cover; MusicBrainz tracks only */
  releaseGroupMbid?: string | null;
}

export interface MappingStore {
  /** Lookup 1: by normalized artist|title. Returns the canonical id even when it has no mapping */
  findByAlias(key: string): Promise<{ canonicalTrackId: string; video: MappedVideo | null } | null>;
  /** Lookup 2: by canonical track, once MusicBrainz has identified the recording */
  findByCanonical(canonicalTrackId: string): Promise<MappedVideo | null>;
  /** The canonical track for a MusicBrainz recording (or a bare artist/title), created if new */
  upsertCanonical(input: CanonicalInput): Promise<string>;
  linkAlias(key: string, canonicalTrackId: string): Promise<void>;
  /** Write a decided match back so the next time this song costs nothing */
  save(mapping: MappedVideo, aliasKeys: string[]): Promise<void>;
  /** The video this user picked by hand for the track, if any; beats the shared mapping for them */
  findUserChoice(canonicalTrackId: string, userId: string): Promise<MappedVideo | null>;
  /** Records the user's pick (one per user and track) and returns how many users picked that video */
  vote(userId: string, canonicalTrackId: string, videoId: string): Promise<number>;
}

export const MAPPING_STORE = Symbol.for('trackport.mapping-store');

const HOT_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Spec key layout: map:{platform}:{normalized_artist}:{normalized_title} */
const hotKey = (aliasKey: string) => `map:youtube:${aliasKey.replace('|', ':')}`;

/** PostgreSQL is the source of truth; Redis holds a 30-day hot copy of alias -> video */
export class PgMappingStore implements MappingStore {
  constructor(
    private readonly db: Database,
    private readonly redis: Redis,
  ) {}

  async findByAlias(key: string) {
    const cached = await this.redis.get(hotKey(key));
    if (cached) {
      const video = JSON.parse(cached) as MappedVideo;
      return { canonicalTrackId: video.canonicalTrackId, video };
    }
    const alias = await this.db.query.trackAliases.findFirst({
      where: eq(trackAliases.aliasKey, key),
    });
    if (!alias) return null;
    const video = await this.findByCanonical(alias.canonicalTrackId);
    if (video) await this.redis.set(hotKey(key), JSON.stringify(video), 'EX', HOT_TTL_SECONDS);
    return { canonicalTrackId: alias.canonicalTrackId, video };
  }

  async findByCanonical(canonicalTrackId: string): Promise<MappedVideo | null> {
    const mapping = await this.db.query.platformMappings.findFirst({
      where: and(
        eq(platformMappings.canonicalTrackId, canonicalTrackId),
        eq(platformMappings.platform, 'youtube'),
      ),
    });
    if (!mapping) return null;
    const shown = await this.displayFields(mapping.externalId);
    return {
      canonicalTrackId,
      videoId: mapping.externalId,
      ...shown,
      confidence: mapping.confidence,
      source: mapping.source,
    };
  }

  async findUserChoice(canonicalTrackId: string, userId: string): Promise<MappedVideo | null> {
    const vote = await this.db.query.mappingVotes.findFirst({
      where: and(
        eq(mappingVotes.userId, userId),
        eq(mappingVotes.platform, 'youtube'),
        eq(mappingVotes.canonicalTrackId, canonicalTrackId),
      ),
    });
    if (!vote) return null;
    return {
      canonicalTrackId,
      videoId: vote.externalId,
      ...(await this.displayFields(vote.externalId)),
      confidence: 1,
      source: 'user',
    };
  }

  async vote(userId: string, canonicalTrackId: string, videoId: string): Promise<number> {
    await this.db
      .insert(mappingVotes)
      .values({ userId, canonicalTrackId, platform: 'youtube', externalId: videoId })
      .onConflictDoUpdate({
        target: [mappingVotes.userId, mappingVotes.platform, mappingVotes.canonicalTrackId],
        set: { externalId: videoId },
      });
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(mappingVotes)
      .where(
        and(
          eq(mappingVotes.platform, 'youtube'),
          eq(mappingVotes.canonicalTrackId, canonicalTrackId),
          eq(mappingVotes.externalId, videoId),
        ),
      );
    return row?.n ?? 0;
  }

  /** platform_mappings and votes store only the id; the title shown comes from a candidate */
  private async displayFields(videoId: string) {
    const [shown] = await this.db
      .select({ title: trackCandidates.title, channel: trackCandidates.artist })
      .from(trackCandidates)
      .where(and(eq(trackCandidates.provider, 'youtube'), eq(trackCandidates.externalId, videoId)))
      .orderBy(desc(trackCandidates.score))
      .limit(1);
    return { title: shown?.title ?? videoId, channel: shown?.channel ?? null };
  }

  async upsertCanonical(input: CanonicalInput): Promise<string> {
    if (input.mbid) {
      const [row] = await this.db
        .insert(canonicalTracks)
        .values(input)
        .onConflictDoUpdate({
          target: canonicalTracks.mbid,
          set: {
            isrc: sql`coalesce(${canonicalTracks.isrc}, excluded.isrc)`,
            releaseGroupMbid: sql`coalesce(${canonicalTracks.releaseGroupMbid}, excluded.release_group_mbid)`,
          },
        })
        .returning({ id: canonicalTracks.id });
      return row!.id;
    }
    // No MusicBrainz match: a bare canonical track still lets the mapping table remember it
    const [row] = await this.db
      .insert(canonicalTracks)
      .values(input)
      .returning({ id: canonicalTracks.id });
    return row!.id;
  }

  async linkAlias(key: string, canonicalTrackId: string): Promise<void> {
    await this.db
      .insert(trackAliases)
      .values({ aliasKey: key, canonicalTrackId })
      .onConflictDoUpdate({ target: trackAliases.aliasKey, set: { canonicalTrackId } });
    await this.redis.del(hotKey(key));
  }

  async save(m: MappedVideo, aliasKeys: string[]): Promise<void> {
    await this.db
      .insert(platformMappings)
      .values({
        canonicalTrackId: m.canonicalTrackId,
        platform: 'youtube',
        externalId: m.videoId,
        confidence: m.confidence,
        source: m.source,
      })
      .onConflictDoUpdate({
        target: [platformMappings.platform, platformMappings.canonicalTrackId],
        set: {
          externalId: m.videoId,
          confidence: m.confidence,
          source: m.source,
          // Same answer again: more trust. A different answer starts over
          confirmedCount: sql`case when ${platformMappings.externalId} = excluded.external_id then ${platformMappings.confirmedCount} + 1 else 0 end`,
        },
        // A user's own confirmation is never overwritten by a rule or Claude
        setWhere: sql`${platformMappings.source} <> 'user' or excluded.source = 'user'`,
      });
    // Cache what was actually stored: the upsert may have kept an existing user choice
    const found = await this.findByCanonical(m.canonicalTrackId);
    const stored =
      !found || found.videoId === m.videoId
        ? { ...m, ...found, title: m.title, channel: m.channel }
        : found;
    for (const key of aliasKeys) {
      await this.linkAlias(key, m.canonicalTrackId);
      await this.redis.set(hotKey(key), JSON.stringify(stored), 'EX', HOT_TTL_SECONDS);
    }
  }
}
