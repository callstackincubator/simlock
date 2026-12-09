// why: the most of a failure text a `lease.failed` event carries; the worker's leasing and the gateway bound it alike.
export const LEASE_FAILURE_MESSAGE_MAX_LENGTH = 2_048;

const ANSI_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/gu;
const CUT = "\n…\n";

function dropControl(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_SEQUENCE, "")
    .replace(/[\t\v\f]/g, " ")
    .replace(CONTROL_CHARACTERS, (char) => (char === "\n" ? char : ""));
}

function ellipsize(text: string, max: number): string {
  const cut = text.slice(0, Math.max(0, max - 1));
  const last = cut.charCodeAt(cut.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}…`;
}

function tailOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const first = cut.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? cut.slice(1) : cut;
}

// why: a driver's failure text (an emulator's log tail, a worker's error) goes into an event that
// history.db keeps, and its crash reason is on the newest lines: keep the first line and the newest
// lines that fit `max`, with `…` where the middle was cut. Newlines stay, ANSI codes and every other
// control character go (a tab, vertical tab or form feed becomes a space), and no surrogate pair is
// split. Nothing is masked: the text is shown as the driver wrote it.
export function boundFailureMessage(text: string, max: number): string {
  const clean = dropControl(text);
  if (clean.length <= max) return clean;
  const [first = "", ...rest] = clean.split("\n");
  if (first.length + CUT.length > max) return ellipsize(first, max);
  const budget = max - first.length - CUT.length;
  const kept: string[] = [];
  let used = 0;
  for (const line of rest.toReversed()) {
    const size = line.length + (kept.length === 0 ? 0 : 1);
    if (used + size > budget) break;
    kept.unshift(line);
    used += size;
  }
  if (kept.length === 0) {
    const newest = tailOf(rest.at(-1) ?? "", budget);
    return newest === "" ? `${first}\n…` : `${first}${CUT}${newest}`;
  }
  return `${first}${CUT}${kept.join("\n")}`;
}
