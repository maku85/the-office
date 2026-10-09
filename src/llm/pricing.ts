import { config } from "../config.ts";

/** $ per 1M tokens. `cached` = price of a cache-read input token (default 10% of `in`). */
export interface Price {
  in: number;
  out: number;
  cached?: number;
}

/** List prices for the models the cloud profiles use, so costs show without an
 *  OFFICE_PRICING file. Anything in OFFICE_PRICING overrides these. */
export const DEFAULT_PRICES: Record<string, Price> = {
  "claude-opus-5-5": { in: 4, out: 20, cached: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, cached: 0.2 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cached: 0.01 },
  "gpt-5.6-sol": { in: 5, out: 30 },
  "gpt-5.6-terra": { in: 2.5, out: 15 },
  "gpt-5.6-luna": { in: 1, out: 6 },
};

/** The price for a provider label (`anthropic:claude-opus-5-5`) or bare id:
 *  OFFICE_PRICING by label, then by bare id, then the built-in list. */
export function priceFor(model: string): Price | undefined {
  // Claude Code runs on the user's subscription: no per-token bill
  if (model.startsWith("claude-code:")) return undefined;
  const bare = model.replace(/^[a-z]+:/, "");
  return config.pricing[model] ?? config.pricing[bare] ?? DEFAULT_PRICES[bare];
}

/** Estimated $ for one exchange, or undefined when the model has no known
 *  price (local models, unlisted cloud ids). `inputTokens` includes the cached
 *  ones; cache writes are billed as plain input (a slight underestimate). */
export function costOf(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
): number | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const cached = Math.min(cachedInputTokens, inputTokens);
  return (
    ((inputTokens - cached) * p.in + cached * (p.cached ?? p.in * 0.1) + outputTokens * p.out) / 1e6
  );
}
