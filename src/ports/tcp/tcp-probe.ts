import { createConnection, type Socket } from "node:net";

import type { LoopbackHost } from "./tcp-stream.js";

/**
 * why: Asks whether a loopback port is in use. Simlock needs this to decide whether the port
 * it wants for its own server is already taken, which is a fail-closed decision rather
 * than a diagnostic one -- see ADR 0001.
 */
export interface TcpProbe {
  /** why: true when something is accepting connections on `<host>:<port>` right now; the host is `127.0.0.1` unless named. */
  isListening(port: number, timeoutMs?: number, host?: LoopbackHost): Promise<boolean>;
  /**
   * why: Writes `payload` to `127.0.0.1:<port>` and resolves with whatever came back before the
   * peer closed or the timeout elapsed -- an empty string when it answered nothing.
   *
   * Deliberately dumb: what the bytes mean belongs to the caller (adb's host-service
   * framing is the Android driver's business), while opening a loopback socket is an
   * external API and so belongs behind a port like every other one (architecture rule 9).
   * Rejects only when the connection itself failed, or was not open within 5 s, because a
   * caller cannot tell "the server said nothing" from "there was no server" if both resolve
   * the same way. `timeoutMs` counts from the open connection, not from the call.
   */
  send(port: number, payload: string, timeoutMs?: number): Promise<string>;
}

/**
 * why: Short by design: this probes loopback, where a connection either completes almost
 * immediately or is not going to. It is also called in a polling loop while waiting for a
 * server to come up, so a generous timeout would slow that loop down for no information.
 */
const DEFAULT_TIMEOUT_MS = 250;

/** why: Bounds `send`'s connect alone (architecture rule 11); generous because a starved host, not the peer, is what makes a loopback connect slow. */
const CONNECT_TIMEOUT_MS = 5_000;

export interface NodeTcpProbeOptions {
  /** why: Lets a test hand `send` a socket it drives by hand, since a held connect cannot be made with a real loopback socket. */
  readonly connect?: (options: { readonly host: string; readonly port: number }) => Socket;
  readonly connectTimeoutMs?: number;
}

export class NodeTcpProbe implements TcpProbe {
  readonly #connect: NonNullable<NodeTcpProbeOptions["connect"]>;
  readonly #connectTimeoutMs: number;

  constructor(options: NodeTcpProbeOptions = {}) {
    this.#connect = options.connect ?? createConnection;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  }

  async isListening(
    port: number,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    host: LoopbackHost = "127.0.0.1",
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let socket: Socket;
      try {
        socket = createConnection({ host, port });
      } catch {
        // why: `createConnection` throws synchronously (`ERR_SOCKET_BAD_PORT`) for a port
        // outside 0-65535 or one that is not an integer. That has to answer like every
        // other failure here -- nothing is serving a port nothing can listen on -- or a
        // misconfigured port number would reject out of a call whose whole contract is to
        // report `true` or `false`.
        resolve(false);
        return;
      }

      const settle = (listening: boolean): void => {
        socket.destroy();
        resolve(listening);
      };

      socket.setTimeout(timeoutMs);
      socket.once("connect", () => settle(true));
      socket.once("timeout", () => settle(false));
      // why: A refused connection is the expected answer for a free port, not a failure to
      // report: everything that goes wrong here means "nothing is serving this port".
      socket.once("error", () => settle(false));
    });
  }

  async send(
    port: number,
    payload: string,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let socket: Socket;
      try {
        socket = this.#connect({ host: "127.0.0.1", port });
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      let received = "";
      let open = false;
      let settled = false;
      const settle = (outcome: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        outcome();
      };

      socket.setEncoding("utf8");
      // why: The silence timeout must not start before the connection is open. A host starved
      // for longer than it runs its timers before it polls the socket the kernel has already
      // connected, so a timeout armed here resolves `""` with the payload never written, and
      // the caller takes that for an answer of silence. The connect gets its own, longer bound.
      socket.setTimeout(this.#connectTimeoutMs);
      socket.once("connect", () => {
        open = true;
        socket.setTimeout(timeoutMs);
        socket.write(payload);
      });
      socket.on("data", (chunk: string) => {
        received += chunk;
      });
      // why: A peer that answers and then holds the connection open is the normal case for the
      // one service this carries, so a timeout once connected is a completion condition rather
      // than a failure: whatever arrived by then is the answer. One while still connecting
      // means nothing was sent, which must not read as an answer of silence.
      socket.once("timeout", () => {
        settle(() =>
          open
            ? resolve(received)
            : reject(new Error(`connect to 127.0.0.1:${String(port)} timed out`)),
        );
      });
      socket.once("close", () => settle(() => resolve(received)));
      socket.once("error", (error) => settle(() => reject(error)));
    });
  }
}

export interface FakeSend {
  readonly port: number;
  readonly payload: string;
  readonly timeoutMs?: number;
}

export class FakeTcpProbe implements TcpProbe {
  readonly sends: FakeSend[] = [];
  readonly #listening = new Set<string>();
  #reply = "";
  #sendFailure: Error | undefined;

  constructor(listeningPorts: readonly number[] = []) {
    for (const port of listeningPorts) {
      this.startListening(port);
    }
  }

  async isListening(
    port: number,
    _timeoutMs?: number,
    host: LoopbackHost = "127.0.0.1",
  ): Promise<boolean> {
    return this.#listening.has(`${host}:${String(port)}`);
  }

  async send(port: number, payload: string, timeoutMs?: number): Promise<string> {
    this.sends.push(timeoutMs === undefined ? { payload, port } : { payload, port, timeoutMs });

    if (this.#sendFailure !== undefined) {
      throw this.#sendFailure;
    }

    return this.#reply;
  }

  replyWith(reply: string): void {
    this.#reply = reply;
  }

  failSendsWith(error: Error): void {
    this.#sendFailure = error;
  }

  startListening(port: number, host: LoopbackHost = "127.0.0.1"): void {
    this.#listening.add(`${host}:${String(port)}`);
  }
}
