import { isatty } from "node:tty";

const STDIN = 0;
const STDOUT = 1;
const DEFAULT_COLUMNS = 80;
const QUIET_MS = 300;
const DISCARD_LIMIT_MS = 5_000;
const BACKGROUND_MS = 120;
/** why: the pieces of one sequence follow each other closely, and a person who pressed Escape sees no delay. */
const ESCAPE_MS = 100;
const ASK_BACKGROUND = "\u001b]11;?\u001b\\";
const ESCAPE = "\u001b";
const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";
const ENDING_SIGNALS = ["SIGTERM", "SIGHUP"] as const;

export type TerminalBackground = "dark" | "light";
export type TerminalColors = "none" | "256" | "truecolor";

/** why: a key is the character it types, or one of these names. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  "\r": "enter",
  "\n": "enter",
  "\u0003": "ctrl-c",
  "\b": "backspace",
  "\u007f": "backspace",
  "\u001b[A": "up",
  "\u001b[B": "down",
  "\u001bOA": "up",
  "\u001bOB": "down",
};
// eslint-disable-next-line no-control-regex -- why: a terminal answers a question about its colours with control characters.
const BACKGROUND = /\u001b\]11;rgba?:([\da-f]+)\/([\da-f]+)\/([\da-f]+)/iu;
const KEYS =
  // eslint-disable-next-line no-control-regex -- why: a terminal sends its keys as control characters.
  /\u001b\]11;[\w:/]*(?:\u0007|\u001b\\)?|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001bO[ -~]|[\s\S]/gu;
// eslint-disable-next-line no-control-regex -- why: a terminal sends its keys as control characters.
const UNFINISHED_KEY = /\u001b(?:\[[0-9;?]*[ -/]*|O|\](?:1(?:1(?:;[\w:/]*\u001b?)?)?)?)?$/u;

/** why: a terminal a person answers at: keys arrive one by one and nothing typed is echoed, until `close`. */
export interface TerminalSession {
  write(text: string): void;
  /** why: true while too much of what was written waits, so a picture that moves can leave frames out. Where Node writes to a terminal at once, as on macOS and Linux, a slow one holds up the write itself and this stays false. */
  isBehind(): boolean;
  /** why: asks the terminal, which may not answer: then a hint of the environment decides, else dark. An answer that comes later, whole or in pieces, is not handed on as keys while the session has the terminal. */
  background(): Promise<TerminalBackground>;
  /**
   * why: gives the terminal to another program, such as `sudo`: nothing is read while `work` runs,
   * and what was typed meanwhile and that program left unread is dropped, never handed on as keys.
   */
  suspend<T>(work: () => Promise<T>): Promise<T>;
  /** why: leaves the terminal as it was found: echo on, cursor shown. A second call does nothing. */
  close(): void;
}

export interface Terminal {
  /** why: true only when a person can both see and answer a question. */
  isInteractive(): boolean;
  readonly colors: TerminalColors;
  columns(): number;
  /** why: 0 when the terminal does not say, which is too few for any picture. */
  rows(): number;
  /** why: `onOther` hears of what is no key of a menu, such as Escape or F5. */
  open(onKey: (key: string) => void, onOther?: () => void): TerminalSession;
}

/** why: stands for each key a menu has no use for; no key is typed as an empty text. */
const OTHER = "";

function keysOf(chunk: string): string[] {
  return (chunk.match(KEYS) ?? []).flatMap((key) => {
    const name = KEY_NAMES[key];
    if (name !== undefined) return [name];
    if (key.startsWith("\u001b]")) return [];
    return key >= " " && !key.startsWith("\u001b") ? [key] : [OTHER];
  });
}

/** why: each part has as many digits as the terminal likes, and all of them set is full light. */
function backgroundOf(parts: readonly string[]): TerminalBackground {
  const [red = 0, green = 0, blue = 0] = parts.map(
    (part) => Number.parseInt(part, 16) / (16 ** part.length - 1),
  );
  return 0.299 * red + 0.587 * green + 0.114 * blue > 0.5 ? "light" : "dark";
}

/** why: some terminals name the colours of the text and the background here, where 7 and 15 are the light ones. */
function hintedBackground({ COLORFGBG = "" }: NodeJS.ProcessEnv): TerminalBackground {
  return /;(?:7|15)$/.test(COLORFGBG) ? "light" : "dark";
}

export type TerminalInput = Pick<
  NodeJS.ReadStream,
  "off" | "on" | "pause" | "resume" | "setEncoding" | "setRawMode" | "unref" | "ref"
>;

interface TerminalOutput {
  readonly writableNeedDrain?: boolean;
  write(text: string): unknown;
}

export interface NodeTerminalOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** why: a function, because reading `process.stdin` opens the stream, which only a command that asks may do. */
  readonly input?: () => TerminalInput;
  readonly output?: TerminalOutput & { readonly columns?: number; readonly rows?: number };
  readonly isTty?: () => boolean;
  readonly process?: Pick<NodeJS.Process, "kill" | "off" | "on" | "pid">;
  readonly quietMs?: number;
  readonly backgroundMs?: number;
  readonly escapeMs?: number;
}

export class NodeTerminal implements Terminal {
  readonly colors: TerminalColors;

  constructor(private readonly options: NodeTerminalOptions = {}) {
    const { COLORTERM = "", NO_COLOR = "", TERM } = options.env ?? process.env;
    const plain = NO_COLOR !== "" || TERM === "dumb";
    this.colors = plain ? "none" : /truecolor|24bit/i.test(COLORTERM) ? "truecolor" : "256";
  }

  isInteractive(): boolean {
    // why: a dumb terminal shows the codes that move the cursor as text, so nothing can be redrawn there.
    const { TERM } = this.options.env ?? process.env;
    const isTty = this.options.isTty ?? (() => isatty(STDIN) && isatty(STDOUT));
    return TERM !== "dumb" && isTty();
  }

  columns(): number {
    const { columns } = this.options.output ?? process.stdout;
    return columns === undefined || columns === 0 ? DEFAULT_COLUMNS : columns;
  }

  rows(): number {
    return (this.options.output ?? process.stdout).rows ?? 0;
  }

  open(onKey: (key: string) => void, onOther: () => void = () => undefined): TerminalSession {
    const listener = (key: string): void => (key === OTHER ? onOther() : onKey(key));
    return new NodeTerminalSession(listener, {
      input: this.options.input?.() ?? process.stdin,
      output: this.options.output ?? process.stdout,
      process: this.options.process ?? process,
      quietMs: this.options.quietMs ?? QUIET_MS,
      backgroundMs: this.options.backgroundMs ?? BACKGROUND_MS,
      escapeMs: this.options.escapeMs ?? ESCAPE_MS,
      hint: hintedBackground(this.options.env ?? process.env),
    });
  }
}

class NodeTerminalSession implements TerminalSession {
  /** why: a slow connection splits the sequence of one key. An Escape by itself waits here too, and is dropped before the key that comes next. */
  #unfinished = "";
  #receive: ((chunk: string) => void) | undefined;
  #closed = false;
  #suspended = false;
  #interrupted = false;
  #escape: NodeJS.Timeout | undefined;
  #answered: ((background: TerminalBackground) => void) | undefined;

  constructor(
    private readonly onKey: (key: string) => void,
    private readonly host: {
      readonly input: TerminalInput;
      readonly output: TerminalOutput;
      readonly process: Pick<NodeJS.Process, "kill" | "off" | "on" | "pid">;
      readonly quietMs: number;
      readonly backgroundMs: number;
      readonly escapeMs: number;
      readonly hint: TerminalBackground;
    },
  ) {
    const { input, process: owner } = host;
    input.setEncoding("utf8");
    input.on("data", this.#onData);
    input.on("end", this.#onEnd);
    owner.on("exit", this.#onExit);
    // why: a signal that ends the process runs no `finally`, and would leave the cursor hidden.
    for (const signal of ENDING_SIGNALS) owner.on(signal, this.#onSignal);
    owner.on("SIGINT", this.#onInterrupt);
    this.#listen();
  }

  readonly #onData = (chunk: string): void => this.#receive?.(chunk);
  readonly #deliver = (chunk: string): void => {
    const text = `${this.#unfinished}${chunk}`;
    this.#unfinished = UNFINISHED_KEY.exec(text)?.[0] ?? "";
    const whole = text.slice(0, text.length - this.#unfinished.length);
    const answer = BACKGROUND.exec(whole);
    if (answer !== null) this.#answered?.(backgroundOf(answer.slice(1)));
    for (const key of keysOf(whole)) this.onKey(key);
    // why: it may be the first byte of the terminal's answer or of another key, so it counts as pressed only when nothing follows.
    clearTimeout(this.#escape);
    if (this.#unfinished === ESCAPE) {
      this.#escape = setTimeout(() => this.onKey(OTHER), this.host.escapeMs);
    }
  };
  /** why: a terminal that went away answers nothing more, which is a person who left. */
  readonly #onEnd = (): void => this.onKey("ctrl-c");
  /** why: in raw mode Ctrl-C is a key, so a SIGINT then comes from another program and means the same. While the terminal is given away it waits, so the caller can still say what changed. */
  readonly #onInterrupt = (): void => {
    if (this.#suspended) this.#interrupted = true;
    else this.onKey("ctrl-c");
  };
  readonly #onExit = (): void => this.close();
  readonly #onSignal = (signal: NodeJS.Signals): void => {
    this.close();
    // why: a caller that holds the signal until its change has ended must ask nothing more here.
    this.#onInterrupt();
    this.host.process.kill(this.host.process.pid, signal);
  };

  write(text: string): void {
    this.host.output.write(text);
  }

  isBehind(): boolean {
    return this.host.output.writableNeedDrain === true;
  }

  background(): Promise<TerminalBackground> {
    return new Promise((resolve) => {
      const done = (background: TerminalBackground): void => {
        clearTimeout(limit);
        this.#answered = undefined;
        resolve(background);
      };
      const limit = setTimeout(() => done(this.host.hint), this.host.backgroundMs);
      this.#answered = done;
      this.write(ASK_BACKGROUND);
    });
  }

  #listen(): void {
    const { input } = this.host;
    this.#receive = this.#deliver;
    input.setRawMode(true);
    input.ref();
    input.resume();
    this.write(HIDE_CURSOR);
  }

  #letGo(): void {
    const { input } = this.host;
    this.#receive = undefined;
    this.#unfinished = "";
    clearTimeout(this.#escape);
    input.pause();
    input.setRawMode(false);
    this.write(SHOW_CURSOR);
  }

  async suspend<T>(work: () => Promise<T>): Promise<T> {
    this.#suspended = true;
    this.#interrupted = false;
    this.#letGo();
    // why: Node stops reading a terminal one turn after `pause`, and a read under way would take the first keys.
    await new Promise((resolve) => setImmediate(resolve));
    try {
      return await work();
    } finally {
      if (!this.#closed) {
        this.#listen();
        this.#interrupted = (await this.#discard()) || this.#interrupted;
      }
      this.#suspended = false;
      if (this.#interrupted) this.onKey("ctrl-c");
    }
  }

  /** why: a prompt that timed out leaves half a password unread, and the person may still be typing the rest. */
  #discard(): Promise<boolean> {
    return new Promise((resolve) => {
      let interrupted = false;
      const done = (): void => {
        clearTimeout(quiet);
        clearTimeout(limit);
        this.#receive = this.#deliver;
        resolve(interrupted);
      };
      let quiet = setTimeout(done, this.host.quietMs);
      const limit = setTimeout(done, DISCARD_LIMIT_MS);
      this.#receive = (chunk) => {
        interrupted ||= keysOf(chunk).includes("ctrl-c");
        clearTimeout(quiet);
        quiet = setTimeout(done, this.host.quietMs);
      };
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const { input, process: owner } = this.host;
    this.#letGo();
    input.off("data", this.#onData);
    input.off("end", this.#onEnd);
    // why: a paused terminal still counts as open work and would keep the command from ending.
    input.unref();
    owner.off("exit", this.#onExit);
    owner.off("SIGINT", this.#onInterrupt);
    for (const signal of ENDING_SIGNALS) owner.off(signal, this.#onSignal);
  }
}

/** why: the question a person answers, and the keys they press for it. */
export type ScriptedAnswer = readonly [question: string, ...keys: string[]];

const ACTIVE_QUESTION = /^◆ (.*)$/m;
// eslint-disable-next-line no-control-regex -- why: these are the sequences a drawn screen holds.
const SCREEN_PARTS = /\u001b\[(\??[0-9;]*)([A-Za-z])|(\r|\n)|([^\u001b\r\n]+)/g;

/**
 * why: stands for the person and the screen. It keeps what a real terminal would show, and presses
 * the next answer's keys when that question is on the screen, so a test reads as a user's visit.
 */
export class FakeTerminal implements Terminal {
  readonly colors: TerminalColors;
  readonly #script: ScriptedAnswer[];
  readonly #lines: string[] = [""];
  #row = 0;
  #column = 0;
  #size: { readonly columns: number; readonly rows: number };
  #onKey: ((key: string) => void) | undefined;
  #onOther: (() => void) | undefined;
  #due = false;
  #interrupted = false;
  raw = false;
  cursorShown = true;
  /** why: a slow connection, which takes nothing more for now. */
  behind = false;
  /** why: every byte the terminal got, colours included. */
  received = "";
  /** why: a question no answer was scripted for ends the visit as Ctrl-C does, and shows here. */
  unexpected: string | undefined;
  /** why: the screen as it was at each question, because an answer or Ctrl-C takes the choices away. */
  readonly asked: string[] = [];

  constructor(
    script: readonly ScriptedAnswer[] = [],
    private readonly options: {
      readonly interactive?: boolean;
      readonly columns?: number;
      readonly rows?: number;
      readonly colors?: TerminalColors;
      readonly background?: TerminalBackground;
    } = {},
  ) {
    this.#size = { columns: options.columns ?? 100, rows: options.rows ?? 40 };
    this.#script = [...script];
    this.colors = options.colors ?? "none";
  }

  isInteractive(): boolean {
    return this.options.interactive ?? true;
  }

  columns(): number {
    return this.#size.columns;
  }

  rows(): number {
    return this.#size.rows;
  }

  /** why: a window that gets narrower folds each line that no longer fits, and the cursor stays with its line. */
  resize(columns: number, rows: number): void {
    const above = this.#lines.slice(0, this.#row);
    const fold = (line: string): string[] => {
      const text = line.trimEnd();
      const parts = [text.slice(0, columns)];
      for (let at = columns; at < text.length; at += columns)
        parts.push(text.slice(at, at + columns));
      return parts;
    };
    const folded = above.flatMap(fold);
    this.#lines.splice(0, Infinity, ...folded, ...this.#lines.slice(this.#row).flatMap(fold));
    this.#row = folded.length;
    this.#size = { columns, rows };
  }

  /** why: what a person sees, scrolled back to the first line. */
  get screen(): string {
    return this.#lines.map((line) => line.trimEnd()).join("\n");
  }

  get unanswered(): readonly string[] {
    return this.#script.map(([question]) => question);
  }

  /** why: keys pressed at any moment; the terminal hands them on only while someone listens in raw mode. */
  type(...keys: readonly string[]): void {
    for (const key of keys) if (this.raw) this.#onKey?.(key);
  }

  /** why: Escape, F5 and what else a menu has no use for. */
  typeOther(): void {
    if (this.raw) this.#onOther?.();
  }

  /** why: Ctrl-C, which reaches the command also while another program has the terminal. */
  interrupt(): void {
    if (this.raw) this.#onKey?.("ctrl-c");
    else this.#interrupted = true;
  }

  open(onKey: (key: string) => void, onOther?: () => void): TerminalSession {
    this.#onKey = onKey;
    this.#onOther = onOther;
    this.#hold(true);
    return {
      write: (text) => this.#write(text),
      isBehind: () => this.behind,
      background: async () => this.options.background ?? "dark",
      suspend: async (work) => {
        this.#hold(false);
        try {
          return await work();
        } finally {
          this.#hold(true);
          if (this.#interrupted) this.#onKey?.("ctrl-c");
        }
      },
      close: () => {
        this.#hold(false);
        this.#onKey = undefined;
      },
    };
  }

  #hold(held: boolean): void {
    this.raw = held;
    this.cursorShown = !held;
  }

  #write(text: string): void {
    this.received += text;
    for (const [, value = "", command, line, words = ""] of text.matchAll(SCREEN_PARTS)) {
      if (command === "A") this.#row = Math.max(0, this.#row - Number(value || 1));
      if (command === "J") this.#lines.splice(this.#row, Infinity, "");
      if (command === "K") this.#lines[this.#row] = "";
      if (line === "\n") this.#row += 1;
      if (line !== undefined) this.#column = 0;
      this.#put(words);
    }
    this.#expectAnswer();
  }

  #put(words: string): void {
    const shown = this.#lines[this.#row] ?? "";
    const before = shown.slice(0, this.#column).padEnd(words === "" ? 0 : this.#column);
    this.#lines[this.#row] = `${before}${words}${shown.slice(before.length + words.length)}`;
    this.#column += words.length;
  }

  #expectAnswer(): void {
    if (this.#due || !ACTIVE_QUESTION.test(this.screen)) return;
    this.#due = true;
    // why: a person answers after the question is drawn, never while it is, and a key that only
    // moves the choice draws the same question again.
    queueMicrotask(() => {
      this.#answer(ACTIVE_QUESTION.exec(this.screen)?.[1]);
      this.#due = false;
    });
  }

  #answer(shown: string | undefined): void {
    if (shown === undefined) return;
    this.asked.push(this.screen);
    const [question, ...keys] = this.#script[0] ?? [undefined];
    if (question !== undefined && shown.startsWith(question)) {
      this.#script.shift();
      this.type(...keys);
      return;
    }
    this.unexpected ??= shown;
    this.type("ctrl-c");
  }
}
