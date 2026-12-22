// why: a daemon's text may end with its own stop, and the sentence that follows it must not double it. src/shared/error-message/with-stop.ts says the same; the console imports nothing of src/ (ADR 0044 §3), so both have a test over one table of cases.
export function withStop(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
