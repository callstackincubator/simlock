// Legacy API list-price estimates only. Provider invoices and subscription units never
// use this table. A missing price invalidates the estimate for the whole group.
export const PRICES = {
  asOf: "2026-11-03",
  source: "list prices, the claude-api skill's model table",
  unit: "USD per million tokens",
  columns: ["input", "output", "cache read", "5-minute cache write", "1-hour cache write"],
  perMillion: {
    "claude-fable-5-2": [8, 40, 0.2, 10, 16],
    "claude-opus-5-5": [4, 20, 0.2, 5, 8],
    "claude-sonnet-5-5": [2, 10, 0.1, 2.5, 4],
    "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125, 0.2],
    // why: the table states no cache-read price for these; a tenth of input is assumed.
    "claude-fable-5-1": [10, 50, 1, 12.5, 20],
    "claude-fable-5": [10, 50, 1, 12.5, 20],
    "claude-opus-5": [5, 25, 0.5, 6.25, 10],
    "claude-sonnet-5": [2, 10, 0.2, 2.5, 4],
  },
};

export function estimate(model, counts) {
  const price = PRICES.perMillion[model];
  if (!Array.isArray(price)) return null;
  return counts.reduce((sum, n, i) => sum + n * price[i], 0) / 1e6;
}
