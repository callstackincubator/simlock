import type { Filesystem } from "../../../ports/filesystem/index.js";
import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver.js";
import { AppFilesError, type AppFiles, type AppFilesWrite } from "./app-files.js";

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

  constructor(private readonly filesystem: Filesystem) {}

  serve(_app: string, _from: string, _archive: Uint8Array<ArrayBuffer>): void {}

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
}
