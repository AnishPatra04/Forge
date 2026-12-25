/**
 * USD per million tokens: standard paid tier, checked 2026-12-25. Thinking bills as output.
 * On the free tier nothing is charged; these show what the same traffic would cost.
 */
const PRICES = {
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
};

/** @returns {number|null} Estimated cost in USD, or null for a model with no known price */
export function estimateCostUsd(model, usage) {
  if (!usage) return 0;
  const price = PRICES[model];
  if (!price) return null;
  const output = (usage.outputTokens || 0) + (usage.thoughtsTokens || 0);
  return ((usage.promptTokens || 0) * price.input + output * price.output) / 1e6;
}
