// why: the brand's fleet scene (docs/internal/BRAND.md, "Pixel imagery") in text cells: the opening of
// `simlock setup`, and the picture beside a join. A frame depends only on the time that has passed, so a
// slow terminal sees fewer frames and never a longer animation.
import type { Terminal, TerminalBackground, TerminalColors } from "../ports/host/index.js";
import type { Picture, Prompts } from "./prompts.js";

const MIN_COLUMNS = 80;
const MIN_ROWS = 24;
/** why: the cursor and the row it stands in stay below the picture. */
const OPENING_ROWS = MIN_ROWS - 2;
const STEPS_A_SECOND = 12;

const PHONE_WIDTH = 8;
const PHONE_HEIGHT = 14;
const PITCH_X = 10;
const PITCH_Y = 16;
const FOCUS = 5;
/** why: when the kept row moves up and the others dissolve, and when both are done. */
const CLEAR_AT = 1.75;
const OPENING_SECONDS = 2.5;
const HEADER_ROWS = 8;

const MINE = 3;
const THEIRS = 7;
const GAP = 14;
const SMALL_PITCH = 4;
const JOIN_COLUMNS = (MINE + THEIRS) * SMALL_PITCH + GAP;
const CLOSING_SECONDS = 1.2;

type Tone = "accent" | "low";
/** why: the colour of a square pixel, `undefined` for the terminal's own background, which is never painted. */
type Pixels = (x: number, y: number) => Tone | undefined;
type Tones = Readonly<Record<Tone, string>>;

const TONES: Readonly<
  Record<Exclude<TerminalColors, "none">, Readonly<Record<TerminalBackground, Tones>>>
> = {
  truecolor: {
    dark: { accent: "2;255;122;26", low: "2;84;44;15" },
    light: { accent: "2;255;122;26", low: "2;240;178;136" },
  },
  "256": {
    dark: { accent: "5;208", low: "5;58" },
    light: { accent: "5;208", low: "5;216" },
  },
};
const ON_ACCENT: Readonly<Record<Exclude<TerminalColors, "none">, string>> = {
  truecolor: "2;10;10;10",
  "256": "5;232",
};

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const bayer = (x: number, y: number): number =>
  ((BAYER[(((y % 4) + 4) % 4) * 4 + (((x % 4) + 4) % 4)] ?? 0) + 0.5) / BAYER.length;
const clamp = (value: number): number => Math.min(1, Math.max(0, value));

/** why: the same fleet at every visit, with no two phones alike. */
function noise(x: number, y: number): number {
  let hash = Math.imul(x + 17, 374_761_393) + Math.imul(y + 31, 668_265_263);
  hash = Math.imul(hash ^ (hash >>> 13), 1_274_126_177);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4_294_967_295;
}

type PhoneState = "free" | "leased" | "ready";

interface Phone {
  readonly column: number;
  readonly row: number;
  readonly left: number;
  readonly distance: number;
  readonly state: PhoneState;
  readonly bootsAt: number;
}

const KEPT: readonly PhoneState[] = [
  "free",
  "ready",
  "leased",
  "ready",
  "leased",
  "leased",
  "leased",
  "free",
];
const STATES: readonly PhoneState[] = ["leased", "ready", "free", "leased"];

function phoneAt(column: number, row: number): Phone {
  const left = 1 + column * PITCH_X - (row % 2 === 0 ? 0 : PITCH_X / 2);
  const distance = Math.hypot((left - 1) / PITCH_X - FOCUS, row * 1.4);
  const state = row === 0 ? KEPT[column] : STATES[Math.floor(noise(column, row) * STATES.length)];
  return { column, row, left, distance, state: state ?? "leased", bootsAt: 0.1 + distance * 0.2 };
}

const PHONES = [-1, 0, 1, 2].flatMap((row) =>
  Array.from({ length: row % 2 === 0 ? 8 : 9 }, (_phone, column) => phoneAt(column, row)),
);

function isAppRow({ column, row }: Phone, x: number, y: number): boolean {
  const length = Math.floor(2 + noise(column * 7 + y, row) * 4);
  return y >= 3 && y <= 9 && y % 2 === 1 && x >= 1 && x <= 1 + length;
}

function leasedPixel(phone: Phone, x: number, y: number): Tone {
  const isBright = y === 0 || isAppRow(phone, x, y) || (y === 12 && (x === 3 || x === 4));
  const light = phone.row === 0 ? 1 : 1 - clamp((phone.distance - 2.4) / 5);
  return isBright && bayer(phone.left + x, y) < light ? "accent" : "low";
}

const isSide = (x: number): boolean => x === 0 || x === PHONE_WIDTH - 1;
const isCap = (y: number): boolean => y === 0 || y === PHONE_HEIGHT - 1;

function bootedPixel(phone: Phone, x: number, y: number): Tone | undefined {
  if (phone.state === "leased") return leasedPixel(phone, x, y);
  return phone.state === "ready" || isSide(x) || isCap(y) ? "low" : undefined;
}

/** why: a phone boots hatched, and flashes as it comes up. */
function phonePixel(phone: Phone, x: number, y: number, age: number): Tone | undefined {
  if (age < 0 || (isSide(x) && isCap(y))) return undefined;
  if (age < 0.17) return bayer(x, y) < 0.5 ? "low" : undefined;
  return age < 0.34 ? "accent" : bootedPixel(phone, x, y);
}

const topOf = ({ row }: Phone): number => PITCH_Y + row * PITCH_Y;

function phoneUnder(x: number, y: number): Phone | undefined {
  return PHONES.find((phone) => {
    const inX = x - phone.left;
    const inY = y - topOf(phone);
    return inX >= 0 && inX < PHONE_WIDTH && inY >= 0 && inY < PHONE_HEIGHT;
  });
}

function fleet(seconds: number): Pixels {
  const up = Math.round(clamp((seconds - CLEAR_AT) / 0.5) * 7) * 2;
  const cleared = clamp((seconds - CLEAR_AT) / 0.6);
  return (x, y) => {
    const phone = phoneUnder(x, y + up);
    // why: no threshold reaches 1, so by then every pixel of the other rows is gone.
    if (phone === undefined || (phone.row !== 0 && bayer(x, y) < cleared)) return undefined;
    return phonePixel(phone, x - phone.left, y + up - topOf(phone), seconds - phone.bootsAt);
  };
}

/** why: pixels of a front that crosses the gap, thick in its middle and dithered at its edges. */
function crossingPixel(x: number, y: number, loop: number): Tone | undefined {
  const near = 1 - Math.abs(x - (loop - 5) * 1.4) / 3.2;
  if (x >= GAP - 1 || y < 1 || y > 4 || near <= bayer(x, y)) return undefined;
  return near > 0.7 ? "accent" : "low";
}

type Light = "flash" | "lit" | "off";

function smallPixel(left: number, y: number, light: Light): Tone | undefined {
  if (left === SMALL_PITCH - 1) return undefined;
  const isScreen = left === 1 && y > 0 && y < 5;
  return light === "flash" || (light === "lit" && isScreen) ? "accent" : "low";
}

const phoneOf = (x: number): number => Math.floor(x / SMALL_PITCH);

/** why: this machine's phones on the left, still dark, and the gateway's on the right. */
function apart(seconds: number): Pixels {
  const loop = Math.floor((seconds * STEPS_A_SECOND) % 18);
  const theirs = MINE * SMALL_PITCH + GAP;
  return (x, y) => {
    if (x >= theirs) return smallPixel((x - theirs) % SMALL_PITCH, y, "lit");
    if (x >= MINE * SMALL_PITCH) return crossingPixel(x - MINE * SMALL_PITCH, y, loop);
    return smallPixel(x % SMALL_PITCH, y, loop >> 1 === phoneOf(x) ? "flash" : "off");
  };
}

/** why: this machine's phones move over to the gateway's, and light goes through all of them once. */
function closingUp(seconds: number): Pixels {
  const shift = Math.round((GAP * Math.round(clamp(seconds / 0.5) * 5)) / 5);
  const theirs = MINE * SMALL_PITCH + GAP;
  const flashes = (from: number): Light =>
    seconds > from && seconds < from + 0.2 ? "flash" : "lit";
  return (x, y) => {
    if (x >= theirs) {
      const at = x - theirs;
      return smallPixel(at % SMALL_PITCH, y, flashes(0.55 + phoneOf(at) * 0.05));
    }
    const at = x - shift;
    const isMine = at >= 0 && at < MINE * SMALL_PITCH;
    return isMine ? smallPixel(at % SMALL_PITCH, y, flashes(0.5)) : undefined;
  };
}

/** why: a cell holds two square pixels, one above the other. */
function cellOf(top: Tone | undefined, bottom: Tone | undefined, tones: Tones): [string, string] {
  if (top === undefined && bottom === undefined) return ["", " "];
  if (top === bottom || bottom === undefined) {
    return [`38;${tones[top as Tone]}`, top === bottom ? "█" : "▀"];
  }
  return top === undefined
    ? [`38;${tones[bottom]}`, "▄"]
    : [`38;${tones[top]};48;${tones[bottom]}`, "▀"];
}

function rowsOf(pixels: Pixels, columns: number, rows: number, tones: Tones): string[] {
  return Array.from({ length: rows }, (_row, row) => {
    let line = "";
    let end = 0;
    let style = "";
    for (let x = 0; x < columns; x += 1) {
      const [wanted, cell] = cellOf(pixels(x, row * 2), pixels(x, row * 2 + 1), tones);
      if (wanted !== style) line += wanted === "" ? "\u001b[0m" : `\u001b[0;${wanted}m`;
      style = wanted;
      line += cell;
      // why: the background after the last pixel is left out, so a narrower window folds no blanks.
      if (cell !== " ") end = line.length;
    }
    return end === 0 ? "" : `${line.slice(0, end)}\u001b[0m`;
  });
}

/** why: what a join shows: pixels that cross to the gateway while it goes on, and both groups closing up once it is connected. */
export interface JoinPicture {
  readonly crossing: Picture;
  readonly closing: Picture;
}

const stepOf = (elapsedMs: number): number =>
  Math.floor((elapsedMs / 1000) * STEPS_A_SECOND + 1e-6) / STEPS_A_SECOND;

/**
 * why: the first lines of setup. `opening: false` leaves the animation out, for a setup that goes on
 * from one that has shown it. The picture for a join is not there without colours.
 */
export async function openSetup(
  prompts: Prompts,
  terminal: Terminal,
  { opening }: { readonly opening: boolean },
): Promise<JoinPicture | undefined> {
  const title = ["", `${prompts.accent("simlock")} ${prompts.bold("setup")}`, ""];
  const { colors } = terminal;
  if (colors === "none") {
    prompts.say(...title);
    return undefined;
  }
  const tones = TONES[colors][await prompts.background()];
  // why: asked at each frame, since a window can get too small while the picture moves.
  const fits = (): boolean => terminal.columns() >= MIN_COLUMNS && terminal.rows() >= MIN_ROWS;
  const picture =
    (seconds: number, columns: number, rows: number, at: (seconds: number) => Pixels): Picture =>
    (elapsedMs) => {
      const now = stepOf(elapsedMs);
      return now < seconds && fits() ? rowsOf(at(now), columns, rows, tones) : undefined;
    };
  if (opening) {
    const badge = `\u001b[1;38;${ON_ACCENT[colors]};48;${tones.accent}m SIMLOCK \u001b[0m`;
    const header = [
      ...rowsOf(fleet(OPENING_SECONDS), MIN_COLUMNS, HEADER_ROWS, tones),
      "",
      ` ${badge} ${prompts.dim("setup")}`,
      "",
    ];
    await prompts.play(picture(OPENING_SECONDS, MIN_COLUMNS, OPENING_ROWS, fleet), () =>
      fits() ? header : title,
    );
  } else prompts.say(...title);
  return {
    crossing: picture(Infinity, JOIN_COLUMNS, 3, apart),
    closing: picture(CLOSING_SECONDS, JOIN_COLUMNS, 3, closingUp),
  };
}
