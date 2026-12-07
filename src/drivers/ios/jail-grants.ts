import { join } from "node:path";

import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { errorMessage } from "../../shared/index.js";

export interface JailGrantsOptions {
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly jailDirectory: string;
  readonly jailRoot: string;
  readonly processRunner: ProcessRunner;
  readonly rootPid: (udid: string) => number | undefined;
}

/** why: a grant that was not applied: the reason is worded for the caller's message, and `appended` says whether a line for it is in the grants file, which the caller then releases. */
export class JailGrantError extends Error {
  constructor(
    message: string,
    readonly appended: boolean,
  ) {
    super(message);
    this.name = "JailGrantError";
  }
}

const PORT_CLASS = "com.simlock.loopback.";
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
  // why: two tunnels of one lease may hold the same port; the port's release line is written when the last holder lets go, so a refused tunnel never closes the port another one holds.
  readonly #open = new Map<string, Map<number, number>>();

  constructor(options: JailGrantsOptions) {
    this.#options = options;
  }

  #folder(udid: string): string {
    return join(this.#options.jailRoot, udid);
  }

  /** why: opens a loopback port for the simulator's root `launchd_sim` and answers when the library says it applied the line. */
  async grantPort(udid: string, port: number): Promise<void> {
    await this.#grant(udid, port);
    const holders = this.#opened(udid);
    holders.set(port, (holders.get(port) ?? 0) + 1);
  }

  async #grant(udid: string, port: number): Promise<void> {
    const loopback = `${PORT_CLASS}${udid}.${String(port)}`;
    const root = this.#options.rootPid(udid);
    if (root === undefined) {
      throw new JailGrantError(
        "the sandbox could not issue the grant: the simulator's sandbox root is not known",
        false,
      );
    }
    const token = await this.#issue(["generic", loopback, String(root)]);
    const line = await this.#append(
      udid,
      (number) => `${String(number)} grant ${loopback} ${token}`,
    );
    await this.#acknowledged(udid, line);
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
        throw new JailGrantError(
          `the sandbox could not issue the grant: ${errorMessage(error)}`,
          false,
        );
      });
    const token = result.stdout.trim();
    if (result.code !== 0 || token === "") {
      throw new JailGrantError(
        `the sandbox could not issue the grant: ${result.stderr.trim().split("\n")[0] ?? ""}`,
        false,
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

  async #acknowledged(udid: string, line: number): Promise<void> {
    const { clock, filesystem } = this.#options;
    const deadline = clock.now() + ACK_WAIT_MS;
    for (;;) {
      const text = await filesystem.readSmallRegularFile(
        join(this.#folder(udid), "ack"),
        ACK_MAX_BYTES,
      );
      if (text !== undefined && Number(text.trim()) >= line) return;
      if (clock.now() >= deadline) {
        throw new JailGrantError("the sandbox did not open the port within 2 s", true);
      }
      await new Promise<void>((resolve) => clock.setTimer(ACK_POLL_MS, resolve));
    }
  }
}
