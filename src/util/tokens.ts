/** The single token-counting function. Always an ESTIMATE (chars/4) unless replaced by API usage. */
export const TOKEN_COUNT_KIND = 'estimated' as const;
export const countTokens = (s: string): number => Math.ceil(s.length / 4);

export const PRICING = { inputPerM: 0.10, outputPerM: 0.50, cachedPerM: 0.01 };
export function costUsd(u: { prompt_tokens: number; cached_tokens?: number; completion_tokens: number }): number {
  const cached = u.cached_tokens ?? 0;
  return ((u.prompt_tokens - cached) * PRICING.inputPerM + cached * PRICING.cachedPerM + u.completion_tokens * PRICING.outputPerM) / 1e6;
}
