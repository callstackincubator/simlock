import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import {
  FakeTerminal,
  NodeTerminal,
  type ScriptedAnswer,
  type TerminalInput,
} from "../ports/host/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { Prompts } from "./prompts.js";
import { openSetup } from "./setup-animation.js";
import { CONFIG, type TestGateway, TestMac, USE, type Visit } from "./test-setup.js";
import { TestOwnGateway } from "./test-setup-gateway.js";

const URL = "ws://127.0.0.1:4801";
const TOKEN = "slk_token";
const PIXELS = /[█▀▄]/;
const PLAIN = /^\nsimlock setup\n\n◆/;
const WINDOW = { columns: 80, rows: 24, colors: "truecolor" } as const;
/** why: this machine's three phones stand beside the gateway's seven, where the gap was. */
const CLOSED_UP = /^│ {15}(?:███ ?){10}$/m;
const APART = /^│ ███ ███ ███ /m;
const JOIN: readonly ScriptedAnswer[] = [
  [USE, "2", "enter"],
  ["Gateway address", ...URL, "enter"],
  ["Join token", ...TOKEN, "enter"],
];

type Moment = (terminal: FakeTerminal, elapsedMs: number) => void;

/** why: a visit that is looked at every 50 ms, as the person at the screen would. */
async function visit(
  terminal: FakeTerminal,
  {
    gateway,
    look = () => undefined,
    prepare,
  }: { gateway?: TestGateway; look?: Moment; prepare?: (mac: TestMac) => void } = {},
): Promise<Visit & { readonly mac: TestMac }> {
  const mac = await TestMac.create();
  await mac.put(CONFIG, "{}");
  if (gateway !== undefined) mac.gateways.set(URL, gateway);
  prepare?.(mac);
  const run = mac.run(["setup"], terminal);
  let ended = false;
  void run.finally(() => (ended = true));
  await advanceUntil(
    mac.clock,
    () => {
      if (!ended) look(terminal, mac.clock.now());
      return ended;
    },
    { withinMs: 90_000, stepMs: 50 },
  );
  return { ...(await run), mac };
}

/** why: does `act` once, when the visit gets there. */
function once(when: (terminal: FakeTerminal, elapsedMs: number) => boolean, act: Moment): Moment {
  let done = false;
  return (terminal, elapsedMs) => {
    if (done || !when(terminal, elapsedMs)) return;
    done = true;
    act(terminal, elapsedMs);
  };
}

const givenBack = { raw: false, cursorShown: true };

// why: these are launchd's paths, which a Windows host joins with `\`.
describe.skipIf(process.platform === "win32")("the opening of simlock setup", () => {
  it("fills 80 by 24 with the fleet for about 2.5 seconds and leaves a row of phones and the name above the first question, while NO_COLOR and a smaller window get the plain title at once", async () => {
    const terminal = new FakeTerminal([[USE, "ctrl-c"]], WINDOW);
    let most = 0;
    let askedAt = 0;
    await visit(terminal, {
      look: ({ asked, screen }, elapsedMs) => {
        const lines = screen.split("\n");
        most = Math.max(most, lines.filter((line) => PIXELS.test(line)).length);
        expect(lines.length).toBeLessThanOrEqual(24);
        expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(80);
        if (asked.length === 0) askedAt = elapsedMs;
      },
    });
    expect(most).toBeGreaterThanOrEqual(20);
    expect(askedAt).toBeGreaterThan(2_300);
    expect(askedAt).toBeLessThan(2_700);
    const [above = "", ...rest] = (terminal.asked[0] ?? "").split(" SIMLOCK  setup\n\n◆");
    expect(rest).toHaveLength(1);
    expect(above.split("\n").filter((line) => PIXELS.test(line))).toHaveLength(7);

    for (const window of [
      { ...WINDOW, colors: "none" },
      { ...WINDOW, columns: 79 },
      { ...WINDOW, rows: 23 },
      { ...WINDOW, rows: 0 },
    ] as const) {
      const plain = new FakeTerminal([[USE, "ctrl-c"]], window);
      const { mac } = await visit(plain);
      expect(plain.asked[0], JSON.stringify(window)).toMatch(PLAIN);
      expect(mac.clock.now(), JSON.stringify(window)).toBe(0);
    }
  });

  it("is skipped by any key, also one typed before it began, and that key, a second press and one held down answer nothing", async () => {
    const presses: Record<string, (terminal: FakeTerminal) => void> = {
      enter: (terminal) => terminal.type("enter"),
      "a number": (terminal) => terminal.type("2"),
      "two at once": (terminal) => terminal.type("down", "enter"),
      escape: (terminal) => terminal.typeOther(),
    };
    for (const at of [0, 1_000]) {
      for (const [name, press] of Object.entries(presses)) {
        const terminal = new FakeTerminal([[USE]], WINDOW);
        let askedAt = 0;
        const { code } = await visit(terminal, {
          look: (_terminal, elapsedMs) => {
            if (terminal.asked.length === 0) askedAt = elapsedMs;
            if (elapsedMs >= at && elapsedMs <= at + 200) press(terminal);
            if (elapsedMs === at + 600) terminal.interrupt();
          },
        });
        expect({ code, unexpected: terminal.unexpected }, name).toEqual({
          code: 130,
          unexpected: undefined,
        });
        expect(terminal.asked, name).toHaveLength(1);
        expect(terminal.asked[0], name).toContain("› 1. Lease devices to agents");
        expect(terminal.asked[0], name).toMatch(PIXELS);
        expect(askedAt, name).toBeLessThan(at + 500);
      }
    }
  });

  it("leaves no cell of the fleet, raw mode off and the cursor shown after Ctrl-C and after an error, at any moment", async () => {
    for (const at of [0, 600, 2_000]) {
      const stopped = new FakeTerminal([], WINDOW);
      const { code } = await visit(stopped, {
        look: once(
          (_terminal, elapsedMs) => elapsedMs >= at,
          () => stopped.interrupt(),
        ),
      });
      expect(code).toBe(130);
      expect(stopped.screen.trim()).toBe("Stopped. Nothing more was changed.");
      expect(stopped).toMatchObject(givenBack);

      const broken = new FakeTerminal([], WINDOW);
      const { code: failed, stderr } = await visit(broken, {
        look: once(
          (_terminal, elapsedMs) => elapsedMs >= at,
          () => {
            broken.rows = () => {
              throw new Error("the window is gone");
            };
          },
        ),
      });
      expect(failed).toBe(1);
      expect(stderr).toContain("the window is gone");
      expect(broken.screen).not.toMatch(PIXELS);
      expect(broken).toMatchObject(givenBack);
    }
  });

  it("goes over to the plain title, with no stray cells, when the window gets too small for it", async () => {
    for (const [columns, rows] of [
      [60, 24],
      [30, 40],
      [80, 20],
    ] as const) {
      const terminal = new FakeTerminal([[USE, "ctrl-c"]], WINDOW);
      await visit(terminal, {
        look: once(
          (_terminal, elapsedMs) => elapsedMs >= 1_200,
          () => terminal.resize(columns, rows),
        ),
      });
      expect(terminal.asked[0], String(columns)).toMatch(PLAIN);
    }
  });

  it("asks the first question no later on a terminal that takes nothing more, and leaves the frames out", async () => {
    const terminal = new FakeTerminal([[USE, "ctrl-c"]], WINDOW);
    terminal.behind = true;
    const { mac } = await visit(terminal);
    expect(mac.clock.now()).toBeLessThan(2_700);
    expect(terminal.received.split("\u001b[?2026h").length).toBeLessThan(6);
  });

  it("takes its colours from the background and from what the terminal can show", async () => {
    const low = {
      truecolor: { dark: "38;2;84;44;15", light: "38;2;240;178;136" },
      "256": { dark: "38;5;58", light: "38;5;216" },
    } as const;
    for (const colors of ["truecolor", "256"] as const) {
      for (const background of ["dark", "light"] as const) {
        const terminal = new FakeTerminal([[USE, "ctrl-c"]], { ...WINDOW, colors, background });
        await visit(terminal);
        const other = background === "dark" ? "light" : "dark";
        expect(terminal.received).toContain(low[colors][background]);
        expect(terminal.received).not.toContain(low[colors][other]);
        expect(terminal.received.includes("38;2;")).toBe(colors === "truecolor");
      }
    }
  });
});

describe("openSetup", () => {
  it("leaves the opening out when it is told to, and still gives the picture for a join", async () => {
    const terminal = new FakeTerminal([], WINDOW);
    const prompts = new Prompts(terminal, new FakeClock());
    const picture = await openSetup(prompts, terminal, { opening: false });
    expect(terminal.screen).toBe("\nsimlock setup\n\n");
    expect(picture?.crossing(0)).toHaveLength(3);
    prompts.close();
  });

  const nodeTerminal = () => {
    const input = Object.assign(new EventEmitter(), {
      raw: false,
      setRawMode: (raw: boolean) => (input.raw = raw),
      setEncoding: () => undefined,
      resume: () => undefined,
      pause: () => undefined,
      ref: () => undefined,
      unref: () => undefined,
    });
    const screen = {
      columns: 80,
      rows: 24,
      text: "",
      write: (text: string) => (screen.text += text),
    };
    const ends: { raw: boolean; text: string }[] = [];
    const owner = Object.assign(new EventEmitter(), {
      pid: 42,
      kill: () => ends.push({ raw: input.raw, text: screen.text }) > 0,
    });
    const terminal = new NodeTerminal({
      env: { COLORTERM: "truecolor" },
      input: () => input as unknown as TerminalInput,
      output: screen,
      process: owner as never,
    });
    return { ends, input, owner, screen, terminal };
  };

  it("plays to its end when the terminal's answer about its background is split after its first byte", async () => {
    const { input, terminal } = nodeTerminal();
    const clock = new FakeClock();
    const prompts = new Prompts(terminal, clock);
    let ended = false;
    const opening = openSetup(prompts, terminal, { opening: true }).then(() => (ended = true));
    input.emit("data", "\u001b");
    input.emit("data", "]11;rgb:0000/0000/0000\u0007");
    await advanceUntil(clock, () => ended, { withinMs: 5_000, stepMs: 50 });
    await opening;
    expect(clock.now()).toBeGreaterThan(2_300);
    prompts.close();
  });

  it("clears the fleet and gives the terminal back before a signal ends the process", async () => {
    for (const signal of ["SIGTERM", "SIGHUP"]) {
      const { ends, input, owner, screen, terminal } = nodeTerminal();
      const clock = new FakeClock();
      const opening = openSetup(new Prompts(terminal, clock), terminal, { opening: true });
      input.emit("data", "\u001b]11;rgb:0000/0000/0000\u0007");
      await advanceUntil(clock, () => PIXELS.test(screen.text), { withinMs: 1_000, stepMs: 50 });
      owner.emit(signal, signal);
      await expect(opening).rejects.toThrow("Interrupted");
      expect(ends).toHaveLength(1);
      expect(ends[0]?.raw).toBe(false);
      const cleared = "\u001b[?2026h\u001b[22A\r\u001b[J\u001b[?2026l";
      expect(ends[0]?.text.endsWith(`\u001b[?25h${cleared}`)).toBe(true);
    }
  });
});

describe.skipIf(process.platform === "win32")("the picture beside a join", () => {
  const joining = async (gateway: TestGateway, look: Moment = () => undefined) => {
    const terminal = new FakeTerminal([...JOIN, ["When should", "ctrl-c"]], WINDOW);
    const seen: { state: string; screen: string }[] = [];
    let state = "none";
    const started = once(
      () => true,
      () => terminal.type("enter"),
    );
    const end = await visit(terminal, {
      gateway: (token, upMs) => {
        const status = gateway(token, upMs);
        state = status?.state ?? "nothing";
        return status;
      },
      look: (at, elapsedMs) => {
        started(at, elapsedMs);
        look(at, elapsedMs);
        if (at.screen.includes(" Joining the gateway")) seen.push({ state, screen: at.screen });
      },
    });
    return { ...end, seen };
  };

  it("shows pixels crossing between two groups while the gateway has not answered, and the groups closed up only once it is connected", async () => {
    const { seen, terminal, mac } = await joining((_token, upMs) =>
      upMs < 3_000 ? { state: "connecting" } : { state: "connected" },
    );
    const before = seen.filter(({ state }) => state === "connecting");
    expect(before.length).toBeGreaterThan(20);
    for (const { screen } of before) {
      expect(screen).toMatch(APART);
      expect(screen).not.toContain("connected");
    }
    expect(new Set(before.map(({ screen }) => screen)).size).toBeGreaterThan(10);
    const closed = seen.filter(({ screen }) => CLOSED_UP.test(screen));
    expect(closed.length).toBeGreaterThan(0);
    expect(new Set(closed.map(({ state }) => state))).toEqual(new Set(["connected"]));
    expect(terminal.asked.at(-1)).toContain("◇ Joining the gateway  connected\n");
    expect(terminal.asked.at(-1)?.split("Joining the gateway")[1]).not.toMatch(PIXELS);
    expect(mac.gatewayNow()).toBe("connected");
  });

  it("never closes up for a join that is refused, fails or is stopped, prints the reason as before, and Ctrl-C puts the old settings back", async () => {
    const refused = await joining((_token, upMs) =>
      upMs < 1_000 ? { state: "connecting" } : { state: "refused", reason: "not this token" },
    );
    expect(refused.terminal.screen).toContain(" ERR  This worker did not join");
    expect(refused.terminal.screen).toContain("refused: not this token");

    const stopped = await joining(
      () => ({ state: "connecting" }),
      once(
        ({ screen }) => APART.test(screen),
        (terminal) => terminal.interrupt(),
      ),
    );
    expect(stopped.terminal.screen).toContain("Putting the old settings back");
    for (const { code, mac, seen, terminal } of [refused, stopped]) {
      expect(code).toBe(130);
      expect(seen.some(({ screen }) => APART.test(screen))).toBe(true);
      expect(seen.some(({ screen }) => CLOSED_UP.test(screen))).toBe(false);
      expect(terminal.screen.split(" setup\n")[1]).not.toMatch(PIXELS);
      expect(terminal).toMatchObject(givenBack);
      expect(await mac.config()).toEqual({});
    }
  });

  it("keeps the join for Ctrl-C while the groups close up, and a key then ends the picture and answers nothing", async () => {
    const connected = ({ screen }: FakeTerminal): boolean => screen.includes("● Joining");
    const stopped = await joining(
      () => ({ state: "connected" }),
      once(connected, (terminal) => terminal.interrupt()),
    );
    expect(stopped.code).toBe(130);
    expect(stopped.terminal.screen).toContain("◇ Joining the gateway  connected\n");
    expect(stopped.terminal.screen.split(" setup\n")[1]).not.toMatch(PIXELS);
    expect(stopped.terminal).toMatchObject(givenBack);
    expect(stopped.mac.gatewayNow()).toBe("connected");

    let pressedAt = 0;
    const skipped = await joining(
      () => ({ state: "connected" }),
      once(connected, (terminal, elapsedMs) => {
        pressedAt = elapsedMs;
        terminal.type("3", "enter");
      }),
    );
    expect(skipped.mac.clock.now() - pressedAt).toBeLessThan(500);
    expect(skipped.terminal.asked.at(-1)).toContain("› 1. When you log in");
    expect(skipped.mac.gatewayNow()).toBe("connected");
  });

  it("goes on as a spinner, with no stray cells, when the window gets too small for it", async () => {
    const narrow = { columns: 30, rows: 24 };
    const { seen, terminal } = await joining(
      (_token, upMs) => (upMs < 2_000 ? { state: "connecting" } : { state: "connected" }),
      once(
        ({ screen }) => APART.test(screen),
        (at) => at.resize(narrow.columns, narrow.rows),
      ),
    );
    expect(seen.at(-1)?.screen.split("Joining the gateway").at(-1)).not.toMatch(PIXELS);
    expect(terminal.screen.split("Join token")[1]).not.toMatch(PIXELS);
  });

  it("is the same in use 4, where the groups close up only once this machine's gateway lists the worker, and never when it does not", async () => {
    for (const listsAfterMs of [2_000, Infinity]) {
      const joins = listsAfterMs < Infinity;
      const terminal = new FakeTerminal(
        [
          [USE, "4", "enter"],
          ["When should Simlock start?", "enter"],
          ["Will other machines reach this gateway?", "n"],
          ["Make an operator token", "n"],
          ["Make a join token", "n"],
          ["Will agents on this machine lease devices too?", "ctrl-c"],
        ],
        WINDOW,
      );
      const seen: { listed: boolean; screen: string }[] = [];
      let now = 0;
      let firstLook: number | undefined;
      let listed = false;
      const { mac } = await visit(terminal, {
        prepare: (made) => {
          const gateway = new TestOwnGateway(made);
          gateway.lists = () => {
            firstLook ??= now;
            listed = now - firstLook >= listsAfterMs;
            return listed;
          };
        },
        look: (at, elapsedMs) => {
          now = elapsedMs;
          if (elapsedMs === 0) at.type("enter");
          if (at.screen.includes(" Joining the gateway")) seen.push({ listed, screen: at.screen });
        },
      });
      const before = seen.filter((moment) => !moment.listed);
      expect(before.some(({ screen }) => APART.test(screen))).toBe(true);
      expect(before.some(({ screen }) => CLOSED_UP.test(screen))).toBe(false);
      expect(seen.some(({ screen }) => CLOSED_UP.test(screen))).toBe(joins);
      expect(mac.gatewayNow() === "connected").toBe(joins);
      expect(terminal.screen.includes("◇ Joining the gateway  connected\n")).toBe(joins);
      expect(terminal.screen.split(" setup\n")[1]).not.toMatch(PIXELS);
      expect(terminal).toMatchObject(givenBack);
    }
  });
});
