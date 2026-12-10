/** USD per million tokens. Claude Haiku 5.5 rates apply to prompts of 100K tokens or fewer */
const PRICES: Record<
  string,
  {
    input: number;
    output: number;
    longInput?: number;
    longOutput?: number;
    /** Cache reads, when not the usual 0.1x of input */
    cacheRead?: number;
  }
> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, longInput: 0.5, longOutput: 2.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  // The server-side refusal fallback for Sonnet 5.5; the response names it when it answered
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-opus-5-5': { input: 4, output: 20 },
};

const LONG_PROMPT_TOKENS = 100_000;

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/**
 * Cost of one call in USD. Cache writes bill at 1.25x input (5-minute TTL), cache reads at 0.1x.
 * Unknown models throw: silently pricing them at zero would let the daily budget overrun.
 */
export function callCostUsd(model: string, usage: TokenUsage): number {
  const price = PRICES[model];
  if (!price) throw new Error(`No price for model ${model}`);
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const promptTokens = usage.input_tokens + cacheWrite + cacheRead;
  const long = promptTokens > LONG_PROMPT_TOKENS;
  const inRate = (long ? price.longInput : undefined) ?? price.input;
  const outRate = (long ? price.longOutput : undefined) ?? price.output;
  const readRate = price.cacheRead ?? inRate * 0.1;
  const inputCost = (usage.input_tokens + cacheWrite * 1.25) * inRate + cacheRead * readRate;
  return (inputCost + usage.output_tokens * outRate) / 1_000_000;
}
