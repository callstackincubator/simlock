import { join } from "node:path";

import { LeaseFilesError } from "./errors.js";
import { guardedBody } from "./guarded-body.js";
import { APP_FILES_TIMEOUT_MS, DEFAULT_LIMITS } from "./limits.js";
import { isFileName } from "./names.js";
import type {
  LeaseAppFiles,
  LeaseFileEntry,
  LeaseFileView,
  LeaseFilesDeps,
  LeaseFilesGrant,
} from "./types.js";
import type { TimerHandle } from "../ports/clock/index.js";
import { TreeEntryError, TreeFormatError } from "../ports/filesystem/index.js";
import { errorMessage } from "../shared/error-message/index.js";

function folderKey(id: string, grantedAt: number): string {
  return `${Buffer.from(id, "utf8").toString("hex")}-${String(grantedAt)}`;
}

interface RunningUpload {
  received: number;
  readonly abort: AbortController;
}

interface GrantState {
  ended: boolean;
  readonly uploads: Set<RunningUpload>;
  // why: every folder, upload and rename of a grant, so the lease end waits for what already started before it removes the folder.
  readonly inFlight: Set<Promise<unknown>>;
  // why: file names compare ignoring case, so a name's writer slot is its lowercase spelling.
  readonly writers: Set<string>;
}

function gibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function tooLarge(name: string, kind: "file" | "folder"): LeaseFilesError {
  return new LeaseFilesError(
    "FILE_TOO_LARGE",
    `${kind === "file" ? "File" : "Folder"} ${name} is over the 2 GiB limit for one ${kind}`,
    { name },
  );
}

function pullTooLarge(name: string, from: string): LeaseFilesError {
  return new LeaseFilesError("FILE_TOO_LARGE", `${from} is over the 2 GiB limit for one pull`, {
    name,
  });
}

function sameName(names: readonly string[], name: string): string[] {
  return names.filter((candidate) => candidate.toLowerCase() === name.toLowerCase());
}

// why: the exact spelling wins; else the first spelling in byte order, which `names` is sorted by.
function lookup(names: readonly string[], name: string): string | undefined {
  return names.includes(name) ? name : sameName(names, name)[0];
}

// why: an entry the tar holds, or bytes that are no tar, are the caller's to fix: 400, not an error of the worker.
function refusal(name: string, error: unknown): unknown {
  if (error instanceof TreeEntryError) {
    return new LeaseFilesError("BAD_REQUEST", `Folder ${name}: ${error.entry} ${error.reason}`, {});
  }
  if (error instanceof TreeFormatError) {
    return new LeaseFilesError("BAD_REQUEST", "The body is not a tar archive", {});
  }
  return error;
}

function unknownLease(grant: LeaseFilesGrant): LeaseFilesError {
  return new LeaseFilesError("UNKNOWN_LEASE", `Unknown lease: ${grant.id}`, { leaseId: grant.id });
}

function unknownFile(name: string): LeaseFilesError {
  return new LeaseFilesError("UNKNOWN_FILE", `No file ${name} in this lease`, { name });
}

function notAFile(name: string): LeaseFilesError {
  return new LeaseFilesError("NOT_A_FILE", `${name} is a folder, not a file`, { name });
}

function notAFolder(name: string): LeaseFilesError {
  return new LeaseFilesError("NOT_A_FOLDER", `${name} is a file, not a folder`, { name });
}

function leaseFull(grant: LeaseFilesGrant, usedBytes: number): LeaseFilesError {
  return new LeaseFilesError(
    "LEASE_FILES_FULL",
    `Lease ${grant.id} holds ${String(usedBytes)} bytes of files; this upload would pass the 4 GiB limit`,
    { leaseId: grant.id, usedBytes },
  );
}

/** why: every lease folder of a worker, behind the one set of rules the HTTP handler and exec share. */
export class LeaseFolders {
  readonly #deps: LeaseFilesDeps;
  readonly #limits;
  readonly #states = new Map<string, GrantState>();

  constructor(deps: LeaseFilesDeps) {
    this.#deps = deps;
    this.#limits = deps.limits ?? DEFAULT_LIMITS;
  }

  findGrant(leaseId: string): LeaseFilesGrant | undefined {
    return this.#deps.findGrant(leaseId);
  }

  async folderOf(grant: LeaseFilesGrant): Promise<string> {
    const folder = this.#pathOf(grant);
    await this.#track(this.#stateOf(grant), grant, () =>
      this.#deps.filesystem.mkdirp(folder, { mode: 0o700 }),
    );
    return folder;
  }

  /** why: the lease ended: nothing more is written, a running upload answers `UNKNOWN_LEASE`, and what was already running settles before the folder goes. */
  async end(grant: LeaseFilesGrant): Promise<void> {
    const state = this.#stateOf(grant);
    state.ended = true;
    for (const upload of state.uploads) upload.abort.abort(unknownLease(grant));
    while (state.inFlight.size > 0) await Promise.allSettled(state.inFlight);
    try {
      await this.#deps.filesystem.rm(this.#pathOf(grant));
    } catch (error: unknown) {
      this.#deps.logger.warn("A lease's file folder could not be removed; startup removes it", {
        error: errorMessage(error),
        leaseId: grant.id,
      });
    }
  }

  /** why: startup removes the folder of every lease no longer live and the upload files a restart left in the rest. */
  async sweep(live: readonly { readonly id: string; readonly grantedAt: number }[]): Promise<void> {
    const { filesystem, logger } = this.#deps;
    const root = join(this.#deps.dataDirectory, "lease-files");
    const kept = new Set(live.map((grant) => folderKey(grant.id, grant.grantedAt)));
    const entries = await filesystem.readdir(root).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      try {
        const folder = join(root, entry);
        if (!kept.has(entry)) {
          await filesystem.rm(folder);
          continue;
        }
        for (const inner of await filesystem.readdir(folder)) {
          if (inner.startsWith(".upload-")) await filesystem.rm(join(folder, inner));
        }
      } catch (error: unknown) {
        logger.warn("A lease file folder could not be swept", {
          entry,
          error: errorMessage(error),
        });
      }
    }
  }

  async #track<T>(state: GrantState, grant: LeaseFilesGrant, work: () => Promise<T>): Promise<T> {
    const running = (async () => {
      if (state.ended) throw unknownLease(grant);
      return work();
    })();
    state.inFlight.add(running);
    try {
      return await running;
    } finally {
      state.inFlight.delete(running);
    }
  }

  async openFile(grant: LeaseFilesGrant, name: string): Promise<LeaseFileView> {
    const { stored, kind } = await this.#find(grant, name);
    if (kind === "directory") throw notAFile(name);
    const file = await this.#deps.filesystem.openFile(join(this.#pathOf(grant), stored));
    return { name: stored, ...file };
  }

  /** why: the folder `name` as a tar of what is in it; a link that leads out, and what is no file, folder or link, is left out (ADR 0100 §2). */
  async openFolder(grant: LeaseFilesGrant, name: string): Promise<ReadableStream<Uint8Array>> {
    const { stored, kind } = await this.#find(grant, name);
    if (kind === "file") throw notAFolder(name);
    return this.#deps.archive.pack(join(this.#pathOf(grant), stored), {
      links: "skip",
      top: false,
    });
  }

  /** why: the stored file or folder goes to the driver as a tar on the worker's disk, which is removed whatever the copy's end (ADR 0100 §3). The answer comes at 300 s even when the driver has not returned; the lease's end still waits for it. */
  async push(
    grant: LeaseFilesGrant,
    name: string,
    target: { readonly app: string; readonly to: string },
  ): Promise<void> {
    this.#requireAppFiles(grant);
    await this.#withinDeadline(grant, target.app, "into", (running) =>
      this.#copyIntoApp(grant, name, target, running.abort.signal),
    );
  }

  /** why: the path of the app's container comes back as a tar on the worker's disk and is unpacked beside the lease's files, then renamed into place, so a failed pull leaves nothing under the name (ADR 0100 §1, §3). */
  async pull(
    grant: LeaseFilesGrant,
    name: string,
    target: { readonly app: string; readonly from: string },
  ): Promise<LeaseFileEntry> {
    const appFiles = this.#requireAppFiles(grant);
    const state = this.#stateOf(grant);
    return this.#withWriter(state, name, () =>
      this.#withinDeadline(grant, target.app, "out of", (running) =>
        this.#copyOutOfApp(grant, appFiles, name, target, running, state),
      ),
    );
  }

  #requireAppFiles(grant: LeaseFilesGrant): LeaseAppFiles {
    const { appFiles } = this.#deps;
    if (appFiles === undefined || !appFiles.supports(grant)) {
      throw new LeaseFilesError(
        "APP_FILES_UNSUPPORTED",
        "App files need an iOS simulator, an Android emulator or an Android phone",
        {},
      );
    }
    return appFiles;
  }

  async #withinDeadline<T>(
    grant: LeaseFilesGrant,
    app: string,
    direction: "into" | "out of",
    work: (running: RunningUpload) => Promise<T>,
  ): Promise<T> {
    const { clock } = this.#deps;
    const state = this.#stateOf(grant);
    const running: RunningUpload = { abort: new AbortController(), received: 0 };
    const copy = this.#track(state, grant, async () => {
      state.uploads.add(running);
      try {
        return await work(running);
      } finally {
        state.uploads.delete(running);
      }
    });
    let timer: TimerHandle | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = clock.setTimer(APP_FILES_TIMEOUT_MS, () => {
        const refusal = new LeaseFilesError(
          "APP_FILES_FAILED",
          `Copying ${direction} ${app} did not finish in ${String(APP_FILES_TIMEOUT_MS / 1000)} s`,
          { app },
        );
        running.abort.abort(refusal);
        reject(refusal);
      });
    });
    try {
      return await Promise.race([copy, timedOut]);
    } finally {
      if (timer !== undefined) clock.cancel(timer);
    }
  }

  async #copyOutOfApp(
    grant: LeaseFilesGrant,
    appFiles: LeaseAppFiles,
    name: string,
    target: { readonly app: string; readonly from: string },
    running: RunningUpload,
    state: GrantState,
  ): Promise<LeaseFileEntry> {
    const { filesystem } = this.#deps;
    const folder = await this.folderOf(grant);
    await this.#requireDisk(grant, name, folder);
    const stored = await this.#folderBytes(folder, name.toLowerCase());
    const id = this.#deps.idGenerator.generate();
    const archive = join(folder, `.upload-${id}.tar`);
    const unpacked = join(folder, `.upload-${id}`);
    try {
      await appFiles.read(
        grant,
        {
          app: target.app,
          archive,
          from: target.from,
          onBytes: (total) => {
            const others = this.#otherBytes(state, running);
            running.received = total;
            if (total > this.#limits.fileBytes) throw pullTooLarge(name, target.from);
            if (stored + others + total > this.#limits.leaseBytes) {
              throw leaseFull(grant, stored + others);
            }
          },
        },
        running.abort.signal,
      );
      await filesystem.mkdir(unpacked, { mode: 0o700 });
      const file = await filesystem.openFile(archive);
      let size: number;
      try {
        ({ size } = await this.#deps.archive.unpack(unpacked, file.read(), {
          links: "skip",
          signal: running.abort.signal,
          strip: 0,
          top: true,
        }));
      } catch (error: unknown) {
        if (!(error instanceof TreeEntryError || error instanceof TreeFormatError)) throw error;
        throw new LeaseFilesError(
          "APP_FILES_FAILED",
          `Copying out of ${target.app} failed: ${errorMessage(error)}`,
          { app: target.app },
        );
      } finally {
        await file.close();
      }
      const [top] = await filesystem.readdir(unpacked);
      // why: the unpack leaves out a top entry that is a link, a pipe, a `._` file or a name with a `\`, so nothing is there to store.
      if (top === undefined) {
        throw new LeaseFilesError(
          "APP_FILES_FAILED",
          `Copying out of ${target.app} failed: ${target.from} was left out of the pull. A pull keeps only files and folders, and the links inside a folder that stay inside that folder, with names it can copy.`,
          { app: target.app },
        );
      }
      const kind =
        (await filesystem.lstat(join(unpacked, top))).kind === "directory" ? "folder" : "file";
      await this.#clearName(grant, folder, name, kind);
      if (state.ended) throw unknownLease(grant);
      await filesystem.rename(join(unpacked, top), join(folder, name));
      return { kind, name, size };
    } finally {
      await filesystem.rm(archive);
      await filesystem.rm(unpacked);
    }
  }

  async #copyIntoApp(
    grant: LeaseFilesGrant,
    name: string,
    target: { readonly app: string; readonly to: string },
    signal: AbortSignal,
  ): Promise<void> {
    const { appFiles, filesystem } = this.#deps;
    const { stored, kind } = await this.#find(grant, name);
    const folder = await this.folderOf(grant);
    await this.#requireDisk(grant, name, folder);
    const archive = join(folder, `.upload-${this.#deps.idGenerator.generate()}.tar`);
    try {
      try {
        await filesystem.writeFileStream(
          archive,
          this.#deps.archive.pack(join(folder, stored), { links: "skip", top: kind === "file" }),
          { mode: 0o600 },
        );
      } catch (error: unknown) {
        if (!(error instanceof TreeEntryError)) throw error;
        throw new LeaseFilesError(
          "APP_FILES_FAILED",
          `Copying into ${target.app} failed: ${error.entry} ${error.reason}`,
          { app: target.app },
        );
      }
      await appFiles?.write(grant, { app: target.app, archive, to: target.to }, signal);
    } finally {
      await filesystem.rm(archive);
    }
  }

  async #find(
    grant: LeaseFilesGrant,
    name: string,
  ): Promise<{ readonly stored: string; readonly kind: "file" | "directory" }> {
    const stored = lookup(await this.#names(grant, true), name);
    const details =
      stored === undefined
        ? undefined
        : await this.#deps.filesystem
            .lstat(join(this.#pathOf(grant), stored))
            .catch(() => undefined);
    if (stored === undefined || (details?.kind !== "file" && details?.kind !== "directory")) {
      throw unknownFile(name);
    }
    return { kind: details.kind, stored };
  }

  async list(grant: LeaseFilesGrant): Promise<readonly LeaseFileEntry[]> {
    const folder = this.#pathOf(grant);
    const files: LeaseFileEntry[] = [];
    for (const name of await this.#names(grant, true)) {
      const path = join(folder, name);
      const isFolder =
        (await this.#deps.filesystem.lstat(path).catch(() => undefined))?.kind === "directory";
      files.push(
        isFolder
          ? { kind: "folder", name, size: await this.#folderBytes(path, undefined) }
          : { kind: "file", name, size: await this.#sizeOf(path) },
      );
    }
    return files;
  }

  async remove(grant: LeaseFilesGrant, name: string): Promise<void> {
    const spellings = sameName(await this.#names(grant, true), name);
    if (spellings.length === 0) throw unknownFile(name);
    for (const spelling of spellings) {
      await this.#deps.filesystem.rm(join(this.#pathOf(grant), spelling));
    }
  }

  // why: only regular files whose names pass the name rule are the lease's files; a command may have left a subfolder or `my file.png` beside them. A name a put replaces is held by a folder too.
  async #names(grant: LeaseFilesGrant, withFolders = false): Promise<string[]> {
    const { filesystem } = this.#deps;
    const folder = this.#pathOf(grant);
    const entries = await filesystem.readdir(folder).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const names: string[] = [];
    for (const entry of entries) {
      if (!isFileName(entry)) continue;
      const details = await filesystem.lstat(join(folder, entry)).catch(() => undefined);
      if (details?.kind === "file" || (withFolders && details?.kind === "directory")) {
        names.push(entry);
      }
    }
    return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async put(
    grant: LeaseFilesGrant,
    name: string,
    body: ReadableStream<Uint8Array>,
    contentLength: number | undefined,
  ): Promise<LeaseFileEntry> {
    const stored = await this.#write(grant, name, "file", body, contentLength, (path, guarded) =>
      this.#deps.filesystem.writeFileStream(path, guarded, { mode: 0o600 }),
    );
    return { ...stored, kind: "file" };
  }

  async putFolder(
    grant: LeaseFilesGrant,
    name: string,
    body: ReadableStream<Uint8Array>,
    contentLength: number | undefined,
  ): Promise<LeaseFileEntry> {
    const stored = await this.#write(
      grant,
      name,
      "folder",
      body,
      contentLength,
      async (path, guarded) => {
        await this.#deps.filesystem.mkdir(path, { mode: 0o700 });
        try {
          return (await this.#deps.archive.unpack(path, guarded, { links: "refuse", strip: 0 }))
            .size;
        } catch (error: unknown) {
          throw refusal(name, error);
        }
      },
    );
    return { ...stored, kind: "folder" };
  }

  // why: a file and a folder share the name's writer slot, the disk and size checks and the running-upload count; only what writes the temporary entry differs.
  async #write(
    grant: LeaseFilesGrant,
    name: string,
    kind: "file" | "folder",
    body: ReadableStream<Uint8Array>,
    contentLength: number | undefined,
    writeInto: (path: string, body: ReadableStream<Uint8Array>) => Promise<number>,
  ): Promise<{ readonly name: string; readonly size: number }> {
    if (contentLength !== undefined && contentLength > this.#limits.fileBytes) {
      throw tooLarge(name, kind);
    }
    const state = this.#stateOf(grant);
    return this.#withWriter(state, name, () =>
      this.#track(state, grant, () =>
        this.#receive(grant, name, kind, state, body, contentLength, writeInto),
      ),
    );
  }

  // why: one writer per lowercase name, whatever it writes.
  async #withWriter<T>(state: GrantState, name: string, work: () => Promise<T>): Promise<T> {
    const slot = name.toLowerCase();
    if (state.writers.has(slot)) {
      throw new LeaseFilesError("FILE_BUSY", `File ${name} is being uploaded by another request`, {
        name,
      });
    }
    state.writers.add(slot);
    try {
      return await work();
    } finally {
      state.writers.delete(slot);
    }
  }

  async #receive(
    grant: LeaseFilesGrant,
    name: string,
    kind: "file" | "folder",
    state: GrantState,
    body: ReadableStream<Uint8Array>,
    contentLength: number | undefined,
    writeInto: (path: string, body: ReadableStream<Uint8Array>) => Promise<number>,
  ): Promise<{ readonly name: string; readonly size: number }> {
    const { filesystem } = this.#deps;
    const folder = await this.folderOf(grant);
    await this.#requireDisk(grant, name, folder);
    const stored = await this.#folderBytes(folder, name.toLowerCase());
    const upload: RunningUpload = { abort: new AbortController(), received: 0 };
    const others = () => this.#otherBytes(state, upload);
    if (stored + others() + (contentLength ?? 0) > this.#limits.leaseBytes) {
      throw leaseFull(grant, stored + others());
    }
    // why: a lease that ended during the checks above aborted only the uploads it knew; one registered now would run on until its body ends, stalls or passes a limit.
    if (state.ended) throw unknownLease(grant);
    state.uploads.add(upload);
    const temporary = join(folder, `.upload-${this.#deps.idGenerator.generate()}`);
    try {
      const size = await writeInto(
        temporary,
        guardedBody(body, {
          clock: this.#deps.clock,
          onChunk: (chunk) => {
            const beforeThis = others();
            upload.received += chunk.byteLength;
            if (upload.received > this.#limits.fileBytes) throw tooLarge(name, kind);
            if (stored + beforeThis + upload.received > this.#limits.leaseBytes) {
              throw leaseFull(grant, stored + beforeThis);
            }
          },
          onStalled: () =>
            new LeaseFilesError(
              "UPLOAD_STALLED",
              `No bytes of ${name} arrived for ${String(this.#limits.silenceMs / 1000)} s`,
              { name },
            ),
          signal: upload.abort.signal,
          silenceMs: this.#limits.silenceMs,
        }),
      );
      await this.#clearName(grant, folder, name, kind);
      if (state.ended) throw unknownLease(grant);
      await filesystem.rename(temporary, join(folder, name));
      return { name, size };
    } catch (error: unknown) {
      await filesystem.rm(temporary);
      throw error;
    } finally {
      state.uploads.delete(upload);
    }
  }

  // why: a lease's bytes count what is stored plus what the other running uploads and pulls have received.
  #otherBytes(state: GrantState, own: RunningUpload): number {
    return [...state.uploads].reduce(
      (sum, running) => (running === own ? sum : sum + running.received),
      0,
    );
  }

  async #requireDisk(grant: LeaseFilesGrant, name: string, folder: string): Promise<void> {
    const diskPressureThreshold = this.#deps.diskPressureThreshold();
    const free = await this.#deps.filesystem.diskFree(folder);
    if (free < diskPressureThreshold) {
      throw new LeaseFilesError(
        "INSUFFICIENT_DISK_SPACE",
        `Not enough free disk space to store ${name}: the worker keeps ${gibibytes(diskPressureThreshold)} free, only ${gibibytes(free)} available`,
        { availableBytes: free, platform: grant.platform, requiredBytes: diskPressureThreshold },
      );
    }
  }

  // why: the rename replaces a file of the exact name in one step, so the name never answers 404 in between; every other spelling, and a folder, goes first.
  async #clearName(
    grant: LeaseFilesGrant,
    folder: string,
    name: string,
    kind: "file" | "folder",
  ): Promise<void> {
    const { filesystem } = this.#deps;
    for (const held of sameName(await this.#names(grant, true), name)) {
      const replacedByRename =
        kind === "file" &&
        held === name &&
        (await filesystem.lstat(join(folder, held)).catch(() => undefined))?.kind === "file";
      if (!replacedByRename) await filesystem.rm(join(folder, held));
    }
  }

  #pathOf(grant: LeaseFilesGrant): string {
    return join(this.#deps.dataDirectory, "lease-files", folderKey(grant.id, grant.grantedAt));
  }

  #stateOf(grant: LeaseFilesGrant): GrantState {
    const key = folderKey(grant.id, grant.grantedAt);
    let state = this.#states.get(key);
    if (state === undefined) {
      state = { ended: false, inFlight: new Set(), uploads: new Set(), writers: new Set() };
      this.#states.set(key, state);
    }
    return state;
  }

  // why: a file listed a moment ago may be gone (a command removed it), and it then counts for nothing.
  async #sizeOf(path: string): Promise<number> {
    try {
      return (await this.#deps.filesystem.stat(path)).size;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  // why: every entry counts, whoever wrote it (subfolders walked, symlinks not followed); upload temp files are the running uploads' received bytes instead.
  async #folderBytes(folder: string, replacing: string | undefined): Promise<number> {
    const { filesystem } = this.#deps;
    let total = 0;
    for (const entry of await filesystem.readdir(folder)) {
      if (entry.startsWith(".upload-")) continue;
      if (replacing !== undefined && entry.toLowerCase() === replacing) continue;
      const child = join(folder, entry);
      const details = await filesystem.lstat(child).catch(() => undefined);
      if (details?.kind === "directory") total += await this.#folderBytes(child, undefined);
      else if (details?.kind === "file") total += await this.#sizeOf(child);
    }
    return total;
  }
}
