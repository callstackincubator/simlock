import { type Role } from "../contract/index.js";
import { PROTOCOL_VERSION_RANGE } from "../contract/protocol/index.js";
import { FakeWebSocketClientConnector, type WebSocketClient } from "../ports/websocket/index.js";

// why: an answer returns this to play a farm that accepted the request and is still working on it, as a queued lease request is.
export const NO_REPLY = Symbol("no reply");

export type FarmAnswer = (payload: unknown) => unknown;

interface FarmPush {
  readonly push: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

class PushedAnswer {
  constructor(
    readonly pushes: readonly FarmPush[],
    readonly result: unknown,
  ) {}
}

// why: an answer returns this to send `pushes` for the request's id before its reply, as a farm streams the `output` of a command that is still running.
export function pushing(pushes: readonly FarmPush[], result: unknown): unknown {
  return new PushedAnswer(pushes, result);
}

export interface FarmRequest {
  readonly type: string;
  readonly payload: unknown;
}

// why: stands in for a farm's session path: it answers `hello` as a farm does and every other request from `answers` by its type, or with a `BAD_REQUEST` naming the type nobody scripted. An answer that is an `Error` with a `code` is sent as a failure frame.
export class FakeFarm extends FakeWebSocketClientConnector {
  readonly requests: FarmRequest[] = [];

  constructor(
    private readonly answers: Readonly<Record<string, FarmAnswer>> = {},
    private readonly role: Role = "agent",
  ) {
    super();
  }

  override async connect(
    url: string,
    options: Parameters<FakeWebSocketClientConnector["connect"]>[1],
  ): Promise<WebSocketClient> {
    const peer = await super.connect(url, options);
    const connection = this.connections.find((opened) => opened.peer === peer)?.peer;
    if (connection === undefined) return peer;
    const sendText = connection.sendText.bind(connection);
    connection.sendText = (text: string): void => {
      sendText(text);
      queueMicrotask(() => {
        const frame = JSON.parse(text) as { id: number; type: string; payload: unknown };
        this.requests.push({ payload: frame.payload, type: frame.type });
        const answered = this.#reply(frame);
        const reply = answered instanceof PushedAnswer ? answered.result : answered;
        const send = (value: unknown): void =>
          connection.receive(new TextEncoder().encode(JSON.stringify(value)));
        if (answered instanceof PushedAnswer) {
          for (const { payload, push } of answered.pushes) {
            send({ payload: { ...payload, requestId: frame.id }, push });
          }
        }
        if (reply !== NO_REPLY) send(reply);
      });
    };
    return peer;
  }

  #reply(frame: { id: number; type: string; payload: unknown }): unknown {
    if (frame.type === "hello") {
      return {
        id: frame.id,
        ok: true,
        payload: {
          daemonProtocolRange: PROTOCOL_VERSION_RANGE,
          principal: "tok_1",
          protocolVersion: PROTOCOL_VERSION_RANGE.max,
          role: this.role,
          version: "0.0.0-test",
        },
      };
    }
    const answer = this.answers[frame.type];
    if (answer === undefined) {
      return {
        error: { code: "BAD_REQUEST", message: `unscripted ${frame.type}` },
        id: frame.id,
        ok: false,
      };
    }
    const answered = answer(frame.payload);
    const result = answered instanceof PushedAnswer ? answered.result : answered;
    const framed = ((): unknown => {
      if (result === NO_REPLY) return NO_REPLY;
      if (result instanceof Error && "code" in result) {
        return { error: { code: result.code, message: result.message }, id: frame.id, ok: false };
      }
      return { id: frame.id, ok: true, payload: result };
    })();
    return answered instanceof PushedAnswer ? new PushedAnswer(answered.pushes, framed) : framed;
  }

  requestTypes(): string[] {
    return this.requests.map(({ type }) => type).filter((type) => type !== "hello");
  }
}
