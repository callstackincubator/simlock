// why: one place draws a question, a wait and an answer, so every step of `simlock setup` looks and
// behaves the same, and Ctrl-C ends each of them the same way.
import type { Clock } from "../ports/clock/index.js";
import type { Terminal, TerminalColors, TerminalSession } from "../ports/host/index.js";
import { InterruptedError } from "./interrupted.js";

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

export interface Choice<T> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string | undefined;
  /** why: shown beside the row, which then cannot be picked. */
  readonly refused?: string | undefined;
}

export interface TextQuestion {
  readonly hint?: string;
  /** why: what Enter alone answers, shown unless the text is a secret. */
  readonly present?: string | undefined;
  /** why: what is typed is never drawn, only how much of it there is. */
  readonly secret?: true;
  /** why: what is wrong with an answer, which keeps the question open. */
  readonly problem?: (text: string) => string | undefined;
}

/** why: keys that type nothing. */
const MOVES: ReadonlySet<string> = new Set(["up", "down"]);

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

/** why: a live line is never cut by the terminal itself, so a word that is wider than the line, such as a path, goes on in the next. */
function fold(text: string, room: number): string[] {
  // why: a terminal of a few columns leaves no room beside the rail, and a row must still move on.
  const width = Math.max(1, room);
  return wrap(text, width).flatMap((line) => {
    const rows = [line.slice(0, width)];
    for (let at = width; at < line.length; at += width) rows.push(line.slice(at, at + width));
    return rows;
  });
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

  /** why: beside the closing command, which has no rail. */
  note(line: string): void {
    this.#draw(wrap(`    ${line}`, this.#width() - 1).map((row) => this.dim(row)));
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
    this.stopIfInterrupted();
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

  /** why: also for the caller whose last work was let finish, which nothing after it would notice. */
  stopIfInterrupted(): void {
    if (this.#interrupted) throw new InterruptedError();
  }

  /** why: a reason is all a person has to go by, so on a narrow terminal it goes on below its choice and is never cut. */
  #choice(mark: string, text: string, paint: Paint, note = ""): string[] {
    const width = this.#width() - RAIL_WIDTH - 3;
    const rows =
      `${text}  ${note}`.trimEnd().length <= width
        ? [`${paint(text)}${note === "" ? "" : this.dim(`  ${note}`)}`]
        : [
            ...fold(text, width - 3).map(
              (line, index) => `${index === 0 ? "" : "   "}${paint(line)}`,
            ),
            ...(note === "" ? [] : fold(`   ${note}`, width).map(this.dim)),
          ];
    return rows.map((line, index) => `${this.accent("│")} ${index === 0 ? mark : " "} ${line}`);
  }

  #question(text: string, answers = ""): string[] {
    return fold(`${text} ${answers}`.trimEnd(), this.#width() - RAIL_WIDTH - 1).map(
      (line, index) => {
        const words = line.slice(0, line.length - (line.endsWith(answers) ? answers.length : 0));
        const rest = this.dim(line.slice(words.length));
        return `${this.accent(index === 0 ? "◆" : "│")} ${this.bold(words)}${rest}`;
      },
    );
  }

  async select<T>(question: string, choices: readonly Choice<T>[], present: T): Promise<T> {
    const open = (at: number): boolean => choices[at] !== undefined && !choices[at].refused;
    const chosen = choices.findIndex(({ value }) => value === present);
    let at = open(chosen) ? chosen : choices.findIndex((_choice, index) => open(index));
    const move = (by: number): void => {
      do at = (at + by + choices.length) % choices.length;
      while (!open(at));
    };
    const row = ({ hint, label, refused }: Choice<T>, index: number): string[] => {
      const text = `${String(index + 1)}. ${label}`;
      if (refused) return this.#choice(" ", text, this.dim, refused);
      return index === at
        ? this.#choice(this.accent("›"), text, this.bold, hint)
        : this.#choice(" ", text, (words) => words, hint);
    };
    const picked = await this.#ask(
      () => [
        ...this.#question(question),
        ...choices.flatMap(row),
        ...fold("up/down or a number, then Enter", this.#width() - RAIL_WIDTH - 1).map(
          (line, index) => `${index === 0 ? this.accent("└") : " "} ${this.dim(line)}`,
        ),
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
        ...this.#question(question, present ? "[Y/n]" : "[y/N]"),
        ...(hint === undefined
          ? []
          : fold(hint, this.#width() - RAIL_WIDTH - 1).map(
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

  async text(question: string, options: TextQuestion = {}): Promise<string> {
    const { hint, present, problem, secret } = options;
    const width = (): number => this.#width() - RAIL_WIDTH - 1;
    let typed = "";
    let wrong: string | undefined;
    const shown = (): string => {
      if (typed !== "") return secret ? `(${String(typed.length)} characters, not shown)` : typed;
      if (present === undefined) return "";
      return this.dim(
        secret ? "Enter keeps the one that is there" : `${present}  (Enter keeps it)`,
      );
    };
    const answer = await this.#ask(
      () => [
        ...this.#question(question),
        ...(hint === undefined ? [] : fold(hint, width())).map(
          (line) => `${this.accent("│")} ${this.dim(line)}`,
        ),
        ...(wrong === undefined ? [] : fold(wrong, width())).map(
          (line) => `${this.accent("│")} ${line}`,
        ),
        // why: a live row is cut at its end, and what a person types now is there.
        `${this.accent("└")} ${typed === "" || secret ? shown() : typed.slice(-Math.max(1, width() - 1))}`,
      ],
      (key) => {
        if (key === "enter") {
          // why: a paste brings the spaces around it.
          const text = typed.trim();
          const given = text === "" ? present : text;
          wrong = given === undefined ? "This needs an answer." : problem?.(given);
          return given === undefined || wrong !== undefined ? undefined : { answer: given };
        }
        if (key === "backspace") typed = [...typed].slice(0, -1).join("");
        else if (!MOVES.has(key)) typed += key;
        return undefined;
      },
    );
    this.#settle(question, secret ? "given, not shown" : answer);
    return answer;
  }

  /**
   * why: `stoppable` is for work that only looks: Ctrl-C then ends the wait at once, and `stopped`
   * tells the task to let go of what would keep the process alive. Work that
   * changes something is let finish, because half a change is worse than a late stop. `yields` is
   * for work that changes something and waits: `stopped` tells it to end the wait, and it is let
   * finish. `undoes` is for what must also run after a Ctrl-C.
   */
  async work<T>(
    label: string,
    task: (stopped: AbortSignal) => Promise<T>,
    options: {
      readonly stoppable?: true;
      readonly yields?: true;
      readonly undoes?: true;
      readonly result?: (value: T) => string;
    } = {},
  ): Promise<T> {
    if (options.undoes !== true) this.stopIfInterrupted();
    const stop = new AbortController();
    let frame = 0;
    let timer: ReturnType<Clock["setTimer"]> | undefined;
    const spin = (): void => {
      const stopping = this.#interrupted ? this.dim("  stopping when this is done") : "";
      this.#draw([], [`${this.accent(SPINNER[frame % SPINNER.length] ?? "")} ${label}${stopping}`]);
      frame += 1;
      timer = this.clock.setTimer(SPINNER_MS, spin);
    };
    spin();
    if (options.yields === true) {
      this.#waiting = { press: () => undefined, stop: () => stop.abort() };
    }
    try {
      const value = await (options.stoppable === true
        ? this.#untilStopped(task(stop.signal), stop)
        : task(stop.signal));
      const result = options.result?.(value) ?? "";
      this.#draw([`${this.dim("◇")} ${label}${result === "" ? "" : this.dim(`  ${result}`)}`]);
      return value;
    } finally {
      if (timer !== undefined) this.clock.cancel(timer);
      if (options.yields === true) this.#waiting = undefined;
      this.#draw([]);
    }
  }

  #untilStopped<T>(task: Promise<T>, stop: AbortController): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#waiting = {
        press: () => undefined,
        stop: () => {
          reject(new InterruptedError());
          stop.abort();
        },
      };
      void task.then(resolve, reject).finally(() => {
        this.#waiting = undefined;
      });
    });
  }

  /** why: another program asks here, so nothing is drawn over it and none of its keys are read. */
  async release(ask: () => Promise<void>): Promise<void> {
    const before = this.#interrupted;
    this.#draw([]);
    this.#released = true;
    try {
      await this.#session.suspend(ask);
    } finally {
      this.#released = false;
    }
    // why: a Ctrl-C from before the question already waits for the work under way, which this password may be there to undo.
    if (!before) this.stopIfInterrupted();
  }

  close(): void {
    this.#session.close();
  }
}
