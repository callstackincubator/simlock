import { randomUUID } from "node:crypto";
import { openSync, closeSync } from "node:fs";
import { createServer, type Socket } from "node:net";

// why: architecture rule 11, every wait an adapter makes is bounded; opening and accepting one local pipe takes milliseconds.
const OPEN_TIMEOUT_MS = 10_000;

/**
 * why: the two ends of one connected named pipe. `stdin` is the client end as an open file
 * descriptor (a plain, non-overlapped handle, which a console program reads with ordinary reads);
 * `writeEnd` is the server end, which `conhost.exe` inherits as an extra handle so its stdin never
 * ends while it runs.
 */
export interface StdinPipePair {
  readonly stdin: number;
  readonly writeEnd: Socket;
}

/** why: the runner needs only the pair, and a test hands it a fixed one. */
export interface StdinPairSource {
  pair(): StdinPipePair;
}

/**
 * why: `pending` tells a caller that asked before the first pair was open (a short wait, not a
 * failure) from one that asked after opening failed (`cause` says why).
 */
export class HeadlessStdinError extends Error {
  constructor(
    readonly pending: boolean,
    cause?: unknown,
  ) {
    super(
      pending
        ? "The stdin pipe for a detached child is still being opened; retry in a moment"
        : "Opening the stdin pipe for a detached child failed",
      cause === undefined ? undefined : { cause },
    );
    this.name = "HeadlessStdinError";
  }
}

/**
 * why: `conhost.exe --headless` ends with its stdin, and the NUL device `"ignore"` gives ends at
 * once (#1920). A pipe the daemon alone holds ends with the daemon, and the adb server and the
 * emulators must outlive it. So conhost gets a connected pair: stdin is one end and conhost
 * inherits the other as an extra handle, which nothing writes to, so stdin ends only with conhost.
 *
 * One pair serves every child of the process, opened once. Each child holds its own duplicates of
 * both ends, so one conhost ending closes only its copies and leaves the others' stdin open, and
 * the caller closes nothing per spawn (nothing to leak when a spawn fails). The caller's ends are
 * unreferenced, so they never keep the daemon alive, and when the daemon ends they close with it
 * while each conhost's copies stay open.
 *
 * `NodeProcessRunner.spawn` is synchronous and a server end is only accepted on the event loop,
 * so the pair is opened when the runner is built; a spawn made before it is open, or after opening
 * failed, throws a `HeadlessStdinError` the caller sees, and never falls back to another stdin.
 */
export class HeadlessStdin implements StdinPairSource {
  #state:
    | { readonly kind: "pending" }
    | { readonly kind: "ready"; readonly pair: StdinPipePair }
    | { readonly kind: "failed"; readonly error: unknown } = { kind: "pending" };
  readonly #open: () => Promise<StdinPipePair>;

  constructor(open: () => Promise<StdinPipePair> = openStdinPipePair) {
    this.#open = open;
    this.#begin();
  }

  pair(): StdinPipePair {
    switch (this.#state.kind) {
      case "ready":
        return this.#state.pair;
      case "pending":
        throw new HeadlessStdinError(true);
      case "failed": {
        const error = this.#state.error;
        // why: a failure may have been temporary, so the next spawn tries once more.
        this.#begin();
        throw new HeadlessStdinError(false, error);
      }
    }
  }

  #begin(): void {
    this.#state = { kind: "pending" };
    // why: `open` may throw before it returns a promise.
    new Promise<StdinPipePair>((resolve) => {
      resolve(this.#open());
    }).then(
      (pair) => {
        this.#state = { kind: "ready", pair };
      },
      (error: unknown) => {
        this.#state = { kind: "failed", error };
      },
    );
  }
}

let shared: HeadlessStdin | undefined;

/** why: one pair per process, however many runners it builds. */
export function sharedHeadlessStdin(): HeadlessStdin {
  shared ??= new HeadlessStdin();
  return shared;
}

/** why: Windows only, a named pipe's client end opens as a file; a Unix socket does not. */
export async function openStdinPipePair(
  path: string = `\\\\.\\pipe\\simlock-stdin-${String(process.pid)}-${randomUUID()}`,
): Promise<StdinPipePair> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    let timer: NodeJS.Timeout | undefined;
    const accepted = new Promise<Socket>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`The pipe ${path} was not accepted within ${String(OPEN_TIMEOUT_MS)} ms`));
      }, OPEN_TIMEOUT_MS);
      server.once("connection", resolve);
      server.once("error", reject);
    });
    // why: the wait is only read after the client end opens; a throw before that must not leave a rejection nobody handles.
    accepted.catch(() => undefined);
    try {
      const stdin = openSync(path, "r+");
      try {
        const writeEnd = await accepted;
        // why: nothing reads or writes the ends here, and an error on a pipe nobody uses must not end the daemon.
        writeEnd.on("error", () => undefined);
        writeEnd.unref();
        return { stdin, writeEnd };
      } catch (error) {
        closeSync(stdin);
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  } finally {
    // why: closing the listener leaves the accepted connection open.
    server.close();
  }
}
