import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { Filesystem, PathDetails } from "../ports/filesystem/index.js";
import type { IdGenerator } from "../ports/ids/index.js";
import type { Platform } from "./domain.js";
import { errorMessage } from "../shared/index.js";

export const OWNED_ROOT_MARKER_FILE = ".simlock-owned.json";

const ROOT_MODE = 0o700;

export type RootRejectionReason =
  | "not-absolute"
  | "missing-marker"
  | "invalid-marker"
  | "wrong-instance"
  | "symlink"
  | "wrong-owner"
  | "wrong-permissions"
  | "non-empty-unowned-root"
  | "unreadable"
  | "invalid-device-set"
  | "device-set-changed";

export interface OwnedRootMarker {
  readonly schemaVersion: 1;
  readonly owner: "simlock";
  readonly instanceId: string;
  readonly platform: Platform;
}

export class OwnedRootError extends Error {
  constructor(
    message: string,
    readonly reason: RootRejectionReason,
    readonly path: string,
    readonly platform: Platform,
  ) {
    super(message);
    this.name = "OwnedRootError";
  }
}

export interface EnsureOwnedRootOptions {
  readonly filesystem: Filesystem;
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly path: string;
  /** why: staging directories carry the writer's pid so startup can tell a dead writer's leftover from a live one's. */
  readonly pid?: number;
  readonly platform: Platform;
  readonly uid?: number;
}

type RootContext = Omit<EnsureOwnedRootOptions, "path"> & { readonly root: string };

export async function ensureOwnedRoot(options: EnsureOwnedRootOptions): Promise<string> {
  if (!isAbsolute(options.path)) {
    // why: `resolve` would make one up: a relative path lands wherever the process that
    // launched the daemon happened to be standing, which for an auto-launched daemon is
    // some agent's working directory rather than a place anyone chose to put tens of
    // gigabytes of device data -- and in CP5 it is what `--purge-orphans` is aimed at.
    // An empty path is not absolute either, so this covers it too.
    throw refusal(
      options.platform,
      options.path,
      "not-absolute",
      "a device root has to be an absolute path, or it names a different directory to every process that reads the configuration",
    );
  }

  const context: RootContext = { ...options, root: resolve(options.path) };

  if (await createRoot(context)) {
    // why: A root is never trusted on the strength of "we think we just made it": the checks
    // cost one `lstat`, and they close the window in which what was published is not what
    // is about to be used.
    await validateRootDirectory(context);
    return context.root;
  }

  await validateExistingRoot(context);
  return context.root;
}

/**
 * why: The root is assembled under a sibling staging name and published with a single `rename`,
 * so neither another daemon nor a crash can observe it half-made. Creating it in place
 * would publish an unmarked directory first: every later start would refuse that as
 * `non-empty-unowned-root` -- the temporary file `writeFileAtomic` leaves beside the marker
 * is enough on its own -- and the only repair would be a hand-typed `rm -rf`. Staging is a
 * *sibling* because `rename` is only atomic within one filesystem.
 *
 * One window survives and is accepted: POSIX `rename` replaces an empty directory at the
 * destination, so a directory created by hand in the sliver between the check below and the
 * rename is taken over. That is far narrower than publishing the root in three observable
 * steps, and the alternatives (a Linux-only `renameat2`, or a lock file that becomes its
 * own stale-state problem) are worse.
 */
async function createRoot(context: RootContext): Promise<boolean> {
  const { filesystem, root } = context;

  if ((await pathDetails(context, root, "it")) !== undefined) {
    return false;
  }

  await attempt(context, "its parent directory could not be created", () =>
    filesystem.mkdirp(dirname(root)),
  );

  const staging = stagingPath(root, context.idGenerator, context.pid);
  try {
    await filesystem.mkdir(staging, { mode: ROOT_MODE });
    // why: `mkdir`'s mode is a request the process umask can only subtract from: under a
    // restrictive one (`0o277`, say) the root comes back read-only to its own owner and
    // every device written into it afterwards fails. `chmod` is the only way to end at the
    // permissions validation demands of this root on the next start, and it cannot
    // over-open it either, since it sets exactly the owner-only bits.
    await filesystem.chmod(staging, ROOT_MODE);
    await filesystem.writeFileAtomic(markerPath(staging), serializeMarker(context));
  } catch (error: unknown) {
    await discard(filesystem, staging);
    throw unexpected(context, "it could not be assembled", error);
  }

  try {
    await filesystem.rename(staging, root);
  } catch (error: unknown) {
    await discard(filesystem, staging);

    if (isOccupiedPathError(error) || (await lostRaceOnWindows(context, error))) {
      return false;
    }

    throw unexpected(context, "it could not be published", error);
  }

  return true;
}

async function validateExistingRoot(context: RootContext): Promise<void> {
  await validateRootDirectory(context);
  await validateMarker(context);
}

async function validateRootDirectory(context: RootContext): Promise<void> {
  const { root, uid } = context;
  // why: Only the root itself is read without following links. An *ancestor* symlink is
  // ordinary -- `/tmp` is a link to `/private/tmp` on macOS, and every test home created
  // with `mkdtemp` sits under it -- so comparing `realpath(root)` against `root` would
  // fail closed on perfectly healthy machines. Do not "harden" this into a realpath check.
  const details = await pathDetails(context, root, "it");

  if (details === undefined) {
    // why: The root existed a moment ago (that is why creation stood down, or the rename that
    // published it succeeded) and is gone now. Creating it here would be the second
    // attempt this function promises never to make.
    throw rejected(context, "missing-marker", "it disappeared while it was being validated");
  }

  if (details.kind === "symlink") {
    throw rejected(context, "symlink", "it is a symlink, so what it really contains is elsewhere");
  }

  if (details.kind !== "directory") {
    // why: The reason vocabulary is fixed by the docs and has no separate "not a directory"
    // member. This is the closest true statement it can make: something Simlock did not
    // create is sitting where the root belongs.
    throw rejected(context, "non-empty-unowned-root", "it is not a directory");
  }

  if (uid !== undefined && details.uid !== uid) {
    throw rejected(context, "wrong-owner", `it is owned by uid ${details.uid}, not ${uid}`);
  }

  // why: a platform with no uids (Windows) has no POSIX mode bits either: Node reports every
  // writable directory there as 0o666, so the check would refuse every root it ever made.
  if (uid !== undefined && (details.mode & 0o077) !== 0) {
    throw rejected(
      context,
      "wrong-permissions",
      `its permissions are ${formatMode(details.mode)}, which grants access beyond its owner`,
    );
  }
}

async function validateMarker(context: RootContext): Promise<void> {
  const { instanceId, root } = context;
  const path = markerPath(root);
  const details = await pathDetails(context, path, `its ${OWNED_ROOT_MARKER_FILE} marker`);

  if (details === undefined) {
    throw await missingMarkerRejection(context);
  }

  if (details.kind === "symlink") {
    throw rejected(context, "symlink", `its ${OWNED_ROOT_MARKER_FILE} marker is a symlink`);
  }

  const marker = await readMarker(context, path);
  if (marker === undefined) {
    throw rejected(context, "invalid-marker", `its ${OWNED_ROOT_MARKER_FILE} marker is unusable`);
  }

  if (marker.instanceId !== instanceId) {
    throw rejected(
      context,
      "wrong-instance",
      `it belongs to Simlock instance ${marker.instanceId}, not ${instanceId}`,
    );
  }
}

async function missingMarkerRejection(context: RootContext): Promise<OwnedRootError> {
  const entries = await attempt(context, "its contents could not be listed", () =>
    context.filesystem.readdir(context.root),
  );

  return entries.length > 0
    ? rejected(
        context,
        "non-empty-unowned-root",
        `it holds ${entries.length} entr${entries.length === 1 ? "y" : "ies"} and carries no ${OWNED_ROOT_MARKER_FILE} marker`,
      )
    : rejected(
        context,
        "missing-marker",
        `it carries no ${OWNED_ROOT_MARKER_FILE} marker, and Simlock only marks a root it created itself`,
      );
}

async function readMarker(
  context: RootContext,
  path: string,
): Promise<OwnedRootMarker | undefined> {
  // why: A marker that cannot be read and one that cannot be parsed are the same answer: this
  // is not a root whose ownership Simlock can vouch for. This catch stays narrow on
  // purpose -- widening it to `unreadable` would demote a deliberate refusal to a
  // filesystem accident.
  let parsed: unknown;
  try {
    parsed = JSON.parse(await context.filesystem.readFile(path)) as unknown;
  } catch {
    return undefined;
  }

  return isOwnedRootMarker(parsed, context.platform) ? parsed : undefined;
}

/**
 * why: The platform is part of the identity check, not just of the payload: swapping the iOS
 * and Android roots in config would otherwise hand each driver the other's devices.
 */
function isOwnedRootMarker(value: unknown, platform: Platform): value is OwnedRootMarker {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const marker = value as Record<string, unknown>;

  return (
    marker["schemaVersion"] === 1 &&
    marker["owner"] === "simlock" &&
    marker["platform"] === platform &&
    typeof marker["instanceId"] === "string" &&
    marker["instanceId"] !== ""
  );
}

function serializeMarker(context: RootContext): string {
  const marker: OwnedRootMarker = {
    schemaVersion: 1,
    owner: "simlock",
    instanceId: context.instanceId,
    platform: context.platform,
  };

  return `${JSON.stringify(marker, null, 2)}\n`;
}

function markerPath(root: string): string {
  return join(root, OWNED_ROOT_MARKER_FILE);
}

/**
 * why: Hidden, and unique to this attempt: two daemons racing to create one root must not land
 * on the same staging directory, or the loser's cleanup would delete the winner's work
 * mid-flight. The uniqueness comes from the injected generator rather than an ambient
 * `randomUUID`, because this is core code and rule 9 admits no exception for entropy.
 */
function stagingPath(root: string, idGenerator: IdGenerator, pid: number | undefined): string {
  const writer = pid === undefined ? "" : `${pid}.`;
  return join(dirname(root), `.${basename(root)}.${writer}${idGenerator.generate()}.staging`);
}

/** why: Best effort: the failure that brought us here is the one worth reporting. */
async function discard(filesystem: Filesystem, path: string): Promise<void> {
  try {
    await filesystem.rm(path);
  } catch {
    // why: a staging directory left behind is untidy and harmless -- it is not the root, its
    // name says what it is, and startup removes it once its writer's pid is dead. Reporting
    // the cleanup's failure instead of the one that caused it would hide the thing worth fixing.
  }
}

async function pathDetails(
  context: RootContext,
  path: string,
  subject: string,
): Promise<PathDetails | undefined> {
  try {
    return await context.filesystem.lstat(path);
  } catch (error: unknown) {
    if (isMissingPathError(error)) {
      return undefined;
    }

    throw unexpected(context, `${subject} could not be read`, error);
  }
}

async function attempt<T>(
  context: RootContext,
  explanation: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error: unknown) {
    throw unexpected(context, explanation, error);
  }
}

/**
 * why: A filesystem failure the validator has no answer for is still a refused root, never a
 * raw errno escaping to the caller: the daemon skips one platform on an `OwnedRootError`
 * and dies on anything else, so a mistyped `deviceRoot` whose parent is a file (`ENOTDIR`)
 * would otherwise take down every driver instead of one (safety rule 9).
 */
function unexpected(context: RootContext, explanation: string, error: unknown): OwnedRootError {
  return rejected(context, "unreadable", `${explanation}: ${describeError(error)}`);
}

function rejected(
  context: RootContext,
  reason: RootRejectionReason,
  explanation: string,
): OwnedRootError {
  return refusal(context.platform, context.root, reason, explanation);
}

function refusal(
  platform: Platform,
  path: string,
  reason: RootRejectionReason,
  explanation: string,
): OwnedRootError {
  return new OwnedRootError(
    `Refusing the ${platform} device root ${path}: ${explanation}`,
    reason,
    path,
    platform,
  );
}

function describeError(error: unknown): string {
  const message = errorMessage(error);
  const code = errorCode(error);

  return typeof code === "string" ? `${message} (${code})` : message;
}

function formatMode(mode: number): string {
  return `0o${mode.toString(8).padStart(3, "0")}`;
}

function isMissingPathError(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

/**
 * why: Windows refuses to rename a directory onto one that exists with `EPERM` (or `EACCES`), not
 * `EEXIST`, so two daemons starting at once would leave the loser refusing its own root. The same
 * codes also mean a real permission problem, so the refusal is a lost race only when the root is
 * there now; the caller then validates it like any root another process made first.
 */
async function lostRaceOnWindows(context: RootContext, error: unknown): Promise<boolean> {
  const code = errorCode(error);
  if (code !== "EPERM" && code !== "EACCES") return false;
  return (await pathDetails(context, context.root, "it")) !== undefined;
}

/**
 * why: `rename` reports an occupied destination three ways depending on the kernel and on what
 * is sitting there: a non-empty directory, a directory replaced by a file, or a plain
 * refusal to clobber.
 */
function isOccupiedPathError(error: unknown): boolean {
  const code = errorCode(error);

  return code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR";
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}
