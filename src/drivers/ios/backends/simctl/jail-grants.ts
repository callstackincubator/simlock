import { join } from "node:path";

import type { Clock } from "../../../../ports/clock/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";

export interface JailGrantsOptions {
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly jailDirectory: string;
  readonly jailRoot: string;
  readonly processRunner: ProcessRunner;
  readonly rootPid: (udid: string) => number | undefined;
}

/** why: a grant that was not applied; the reason is worded for the caller's message, and the grant has already taken back its own hold on the port. */
export class JailGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JailGrantError";
  }
}

const PORT_CLASS = "com.simlock.loopback.";
const READ_CLASS = "com.simlock.read.";
const ISSUE_TIMEOUT_MS = 10_000;
const ACK_WAIT_MS = 2_000;
const ACK_POLL_MS = 100;
const ACK_MAX_BYTES = 32;

function lastNumber(text: string): number {
  const last = text
    .split("\n")
    .filter((line) => line !== "")
    .at(-1);
  const number = Number(last?.split(" ")[0]);
  return Number.isInteger(number) ? number : 0;
}

/** why: ADR 0103 §6: the driver's side of a simulator's grants file (S2, S3): it asks `simlock-jail` for a token, appends a numbered line the jail library in the simulator applies, and waits for the library's acknowledgement. */
export class JailGrants {
  readonly #options: JailGrantsOptions;
  // why: two lines appended at once would take one number; each append reads the file's last number and writes the next after the one before it.
  #appending: Promise<unknown> = Promise.resolve();
  // why: a holder is counted from the moment its grant line is queued, before the library acknowledges it, and leaves by exactly one of: its ack failing, its listen refused, its close; the release line is written only when the count reaches zero, so no tunnel's exit closes a port another holds or is about to hold.
  readonly #open = new Map<string, Map<number, number>>();
  // why: the root `launchd_sim` pid is a boot's identity (X4), so the folder's grant is made again when it differs from the one it was made under.
  readonly #folderBoot = new Map<string, number>();

  constructor(options: JailGrantsOptions) {
    this.#options = options;
  }

  #folder(udid: string): string {
    return join(this.#options.jailRoot, udid);
  }

  /** why: opens a loopback port for the simulator's root `launchd_sim` and answers when the library says it applied the line. */
  async grantPort(udid: string, port: number): Promise<void> {
    const line = await this.#grantLine(udid, port);
    // why: counted before the line is queued, so a close that runs while it waits sees this holder and writes no release after it.
    const holders = this.#opened(udid);
    holders.set(port, (holders.get(port) ?? 0) + 1);
    try {
      await this.#acknowledged(udid, await this.#append(udid, line));
    } catch (error) {
      await this.releasePort(udid, port).catch(() => undefined);
      throw error;
    }
  }

  /** why: lets the simulator read the lease's folder (ADR 0103 §7) and answers when the library says it applied the line. */
  async grantFolder(udid: string, folder: string): Promise<void> {
    const root = this.#options.rootPid(udid);
    if (root !== undefined && this.#folderBoot.get(udid) === root) return;
    const read = `${READ_CLASS}${udid}`;
    const token = await this.#issue(["file", read, folder]);
    await this.#acknowledged(
      udid,
      await this.#append(udid, (number) => `${String(number)} grant ${read} ${token}`),
      "lease's folder",
    );
    if (root !== undefined) this.#folderBoot.set(udid, root);
  }

  async #grant(udid: string, port: number): Promise<void> {
    const line = await this.#grantLine(udid, port);
    await this.#acknowledged(udid, await this.#append(udid, line));
  }

  async #grantLine(udid: string, port: number): Promise<(number: number) => string> {
    const loopback = `${PORT_CLASS}${udid}.${String(port)}`;
    const root = this.#options.rootPid(udid);
    if (root === undefined) {
      throw new JailGrantError(
        "the sandbox could not issue the grant: the simulator's sandbox root is not known",
      );
    }
    const token = await this.#issue(["generic", loopback, String(root)]);
    return (number) => `${String(number)} grant ${loopback} ${token}`;
  }

  /** why: lets go of the port for one holder and closes it when no holder is left; nothing waits, because a release that is late only leaves a port open for the lease's own simulator. */
  async releasePort(udid: string, port: number): Promise<void> {
    const loopback = `${PORT_CLASS}${udid}.${String(port)}`;
    const holders = this.#opened(udid);
    const left = (holders.get(port) ?? 1) - 1;
    if (left > 0) {
      holders.set(port, left);
      return;
    }
    holders.delete(port);
    await this.#append(udid, (number) => `${String(number)} release ${loopback}`);
  }

  /** why: a boot Simlock made starts an empty grants file, and any boot gives the simulator a new root `launchd_sim`, so each port its tunnels hold open is granted once more, bound to the new root; one that fails does not stop the rest, and the caller gets each failure. */
  async reissue(
    udid: string,
  ): Promise<readonly { readonly port: number; readonly error: unknown }[]> {
    const failures: { readonly port: number; readonly error: unknown }[] = [];
    for (const port of this.#opened(udid).keys()) {
      try {
        await this.#grant(udid, port);
      } catch (error: unknown) {
        failures.push({ port, error });
      }
    }
    return failures;
  }

  #opened(udid: string): Map<number, number> {
    let ports = this.#open.get(udid);
    if (ports === undefined) {
      ports = new Map();
      this.#open.set(udid, ports);
    }
    return ports;
  }

  /** why: a crash leaves the lines of the tunnels it ended, and a daemon that starts again holds no tunnel, so every port grant still in a simulator's file is released; a lease-folder grant is another task's and stays. */
  async releaseLeftovers(): Promise<void> {
    const { filesystem, jailRoot } = this.#options;
    for (const udid of await filesystem.readdir(jailRoot).catch(() => [])) {
      const text = await filesystem.readFile(join(jailRoot, udid, "grants")).catch(() => undefined);
      if (text === undefined) continue;
      const open = new Set<string>();
      for (const line of text.split("\n")) {
        const [, verb, loopback] = line.split(" ");
        if (loopback === undefined || !loopback.startsWith(PORT_CLASS)) continue;
        if (verb === "grant") open.add(loopback);
        else if (verb === "release") open.delete(loopback);
      }
      for (const loopback of open) {
        await this.#append(udid, (number) => `${String(number)} release ${loopback}`);
      }
    }
  }

  async #issue(args: readonly string[]): Promise<string> {
    const result = await this.#options.processRunner
      .run(join(this.#options.jailDirectory, "simlock-jail"), ["issue", ...args], {
        timeoutMs: ISSUE_TIMEOUT_MS,
      })
      .catch((error: unknown) => {
        throw new JailGrantError(`the sandbox could not issue the grant: ${errorMessage(error)}`);
      });
    const token = result.stdout.trim();
    if (result.code !== 0 || token === "") {
      throw new JailGrantError(
        `the sandbox could not issue the grant: ${result.stderr.trim().split("\n")[0] ?? ""}`,
      );
    }
    return token;
  }

  async #append(udid: string, line: (number: number) => string): Promise<number> {
    const appended = this.#appending.then(async () => {
      const path = join(this.#folder(udid), "grants");
      const current = await this.#options.filesystem.readFile(path);
      const number = lastNumber(current) + 1;
      await this.#options.filesystem.writeFileInPlace(path, `${current}${line(number)}\n`, {
        mode: 0o644,
      });
      return number;
    });
    this.#appending = appended.catch(() => undefined);
    return await appended;
  }

  async #acknowledged(udid: string, line: number, opened = "port"): Promise<void> {
    const { clock, filesystem } = this.#options;
    const deadline = clock.now() + ACK_WAIT_MS;
    for (;;) {
      const text = await filesystem.readSmallRegularFile(
        join(this.#folder(udid), "ack"),
        ACK_MAX_BYTES,
      );
      if (text !== undefined && Number(text.trim()) >= line) return;
      if (clock.now() >= deadline) {
        throw new JailGrantError(`the sandbox did not open the ${opened} within 2 s`);
      }
      await new Promise<void>((resolve) => clock.setTimer(ACK_POLL_MS, resolve));
    }
  }
}
