import type { Filesystem } from "../../../ports/filesystem/index.js";
import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver.js";
import {
  AppFilesError,
  type AppFiles,
  type AppFilesRead,
  type AppFilesWrite,
} from "./app-files.js";

export interface FakeAppFilesWrite {
  readonly device: VirtualDriverDevice | PhysicalDriverDevice;
  readonly app: string;
  readonly to: string;
  /** why: the archive's bytes as the driver held them, because the worker removes the file once the copy ends. */
  readonly archive: Uint8Array<ArrayBuffer>;
}

// why: a driver's `appFiles` member for tests: `writes` holds each copy with the archive it was handed, `installed` the apps the device has (all, when it is left out), and `failure` makes the next copies refuse.
export class FakeAppFiles implements AppFiles {
  readonly writes: FakeAppFilesWrite[] = [];
  installed: ReadonlySet<string> | undefined;
  failure: Error | undefined;
  readonly #served = new Map<string, Uint8Array<ArrayBuffer>>();

  constructor(private readonly filesystem: Filesystem) {}

  /** why: the tar a read of `from` in `app` writes; a path never served is not in the container. */
  serve(app: string, from: string, archive: Uint8Array<ArrayBuffer>): void {
    this.#served.set(`${app}\0${from}`, archive);
  }

  supports(): boolean {
    return true;
  }

  async write(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesWrite,
    _signal: AbortSignal,
  ): Promise<void> {
    if (this.installed !== undefined && !this.installed.has(request.app)) {
      throw new AppFilesError("UNKNOWN_APP", `${request.app} is not installed`);
    }
    if (this.failure !== undefined) throw this.failure;
    const file = await this.filesystem.openFile(request.archive);
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of file.read()) chunks.push(chunk);
    } finally {
      await file.close();
    }
    this.writes.push({
      app: request.app,
      archive: new Uint8Array(Buffer.concat(chunks)),
      device,
      to: request.to,
    });
  }

  async read(
    _device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesRead,
    _signal: AbortSignal,
  ): Promise<void> {
    if (this.installed !== undefined && !this.installed.has(request.app)) {
      throw new AppFilesError("UNKNOWN_APP", `${request.app} is not installed`);
    }
    if (this.failure !== undefined) throw this.failure;
    const archive = this.#served.get(`${request.app}\0${request.from}`);
    if (archive === undefined) {
      throw new AppFilesError("UNKNOWN_FILE", `No ${request.from} in ${request.app}`);
    }
    request.onBytes(archive.byteLength);
    await this.filesystem.writeFileStream(request.archive, new Blob([archive]).stream(), {
      mode: 0o600,
    });
  }
}
