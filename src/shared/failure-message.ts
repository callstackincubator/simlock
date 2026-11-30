const ANSI_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/gu;
const WORD = /[^\s",;<>(){}[\]]+/g;
const CUT = "\n…\n";

function dropControl(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_SEQUENCE, "")
    .replace(/[\t\v\f]/g, " ")
    .replace(CONTROL_CHARACTERS, (char) => (char === "\n" ? char : ""));
}

// why: one pass over the text, one slice per user info span, so a long text costs its length and no
// more. A word ends at whitespace or one of `",;<>(){}[]`; a span starts at the word's start and
// after each `://`, and ends at the next `://` or the word's end. It is masked when it starts with
// neither `/` nor `@` and holds a `:` between a non-empty user and a non-empty password, up to the
// last `@` of the span: a path (`file:///a/pkg@1.0.0`) and an address (`bob@example.com`) stay.
function maskWord(word: string): string {
  const starts = [0];
  for (let at = word.indexOf("://"); at >= 0; at = word.indexOf("://", at + 3)) starts.push(at + 3);
  let out = "";
  let cursor = 0;
  for (const [k, start] of starts.entries()) {
    const next = starts[k + 1];
    const end = next === undefined ? word.length : next - 3;
    const span = word.slice(start, end);
    const at = span.lastIndexOf("@");
    const colon = span.indexOf(":");
    if (span.startsWith("/") || colon < 1 || colon + 1 >= at) continue;
    out += `${word.slice(cursor, start)}***`;
    cursor = start + at;
  }
  return out + word.slice(cursor);
}

function maskUserInfo(text: string): string {
  return text.replace(WORD, maskWord);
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
// control character go (before the mask, so dropping them cannot rebuild a URL; a tab, vertical tab
// or form feed becomes a space), no surrogate pair is split, and the user info of a URL or of a
// `user:password@host` word (the emulator inherits a proxy variable) is replaced by `***`. Nothing
// else is masked: a token in a query or a bearer header stays, so this is best effort.
export function boundFailureMessage(text: string, max: number): string {
  const clean = maskUserInfo(dropControl(text));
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
