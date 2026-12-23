// why: one place draws a question, a wait and an answer, so every step of `simlock setup` looks and
// behaves the same, and Ctrl-C ends each of them the same way.
import type { Clock } from "../ports/clock/index.js";
import type { Terminal, TerminalColors, TerminalSession } from "../ports/host/index.js";

const SPINNER = ["⠋", "⠙", "⠸", "⠴", "⠦", "⠇"];
const SPINNER_MS = 85;
const MAX_WIDTH = 100;
const RAIL_WIDTH = 2;
const ERR = " ERR ";
// eslint-disable-next-line no-control-regex -- why: these are the colour codes this file writes itself.
const COLOR_CODES = /(\u001b\[[0-9;]*m)/;
const ACCENT: Readonly<Record<Exclude<TerminalColors, "none">, string>> = {
  "256": "38;5;208",
  truecolor: "38;2;255;122;26",
};

/** why: Ctrl-C at a question. Nothing after it runs. */
export class InterruptedError extends Error {
  constructor() {
    super("Interrupted");
    this.name = "InterruptedError";
  }
}

export interface Choice<T> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string | undefined;
  /** why: shown beside the row, which then cannot be picked. */
  readonly refused?: string | undefined;
}

type Paint = (text: string) => string;

function painter(colors: TerminalColors, code: string): Paint {
  return colors === "none" ? (text) => text : (text) => `\u001b[${code}m${text}\u001b[0m`;
}

/** why: a line of a live question must fit, because the next drawing goes up by the lines it wrote. */
function clip(line: string, width: number): string {
  let room = width;
  let clipped = "";
  for (const part of line.split(COLOR_CODES)) {
    if (COLOR_CODES.test(part)) {
      clipped += part;
      continue;
    }
    clipped += part.length > room ? `${part.slice(0, Math.max(0, room - 1))}…` : part;
    room -= part.length;
    if (room < 0) return `${clipped}${line.includes("\u001b") ? "\u001b[0m" : ""}`;
  }
  return clipped;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = /^\s*/.exec(text)?.[0] ?? "";
  const indent = line;
  for (const word of text.trim().split(" ")) {
    const next = line.trim() === "" ? `${indent}${word}` : `${line} ${word}`;
    if (next.length > width && line.trim() !== "") {
      lines.push(line);
      line = `${indent}${word}`;
    } else line = next;
  }
  return [...lines, line];
}

export class Prompts {
  readonly accent: Paint;
  readonly bold: Paint;
  readonly dim: Paint;
  readonly #inverse: Paint;
  readonly #session: TerminalSession;
  #liveRows = 0;
  #interrupted = false;
  #released = false;
  #waiting: { readonly press: (key: string) => void; readonly stop: () => void } | undefined;

  constructor(
    private readonly terminal: Terminal,
    private readonly clock: Clock,
  ) {
    const { colors } = terminal;
    this.accent = painter(colors, colors === "none" ? "" : ACCENT[colors]);
    this.bold = painter(colors, "1");
    this.dim = painter(colors, "2");
    this.#inverse = painter(colors, "7");
    this.#session = terminal.open((key) => this.#press(key));
  }

  #press(key: string): void {
    if (key !== "ctrl-c") {
      // why: a key pressed while nothing is asked would answer a question its writer has not read.
      this.#waiting?.press(key);
      return;
    }
    this.#interrupted = true;
    this.#waiting?.stop();
  }

  #width(): number {
    return Math.min(this.terminal.columns(), MAX_WIDTH);
  }

  #draw(settled: readonly string[], live: readonly string[] = []): void {
    if (this.#released) return;
    const up = this.#liveRows > 0 ? `\u001b[${String(this.#liveRows)}A` : "";
    const rows = [...settled, ...live.map((line) => clip(line, this.#width() - 1))];
    this.#session.write(
      `\u001b[?2026h${up}\r\u001b[J${rows.map((row) => `${row}\n`).join("")}\u001b[?2026l`,
    );
    this.#liveRows = live.length;
  }

  say(...lines: readonly string[]): void {
    this.#draw(lines);
  }

  get #rail(): string {
    return this.dim("│");
  }

  /** why: each line is wrapped before it is coloured, so a long remedy stays beside the rail. */
  info(lines: readonly string[], paint: Paint = (text) => text): void {
    const width = this.#width() - RAIL_WIDTH - 1;
    this.#draw(
      lines.flatMap((line) => wrap(line, width)).map((line) => `${this.#rail} ${paint(line)}`),
    );
  }

  gap(): void {
    this.#draw([this.#rail]);
  }

  /** why: inverse and not red: colour is never the only sign of a failure. */
  failure(title: string, reason: string): void {
    this.#draw([`${this.#inverse(ERR)} ${this.bold(title)}`]);
    this.info([reason]);
  }

  #settle(question: string, answer: string): void {
    this.#draw([`${this.dim("◇")} ${question}`, `${this.#rail} ${this.dim(answer)}`, this.#rail]);
  }

  #ask<T>(paint: () => readonly string[], answerOf: (key: string) => { answer: T } | undefined) {
    this.#stopIfInterrupted();
    return new Promise<T>((resolve, reject) => {
      this.#waiting = {
        press: (key) => {
          const given = answerOf(key);
          if (given === undefined) {
            this.#draw([], paint());
            return;
          }
          this.#waiting = undefined;
          resolve(given.answer);
        },
        stop: () => {
          this.#waiting = undefined;
          reject(new InterruptedError());
        },
      };
      this.#draw([], paint());
    });
  }

  #stopIfInterrupted(): void {
    if (this.#interrupted) throw new InterruptedError();
  }

  async select<T>(question: string, choices: readonly Choice<T>[], present: T): Promise<T> {
    const open = (at: number): boolean => choices[at] !== undefined && !choices[at].refused;
    const chosen = choices.findIndex(({ value }) => value === present);
    let at = open(chosen) ? chosen : choices.findIndex((_choice, index) => open(index));
    const move = (by: number): void => {
      do at = (at + by + choices.length) % choices.length;
      while (!open(at));
    };
    const row = ({ hint, label, refused }: Choice<T>, index: number): string => {
      const text = `${String(index + 1)}. ${label}`;
      const rail = this.accent("│");
      if (refused) return `${rail}   ${this.dim(`${text}  ${refused}`)}`;
      const after = hint === undefined ? "" : this.dim(`  ${hint}`);
      return index === at
        ? `${rail} ${this.accent("›")} ${this.bold(text)}${after}`
        : `${rail}   ${text}${after}`;
    };
    const picked = await this.#ask(
      () => [
        `${this.accent("◆")} ${this.bold(question)}`,
        ...choices.map(row),
        `${this.accent("└")} ${this.dim("up/down or a number, then Enter")}`,
      ],
      (key) => {
        if (key === "enter") return { answer: choices[at] as Choice<T> };
        if (key === "up") move(-1);
        else if (key === "down") move(1);
        else if (/^[1-9]$/.test(key) && open(Number(key) - 1)) at = Number(key) - 1;
        return undefined;
      },
    );
    this.#settle(question, picked.label);
    return picked.value;
  }

  async confirm(question: string, present: boolean, hint?: string): Promise<boolean> {
    const yes = await this.#ask(
      () => [
        `${this.accent("◆")} ${this.bold(question)} ${this.dim(present ? "[Y/n]" : "[y/N]")}`,
        ...(hint === undefined
          ? []
          : wrap(hint, this.#width() - RAIL_WIDTH - 1).map(
              (line) => `${this.accent("│")} ${this.dim(line)}`,
            )),
        this.accent("└"),
      ],
      (key) => {
        const letter = key.toLowerCase();
        if (key === "enter") return { answer: present };
        return letter === "y" || letter === "n" ? { answer: letter === "y" } : undefined;
      },
    );
    this.#settle(question, yes ? "Yes" : "No");
    return yes;
  }

  /**
   * why: `stoppable` is for work that only looks: Ctrl-C then ends the wait at once. Work that
   * changes something is let finish, because half a change is worse than a late stop.
   */
  async work<T>(
    label: string,
    task: () => Promise<T>,
    options: { readonly stoppable?: true; readonly result?: (value: T) => string } = {},
  ): Promise<T> {
    this.#stopIfInterrupted();
    let frame = 0;
    let timer: ReturnType<Clock["setTimer"]> | undefined;
    const spin = (): void => {
      const stopping = this.#interrupted ? this.dim("  stopping when this is done") : "";
      this.#draw([], [`${this.accent(SPINNER[frame % SPINNER.length] ?? "")} ${label}${stopping}`]);
      frame += 1;
      timer = this.clock.setTimer(SPINNER_MS, spin);
    };
    spin();
    try {
      const value = await (options.stoppable === true ? this.#untilStopped(task()) : task());
      const result = options.result?.(value) ?? "";
      this.#draw([`${this.dim("◇")} ${label}${result === "" ? "" : this.dim(`  ${result}`)}`]);
      return value;
    } finally {
      if (timer !== undefined) this.clock.cancel(timer);
      this.#draw([]);
    }
  }

  #untilStopped<T>(task: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#waiting = { press: () => undefined, stop: () => reject(new InterruptedError()) };
      void task.then(resolve, reject).finally(() => {
        this.#waiting = undefined;
      });
    });
  }

  /** why: another program asks here, so nothing is drawn over it and none of its keys are read. */
  async release(ask: () => Promise<void>): Promise<void> {
    this.#draw([]);
    this.#released = true;
    try {
      await this.#session.suspend(ask);
    } finally {
      this.#released = false;
    }
    this.#stopIfInterrupted();
  }

  close(): void {
    this.#session.close();
  }
}
