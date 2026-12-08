import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { JobFailure } from '../errors.js';
import { callCostUsd } from './pricing.js';
import { ClaudeTrackParser, PARSE_MODEL } from './track-parser.js';

const usage = { input_tokens: 1_000, output_tokens: 200 };

function fakeClient(response: Partial<Anthropic.Message>) {
  const create = vi
    .fn()
    .mockResolvedValue({ usage, stop_reason: 'tool_use', content: [], ...response });
  return { client: { messages: { create } } as unknown as Anthropic, create };
}

const toolUse = (input: unknown): Anthropic.ToolUseBlock =>
  ({ type: 'tool_use', id: 'toolu_1', name: 'record_tracks', input }) as Anthropic.ToolUseBlock;

describe('ClaudeTrackParser', () => {
  it('forces the record_tracks tool on Haiku and cleans the result', async () => {
    const { client, create } = fakeClient({
      content: [
        toolUse({
          tracks: [
            {
              raw: ' 周杰倫 - 晴天 ',
              artist: '周杰倫',
              artist_aliases: ['Jay Chou', ' Jay Chou ', '周杰倫', ''],
              title: ' 晴天 ',
              title_aliases: ['Sunny Day', '晴天'],
              version: '',
              confidence: 1.4,
            },
            {
              raw: 'heading',
              artist: null,
              artist_aliases: [],
              title: '   ',
              title_aliases: [],
              version: null,
              confidence: 0.1,
            },
          ],
        }),
      ],
    });
    const { tracks, call } = await new ClaudeTrackParser(client).parseText('周杰倫 - 晴天');

    const req = create.mock.calls[0]![0] as Anthropic.MessageCreateParams;
    expect(req.model).toBe(PARSE_MODEL);
    expect(req.tool_choice).toEqual({ type: 'tool', name: 'record_tracks' });
    expect(req.messages[0]!.content).toContain('<playlist>');
    // Blank titles dropped, whitespace trimmed, empty version -> null, confidence clamped
    expect(tracks).toEqual([
      {
        raw: '周杰倫 - 晴天',
        artist: '周杰倫',
        // Trimmed, de-duplicated, and the performer's own name dropped
        artistAliases: ['Jay Chou'],
        title: '晴天',
        titleAliases: ['Sunny Day'],
        version: null,
        confidence: 1,
      },
    ]);
    expect(call).toMatchObject({ model: PARSE_MODEL, inputTokens: 1_000, outputTokens: 200 });
    expect(call.costUsd).toBeCloseTo(callCostUsd(PARSE_MODEL, usage));
  });

  it('fails the job without retry when Claude refuses', async () => {
    const { client } = fakeClient({ stop_reason: 'refusal' });
    await expect(new ClaudeTrackParser(client).parseText('x')).rejects.toBeInstanceOf(JobFailure);
  });

  it('throws a retryable error when the answer was cut off', async () => {
    const { client } = fakeClient({ stop_reason: 'max_tokens' });
    const err = await new ClaudeTrackParser(client).parseText('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(JobFailure);
  });
});

describe('ClaudeTrackParser upstream errors', () => {
  const failing = (err: Error) =>
    new ClaudeTrackParser({
      messages: { create: vi.fn().mockRejectedValue(err) },
    } as unknown as Anthropic);
  const apiError = (status: number) =>
    Anthropic.APIError.generate(
      status,
      { type: 'error', error: { message: 'x' } },
      'x',
      new Headers(),
    );

  it('fails at once with a refund when the account has no credit or a bad key', async () => {
    for (const status of [400, 401, 403]) {
      const err = await failing(apiError(status))
        .parseText('x')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(JobFailure);
      expect(err).toMatchObject({ code: 'claude_unavailable', refund: true });
    }
  });

  it('lets rate limits and overloads through for BullMQ to retry', async () => {
    for (const status of [429, 529]) {
      const err = await failing(apiError(status))
        .parseText('x')
        .catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(JobFailure);
    }
  });
});

describe('callCostUsd', () => {
  it('prices Haiku 5.5 at $0.10 / $0.50 per million tokens up to 100K prompt tokens', () => {
    expect(
      callCostUsd('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 100_000 }),
    ).toBeCloseTo(0.06);
  });

  it('switches to $0.50 / $2.50 once the prompt exceeds 100K tokens', () => {
    expect(
      callCostUsd('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: 100_000 }),
    ).toBeCloseTo(0.1 + 0.25);
  });

  it('bills cache writes at 1.25x and cache reads at 0.1x of input', () => {
    const cost = callCostUsd('claude-haiku-5-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 40_000,
      cache_read_input_tokens: 40_000,
    });
    expect(cost).toBeCloseTo(((40_000 * 1.25 + 40_000 * 0.1) * 0.1) / 1_000_000, 8);
  });

  it('refuses to price an unknown model rather than counting it as free', () => {
    expect(() => callCostUsd('mystery-model', { input_tokens: 1, output_tokens: 1 })).toThrow();
  });
});
