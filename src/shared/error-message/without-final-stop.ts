/** why: a message from another source may end with its own full stop, and the text that joins it to the next clause (`; `, `. `) would double it. A `!` or `?` stays. */
export function withoutFinalStop(message: string): string {
  const trimmed = message.trimEnd();
  return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
}
