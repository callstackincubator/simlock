/** why: a message from another source may end with its own stop, and the sentence that follows it must not double it. Gives the message one final `.`, `!` or `?`: trailing whitespace goes and a `.` is added only after text that has none. */
export function withStop(message: string): string {
  const trimmed = message.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
