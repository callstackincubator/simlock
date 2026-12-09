import { LeaseFilesError } from "./errors.js";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_PATH_LENGTH = 1024;
const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
// eslint-disable-next-line no-control-regex -- why: a control character in a path never reaches a command line.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

export interface PushTarget {
  readonly app: string;
  readonly to: string;
}

export interface PullTarget {
  readonly app: string;
  readonly from: string;
}

function badRequest(message: string): LeaseFilesError {
  return new LeaseFilesError("BAD_REQUEST", message, {});
}

async function readBounded(request: Request, shape: string): Promise<string> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (reader !== undefined) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw badRequest(shape);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// why: the path is relative to the container and holds no step up, so no later command or driver call meets an absolute path or a `..`.
function outsideContainer(path: string): LeaseFilesError {
  return badRequest(`${path} is not a path inside the app's container`);
}

function normalizedPath(to: string): string {
  const refusal = outsideContainer(to);
  if (to.length === 0 || to.length > MAX_PATH_LENGTH || CONTROL_CHARACTER.test(to)) throw refusal;
  if (to === ".") return to;
  const trimmed = to.endsWith("/") ? to.slice(0, -1) : to;
  const segments = trimmed.split("/");
  if (trimmed.startsWith("/") || segments.some((part) => ["", ".", ".."].includes(part))) {
    throw refusal;
  }
  return trimmed;
}

// why: the body of a push or a pull is wire input: bounded to 16 KiB and checked for shape before any path or app id reaches a command line (safety rule 10).
async function parseAppBody(
  request: Request,
  field: "to" | "from",
): Promise<PushTarget | PullTarget> {
  const shape = `The body must be JSON with app and ${field}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBounded(request, shape));
  } catch (error: unknown) {
    if (error instanceof LeaseFilesError) throw error;
    throw badRequest(shape);
  }
  const body = (parsed ?? {}) as Record<string, unknown>;
  const { app } = body;
  const path = body[field];
  if (typeof app !== "string" || typeof path !== "string") throw badRequest(shape);
  if (!APP_ID_PATTERN.test(app)) throw badRequest(`${app} is not an app id`);
  const normalized = normalizedPath(path);
  // why: a pull copies out the path it names, and the whole container is not one path of it.
  if (field === "from" && normalized === ".") throw outsideContainer(path);
  return field === "to" ? { app, to: normalized } : { app, from: normalized };
}

export async function parsePush(request: Request): Promise<PushTarget> {
  return (await parseAppBody(request, "to")) as PushTarget;
}

export async function parsePull(request: Request): Promise<PullTarget> {
  return (await parseAppBody(request, "from")) as PullTarget;
}
