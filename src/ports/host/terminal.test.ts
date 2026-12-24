import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NodeTerminal, type TerminalInput } from "./index.js";

const HIDE = "\u001b[?25l";
const SHOW = "\u001b[?25h";

/** why: a terminal's stream as Node gives it: what is typed while it is paused waits, and is read when it resumes. */
class TypedInput extends EventEmitter {
  raw = false;
  reading = false;
  referenced = true;
  readonly #waiting: string[] = [];

  setEncoding(): this {
    return this;
  }
  setRawMode(raw: boolean): this {
    this.raw = raw;
    return this;
  }
  resume(): this {
    this.reading = true;
    queueMicrotask(() => {
      for (const chunk of this.#waiting.splice(0)) this.emit("data", chunk);
    });
    return this;
  }
  pause(): this {
    this.reading = false;
    return this;
  }
  ref(): this {
    this.referenced = true;
    return this;
  }
  unref(): this {
    this.referenced = false;
    return this;
  }
  type(chunk: string): void {
    if (this.reading) this.emit("data", chunk);
    else this.#waiting.push(chunk);
  }
}

const ESCAPE_MS = 5;

function openTerminal(env: NodeJS.ProcessEnv = {}, backgroundMs = 5) {
  const input = new TypedInput();
  const killed: string[] = [];
  const owner = Object.assign(new EventEmitter(), {
    pid: 42,
    kill: (pid: number, signal: string) => killed.push(`${String(pid)} ${signal}`) > 0,
  });
  const screen = { text: "", write: (text: string) => (screen.text += text) };
  const keys: string[] = [];
  const others = { count: 0 };
  const session = new NodeTerminal({
    env,
    input: () => input as unknown as TerminalInput,
    output: screen,
    process: owner as never,
    quietMs: 5,
    backgroundMs,
    escapeMs: ESCAPE_MS,
  }).open(
    (key) => keys.push(key),
    () => (others.count += 1),
  );
  return { others, input, keys, killed, owner, screen, session };
}

describe("NodeTerminal", () => {
  afterEach(() => vi.useRealTimers());

  it("names the keys a menu needs, hands on letters as they are, and drops every other sequence", () => {
    const { input, keys, screen } = openTerminal();
    expect(input.raw).toBe(true);
    expect(screen.text).toBe(HIDE);
    input.type("\u001b[A\u001b[B\u001bOA2y\b\u007f\r\u001b[1;5C\u001b[200~\t\u0003");
    expect(keys).toEqual([
      "up",
      "down",
      "up",
      "2",
      "y",
      "backspace",
      "backspace",
      "enter",
      "ctrl-c",
    ]);
  });

  it("joins a key whose sequence came in pieces, and neither an Escape nor half a sequence holds back the next key or Ctrl-C", () => {
    const presses = (...chunks: readonly string[]): string[] => {
      const { input, keys } = openTerminal();
      for (const chunk of chunks) input.type(chunk);
      return keys;
    };
    expect(presses("\u001b", "[", "B", "\r")).toEqual(["down", "enter"]);
    expect(presses("y\u001b[1;", "5C\u001bO", "A")).toEqual(["y", "up"]);
    for (const half of ["\u001b", "\u001b[", "\u001bO", "\u001b[1;"]) {
      expect(presses(half, "\u0003").at(-1), JSON.stringify(half)).toBe("ctrl-c");
      expect(presses(half, "\r").at(-1), JSON.stringify(half)).toBe("enter");
    }
    expect(presses("\u001b", "y", "\r")).toEqual(["y", "enter"]);
  });

  it("forgets half a sequence from before the terminal was given away", async () => {
    const { input, keys, session } = openTerminal();
    input.type("\u001b[");
    await session.suspend(async () => undefined);
    input.type("2");
    expect(keys).toEqual(["2"]);
  });

  it("gives the terminal away while another program asks, and drops what was typed then", async () => {
    const { input, keys, owner, screen, session } = openTerminal();
    await session.suspend(async () => {
      expect({ raw: input.raw, reading: input.reading }).toEqual({ raw: false, reading: false });
      expect(screen.text.endsWith(SHOW)).toBe(true);
      input.type("hunter2\r");
    });
    expect(keys).toEqual([]);
    expect(input.raw).toBe(true);
    expect(screen.text.endsWith(HIDE)).toBe(true);
    input.type("y");
    expect(keys).toEqual(["y"]);

    await session.suspend(async () => {
      owner.emit("SIGINT");
    });
    expect(keys).toEqual(["y", "ctrl-c"]);
    owner.emit("SIGINT");
    expect(keys, "a signal from another program").toEqual(["y", "ctrl-c", "ctrl-c"]);
    session.close();
    expect(owner.listenerCount("SIGINT")).toBe(0);
  });

  it("leaves echo on and the cursor shown after a close, an exit and a signal, and still lets the signal end the process", () => {
    for (const [event, killed] of [
      ["close", []],
      ["exit", []],
      ["SIGTERM", ["42 SIGTERM"]],
      ["SIGHUP", ["42 SIGHUP"]],
    ] as const) {
      const visit = openTerminal();
      if (event === "close") visit.session.close();
      else visit.owner.emit(event, event);
      expect(visit.screen.text, event).toBe(`${HIDE}${SHOW}`);
      expect(visit.input, event).toMatchObject({ raw: false, reading: false, referenced: false });
      expect(visit.killed, event).toEqual(killed);
      expect(visit.owner.eventNames(), event).toEqual([]);
      expect(visit.input.eventNames(), event).toEqual([]);
      visit.session.close();
      expect(visit.screen.text, `${event}, then a second close`).toBe(`${HIDE}${SHOW}`);
    }
  });

  it("hands a signal on as Ctrl-C too, once the work the terminal was given away for has ended, so a caller that holds the signal asks nothing more", async () => {
    for (const signal of ["SIGHUP", "SIGTERM"]) {
      const asking = openTerminal();
      asking.owner.emit(signal, signal);
      expect(asking.keys, signal).toEqual(["ctrl-c"]);

      const { input, keys, owner, session } = openTerminal();
      await session.suspend(async () => {
        owner.emit(signal, signal);
        expect(keys, signal).toEqual([]);
      });
      expect(keys, signal).toEqual(["ctrl-c"]);
      expect(input.raw, signal).toBe(false);
    }
  });

  it("treats a terminal that went away as Ctrl-C", () => {
    const { input, keys } = openTerminal();
    input.emit("end");
    expect(keys).toEqual(["ctrl-c"]);
  });

  it("asks nothing on a dumb terminal, which would show the codes that redraw a question", () => {
    const asks = (env: NodeJS.ProcessEnv, tty = true) =>
      new NodeTerminal({ env, isTty: () => tty }).isInteractive();
    expect(asks({ TERM: "xterm" })).toBe(true);
    expect(asks({ TERM: "dumb" })).toBe(false);
    expect(asks({ TERM: "xterm" }, false)).toBe(false);
  });

  it("tells of a key a menu has no use for, a single Escape included, and of no key it hands on", () => {
    vi.useFakeTimers();
    for (const [chunk, count] of [
      ["\u001b", 1],
      ["\u001b\u001b", 2],
      ["\u001b[15~", 1],
      ["\t", 1],
      ["2", 0],
      ["\u001b[A", 0],
    ] as const) {
      const { input, others } = openTerminal();
      input.type(chunk);
      vi.advanceTimersByTime(ESCAPE_MS);
      expect(others.count, JSON.stringify(chunk)).toBe(count);
    }
  });

  it("reads the background from the terminal's answer in any form and any pieces, and takes the hint of the environment, else dark, when no answer comes", async () => {
    for (const [chunks, background] of [
      [["\u001b]11;rgb:ffff/ffff/ffff\u001b\\"], "light"],
      [["\u001b]11;rgb:1e/1e/2e\u0007"], "dark"],
      [["\u001b]11;rgba:f/f/e/f\u0007"], "light"],
      [["\u001b", "]1", "1;rgb:fd", "fd/f6f6/e3e3\u001b", "\\"], "light"],
    ] as const) {
      const { input, keys, screen, session } = openTerminal({}, 10_000);
      const asked = session.background();
      expect(screen.text).toBe(`${HIDE}\u001b]11;?\u001b\\`);
      for (const chunk of chunks) input.type(chunk);
      expect(await asked, JSON.stringify(chunks)).toBe(background);
      expect(keys).toEqual([]);
    }
    for (const [COLORFGBG, background] of [
      [undefined, "dark"],
      ["15;0", "dark"],
      ["0;15", "light"],
      ["0;default;7", "light"],
    ] as const) {
      const { session } = openTerminal({ COLORFGBG });
      expect(await session.background(), String(COLORFGBG)).toBe(background);
    }
  });

  it("never hands on an answer that comes too late, whole, in pieces or cut short, and still hands on the key after it", async () => {
    for (const chunks of [
      ["\u001b]11;rgb:ffff/ffff/ffff\u001b\\", "y"],
      ["\u001b]11;rgb:ff", "ff/ffff/ffff", "\u0007y"],
      ["2\u001b]11;rgb:ffff/ffff/ffff\u001b", "\\"],
    ]) {
      const { input, keys, others, session } = openTerminal();
      expect(await session.background()).toBe("dark");
      for (const chunk of chunks) input.type(chunk);
      expect(keys, JSON.stringify(chunks)).toHaveLength(1);
      expect(others.count, JSON.stringify(chunks)).toBe(0);
    }
    const { input, keys } = openTerminal();
    input.type("\u001b]11;rgb:ff");
    input.type("\u0003");
    expect(keys).toEqual(["ctrl-c"]);
  });

  it("does not take the first byte of an answer or of an arrow for an Escape when the rest comes in a piece of its own, and tells of no Escape once it is closed", async () => {
    vi.useFakeTimers();
    for (const [rest, keys] of [
      ["]11;rgb:ffff/ffff/ffff\u0007", []],
      ["[A", ["up"]],
    ] as const) {
      const visit = openTerminal({}, 10_000);
      const background = visit.session.background();
      visit.input.type("\u001b");
      visit.input.type(rest);
      vi.advanceTimersByTime(ESCAPE_MS);
      expect(visit.others.count, rest).toBe(0);
      expect(visit.keys, rest).toEqual(keys);
      if (keys.length === 0) expect(await background).toBe("light");
    }
    const late = openTerminal();
    const unanswered = late.session.background();
    vi.advanceTimersByTime(5);
    expect(await unanswered).toBe("dark");
    late.input.type("\u001b");
    late.input.type("]11;rgb:ffff/ffff/ffff\u0007");
    vi.advanceTimersByTime(ESCAPE_MS);
    expect(late.others.count).toBe(0);

    const closed = openTerminal();
    closed.input.type("\u001b");
    closed.session.close();
    vi.advanceTimersByTime(ESCAPE_MS);
    expect(closed.others.count).toBe(0);
  });

  it("draws without colour for NO_COLOR and a dumb terminal", () => {
    const colors = (env: NodeJS.ProcessEnv) => new NodeTerminal({ env }).colors;
    expect(colors({ NO_COLOR: "1", COLORTERM: "truecolor" })).toBe("none");
    expect(colors({ TERM: "dumb" })).toBe("none");
    expect(colors({ COLORTERM: "truecolor" })).toBe("truecolor");
    expect(colors({ TERM: "xterm-256color" })).toBe("256");
  });
});
