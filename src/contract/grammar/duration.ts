const UNIT_MS = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

export function parseDurationMs(value: string): number | undefined {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(value);
  if (match === null) return undefined;
  // why: The pattern admits only the units in UNIT_MS, and only matches with an amount.
  const [, amount, unit = "ms"] = match as unknown as [
    string,
    string,
    keyof typeof UNIT_MS | undefined,
  ];
  const milliseconds = Number(amount) * UNIT_MS[unit];
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}
