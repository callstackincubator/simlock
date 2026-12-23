import { isRelayFramingHeader } from "../contract/relay/index.js";

/** why: what the caller relays for, since only an agent-device upload chunk may be answered 308 and only its artifact names a download; every other relay gets neither. */
export type RelayExpects = "upload-chunk" | "artifact";

// why: the gateway answers in its own name, so a worker's header is passed on only when it is listed here; the four after `vary` are agent-device's.
const PASSED_HEADERS: ReadonlySet<string> = new Set([
  "accept-ranges",
  "cache-control",
  "content-encoding",
  "content-range",
  "content-type",
  "etag",
  "last-modified",
  "vary",
  "range",
  "x-agent-device-instance-mismatch",
  "x-request-id",
  "x-upload-offset",
]);
const PASSED_PREFIX = "simlock-";

const UPLOAD_OFFSET = /^\d{1,16}$/;
const STORED_RANGE = /^bytes=0-\d{1,16}$/;

const DISPOSITION =
  /^attachment(?:; ?filename="([^"]{1,255})"(?:; ?filename\*=UTF-8''([A-Za-z0-9!#$&+.^_`|~%-]{1,1024}))?)?$/;

export type CallerHead =
  | { readonly kind: "head"; readonly headers: Headers }
  | { readonly kind: "redirect" }
  | { readonly kind: "invalid" };

/** why: a worker's head is a claim, so this one place decides which of it the caller gets. */
export function callerHead(
  status: number,
  pairs: readonly (readonly [string, string])[],
  expects: RelayExpects | undefined,
): CallerHead {
  const sent = new Headers();
  try {
    for (const [name, value] of pairs) sent.append(name, value);
  } catch {
    // why: `Headers` refuses a value above U+00FF that the push schema lets through.
    return { kind: "invalid" };
  }
  if (status >= 300 && status < 400 && !(expects === "upload-chunk" && isResume(status, sent))) {
    return { kind: "redirect" };
  }
  const headers = new Headers();
  for (const [name, value] of sent) {
    // why: the gateway frames its own response, so a worker's framing headers must not reach the caller.
    if (isRelayFramingHeader(name)) continue;
    if (PASSED_HEADERS.has(name) || name.startsWith(PASSED_PREFIX)) headers.set(name, value);
  }
  if (expects === "artifact") {
    const disposition = artifactDisposition(sent);
    if (disposition !== undefined) headers.set("content-disposition", disposition);
  }
  return { headers, kind: "head" };
}

// why: agent-device answers a chunk that ended early with 308 and the bytes it holds, and its client sends the rest from there; it names no location.
function isResume(status: number, sent: Headers): boolean {
  return (
    status === 308 &&
    !sent.has("location") &&
    (UPLOAD_OFFSET.test(sent.get("x-upload-offset") ?? "") ||
      STORED_RANGE.test(sent.get("range") ?? ""))
  );
}

function artifactDisposition(sent: Headers): string | undefined {
  const value = sent.get("content-disposition");
  if (value !== null) return isSafeAttachment(value) ? value : "attachment";
  const type = sent.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return type === "application/json" ? undefined : "attachment";
}

function isSafeAttachment(value: string): boolean {
  const match = DISPOSITION.exec(value);
  if (match === null) return false;
  const [, plain, encoded] = match;
  // why: some browsers percent-decode the plain form too, so a `%` in it is refused.
  if (plain !== undefined && (!/^[ -~]+$/.test(plain) || plain.includes("%"))) return false;
  return [plain, encoded === undefined ? undefined : decoded(encoded)].every(
    (name) => name === undefined || isSafeName(name),
  );
}

function decoded(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    // why: an empty name is refused below, as an encoding that is no UTF-8 is.
    return "";
  }
}

function isSafeName(name: string): boolean {
  return name !== "" && !name.startsWith(".") && !/[/\\:]|\p{C}/u.test(name);
}
