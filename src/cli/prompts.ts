// why: one place draws a question, a wait and an answer, so every step of `simlock setup` looks and
// behaves the same, and Ctrl-C ends each of them the same way.
import type { Clock } from "../ports/clock/index.js";
import type {
  Terminal,
  TerminalBackground,
  TerminalColors,
  TerminalSession,
} from "../ports/host/index.js";
import { InterruptedError } from "./interrupted.js";

const SPINNER = ["⠋", "⠙", "⠸", "⠴", "⠦", "⠇"];
const SPINNER_MS = 85;
/** why: the pixels of the brand change in steps, 12 a second. */
const FRAME_MS = 1000 / 12;
/** why: a key that skipped a picture may still be held down, or have been pressed twice. */
const QUIET_MS = 150;
const MAX_WIDTH = 100;
/** why: a terminal that does not say its height is taken for the usual one. */
const USUAL_ROWS = 24;
const MAX_OPTIONS = 8;
const RAIL_WIDTH = 2;
const CLEAR_ROW = "\u001b[2K";
const CLEAR_BELOW = "\u001b[J";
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

/** why: one row of a question with any number of answers. */
export interface Option<T> {
  readonly value: T;
  readonly label: string;
  readonly hint: string;
  readonly ticked?: boolean;
  /** why: it is there already, so it is shown and cannot be changed. */
  readonly fixed?: boolean;
}

/** why: what the rows that are ticked add up to. With a `problem` they cannot be the answer. */
export interface Tally {
  readonly text: string;
  readonly problem?: boolean;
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

/** why: the rows of a picture so many ms after it began, or `undefined` when it has none to show, any more or in a window of this size. */
export type Picture = (elapsedMs: number) => readonly string[] | undefined;

/** why: what is drawn beside a wait: while it goes on, and once it has a result, which it neither holds nor changes. */
export interface WaitPicture<T> {
  readonly during: Picture;
  readonly after: (value: T) => Picture | undefined;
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

function lengthOf(line: string): number {
  return line
    .split(COLOR_CODES)
    .reduce((sum, part) => sum + (COLOR_CODES.test(part) ? 0 : part.length), 0);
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
  #live: readonly string[] = [];
  #interrupted = false;
  #released = false;
  /** why: whether a key came that no question took. */
  #pressed = false;
  #waiting:
    | {
        readonly press: (key: string) => void;
        readonly other?: () => void;
        readonly stop: () => void;
      }
    | undefined;

  constructor(
    private readonly terminal: Terminal,
    private readonly clock: Clock,
  ) {
    const { colors } = terminal;
    this.accent = painter(colors, colors === "none" ? "" : ACCENT[colors]);
    this.bold = painter(colors, "1");
    this.dim = painter(colors, "2");
    this.#inverse = painter(colors, "7");
    this.#session = terminal.open(
      (key) => this.#press(key),
      () => {
        this.#pressed = true;
        this.#waiting?.other?.();
      },
    );
  }

  background(): Promise<TerminalBackground> {
    return this.#session.background();
  }

  #press(key: string): void {
    if (key !== "ctrl-c") {
      this.#pressed = true;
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

  /** why: a line the window has become too narrow for takes more rows than it was written in. */
  #height(rows: readonly string[]): number {
    const columns = this.terminal.columns();
    return rows.reduce((sum, row) => sum + Math.max(1, Math.ceil(lengthOf(row) / columns)), 0);
  }

  #draw(settled: readonly string[], live: readonly string[] = [], whole = false): void {
    if (this.#released) return;
    const before = this.#live;
    const height = this.#height(before);
    const shown = whole ? live : live.map((line) => clip(line, this.#width() - 1));
    const rows = [...settled, ...shown];
    // why: rows are written over the old ones where each has its own, since a screen that is cleared first flickers.
    const inPlace = height === before.length && this.#height(rows) === rows.length;
    const text = rows
      .map((row, at) =>
        inPlace && row === before[at] ? "\n" : `${inPlace ? CLEAR_ROW : ""}${row}\n`,
      )
      .join("");
    const up = height > 0 ? `\u001b[${String(height)}A` : "";
    this.#session.write(
      `\u001b[?2026h${up}\r${inPlace ? `${text}${CLEAR_BELOW}` : `${CLEAR_BELOW}${text}`}\u001b[?2026l`,
    );
    this.#live = shown;
  }

  /** why: Ctrl-C clears what is drawn before anything else runs, since a signal that ends the process leaves no time for more. */
  #pause(delayMs: number): Promise<void> {
    this.stopIfInterrupted();
    return new Promise((resolve, reject) => {
      const end = (settle: () => void): void => {
        this.clock.cancel(timer);
        this.#waiting = undefined;
        settle();
      };
      const go = (): void => end(resolve);
      const timer = this.clock.setTimer(delayMs, go);
      this.#waiting = {
        press: go,
        other: go,
        stop: () =>
          end(() => {
            this.#draw([]);
            reject(new InterruptedError());
          }),
      };
    });
  }

  async #frames(picture: Picture): Promise<void> {
    const start = this.clock.now();
    try {
      while (!this.#pressed) {
        const rows = picture(this.clock.now() - start);
        if (rows === undefined) return;
        if (!this.#session.isBehind()) this.#draw([], rows, true);
        await this.#pause(FRAME_MS);
      }
    } catch (error: unknown) {
      this.#draw([]);
      throw error;
    }
  }

  async #untilQuiet(): Promise<void> {
    while (this.#pressed) {
      this.#pressed = false;
      await this.#pause(QUIET_MS);
    }
  }

  /** why: any key ends the picture, also one typed before it began, and answers nothing after it. `rest` is what stays. */
  async play(picture: Picture, rest: () => readonly string[]): Promise<void> {
    await this.#frames(picture);
    this.#draw(rest());
    await this.#untilQuiet();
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
    this.#draw([
      `${this.dim("◇")} ${question}`,
      ...wrap(answer, this.#width() - RAIL_WIDTH - 1).map(
        (line) => `${this.#rail} ${this.dim(line)}`,
      ),
      this.#rail,
    ]);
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

  #keys(text: string): string[] {
    return fold(text, this.#width() - RAIL_WIDTH - 1).map(
      (line, index) => `${index === 0 ? this.accent("└") : " "} ${this.dim(line)}`,
    );
  }

  /** why: the rows a person cannot see. The line is there also when it is empty, so the question keeps its height. */
  #beyond(above: number, below: number): string {
    const parts = [
      ...(above > 0 ? [`${String(above)} more above`] : []),
      ...(below > 0 ? [`${String(below)} more below`] : []),
    ];
    return `${this.accent("│")}       ${this.dim(parts.join(", "))}`.trimEnd();
  }

  #tally({ problem, text }: Tally): string[] {
    const mark = problem === true ? `${this.#inverse(ERR)} ` : "";
    const width = this.#width() - RAIL_WIDTH - 1 - (mark === "" ? 0 : ERR.length + 1);
    return fold(text, width).map(
      (line, index) => `${this.accent("│")} ${index === 0 ? mark : ""}${line}`,
    );
  }

  /** why: the rows left for a list beside `taken` others, since what is drawn live and is taller than the window cannot be drawn over. */
  room(taken: number): number {
    const rows = this.terminal.rows();
    return Math.max(1, (rows === 0 ? USUAL_ROWS : rows) - taken - 1);
  }

  async selectMany<T>(
    question: string,
    options: readonly Option<T>[],
    tally: (chosen: readonly T[]) => Tally,
  ): Promise<readonly T[]> {
    const ticked = new Set(
      options.filter(({ fixed, ticked: on }) => on === true && fixed !== true),
    );
    const chosen = (): Option<T>[] => options.filter((option) => ticked.has(option));
    const sum = (): Tally => tally(chosen().map(({ value }) => value));
    const wide = Math.max(...options.map(({ label }) => label.length));
    let at = Math.max(
      0,
      options.findIndex(({ fixed }) => fixed !== true),
    );
    let top = 0;
    const row = (option: Option<T>, index: number): string => {
      const here = index === at;
      const box = option.fixed ? this.dim("[•]") : ticked.has(option) ? this.accent("[x]") : "[ ]";
      const label = option.label.padEnd(wide);
      return `${this.accent("│")} ${here ? this.accent("›") : " "} ${box} ${here ? this.bold(label) : label}  ${this.dim(option.hint)}`;
    };
    const paint = (): string[] => {
      const head = this.#question(question);
      const foot = [
        ...this.#tally(sum()),
        ...this.#keys("up/down to move, Space to choose, Enter to go on"),
      ];
      const most = Math.min(MAX_OPTIONS, options.length);
      const fits = this.room(head.length + foot.length);
      const size = fits >= options.length ? most : Math.min(most, Math.max(1, fits - 1));
      top = Math.min(Math.max(top, at - size + 1), at, options.length - size);
      const below = options.length - top - size;
      return [
        ...head,
        ...options.slice(top, top + size).map((option, index) => row(option, top + index)),
        ...(size < options.length ? [this.#beyond(top, below)] : []),
        ...foot,
      ];
    };
    const picked = await this.#ask(paint, (key) => {
      if (key === "enter") return sum().problem === true ? undefined : { answer: chosen() };
      const option = options[at];
      if (key === "up") at = Math.max(0, at - 1);
      else if (key === "down") at = Math.min(options.length - 1, at + 1);
      else if (key === " " && option !== undefined && option.fixed !== true) {
        if (!ticked.delete(option)) ticked.add(option);
      }
      return undefined;
    });
    this.#settle(
      question,
      picked.length === 0 ? "None" : picked.map(({ label }) => label).join(", "),
    );
    return picked.map(({ value }) => value);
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
        ...this.#keys("up/down or a number, then Enter"),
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
      readonly picture?: WaitPicture<T> | undefined;
    } = {},
  ): Promise<T> {
    if (options.undoes !== true) this.stopIfInterrupted();
    const stop = new AbortController();
    const began = this.clock.now();
    let frame = 0;
    const spin = (): ReturnType<Clock["setTimer"]> => {
      const stopping = this.#interrupted ? this.dim("  stopping when this is done") : "";
      const head = `${this.accent(SPINNER[frame % SPINNER.length] ?? "")} ${label}${stopping}`;
      const rows = this.#interrupted
        ? undefined
        : options.picture?.during(this.clock.now() - began);
      if (!this.#session.isBehind()) this.#draw([], this.#pictured(head, rows));
      frame += 1;
      return this.clock.setTimer(SPINNER_MS, () => (timer = spin()));
    };
    let timer = spin();
    if (options.yields === true) {
      this.#waiting = { press: () => undefined, stop: () => stop.abort() };
    }
    try {
      const value = await (options.stoppable === true
        ? this.#untilStopped(task(stop.signal), stop)
        : task(stop.signal));
      this.clock.cancel(timer);
      await this.#finish(label, options.result?.(value) ?? "", options.picture?.after(value));
      return value;
    } finally {
      this.clock.cancel(timer);
      if (options.yields === true) this.#waiting = undefined;
      this.#draw([]);
    }
  }

  /** why: a look between two steps, which draws nothing. It changes nothing either, so Ctrl-C ends it as it ends `stoppable` work. */
  async look<T>(task: (stopped: AbortSignal) => Promise<T>): Promise<T> {
    this.stopIfInterrupted();
    const stop = new AbortController();
    return this.#untilStopped(task(stop.signal), stop);
  }

  #pictured(head: string, rows: readonly string[] | undefined): readonly string[] {
    if (rows === undefined) return [head];
    return [head, this.#rail, ...rows.map((row) => `${this.#rail} ${row}`)];
  }

  /** why: the work has its result, so whatever ends the picture, the line that says so stays. */
  async #finish(label: string, result: string, after: Picture | undefined): Promise<void> {
    const settled = `${this.dim("◇")} ${label}${result === "" ? "" : this.dim(`  ${result}`)}`;
    if (after === undefined || this.#interrupted) {
      this.#draw([settled]);
      return;
    }
    const head = `${this.accent("●")} ${label}  ${this.bold(result)}`;
    this.#pressed = false;
    try {
      await this.#frames((elapsed) => {
        const rows = after(elapsed);
        return rows && this.#pictured(head, rows);
      });
    } finally {
      this.#draw([settled]);
    }
    await this.#untilQuiet();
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
