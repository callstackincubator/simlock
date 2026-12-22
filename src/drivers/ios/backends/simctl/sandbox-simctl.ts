import { PassthroughRefusedError } from "../../../../driver-api/index.js";

const LEAVES_SANDBOX = "it would let the simulator come back without its sandbox.";
const COME_BACK = `${LEAVES_SANDBOX} Release the lease for a fresh device instead.`;
export const LEASE_RUNTIME_GUIDANCE =
  "Release the lease and lease the version you need with `simlock lease --platform ios --os <version>`.";
const OUTSIDE = "it runs a program outside the simulator's sandbox.";
const SCREEN =
  "it writes a file of the worker. Use the console's Screen tab or agent-device's screenshot instead.";
const WORKER_FILE = "it reads or writes a file of the worker.";

/**
 * why: ADR 0103 §5. A verb's reviewed options (`xcrun simctl help <verb>`, Xcode 27.0) minus the
 * ones that leave the sandbox or name a worker path. `operands` is how many words the verb
 * reads before everything after goes to the app or program unread; a verb without it reads
 * every word. `valued` options take the next word as their value when written without `=`.
 */
interface VerbRule {
  readonly short?: string;
  readonly long?: readonly string[];
  readonly valued?: readonly string[];
  readonly operands?: number;
  readonly stdinFile?: true;
}

const ARCH = { long: ["arch"], valued: ["a", "arch"] } as const;

const VERBS: Readonly<Record<string, VerbRule>> = {
  addmedia: {},
  appinfo: { operands: 2 },
  bootstatus: { short: "cd" },
  get_app_container: { operands: 2 },
  getenv: {},
  help: {},
  icloud_sync: {},
  install: {},
  launch: {
    ...ARCH,
    long: [
      ...ARCH.long,
      "wait-for-debugger",
      "console",
      "console-pty",
      "terminate-running-process",
      "checked-allocations",
    ],
    operands: 2,
    // why: simctl 27.2's `launch` takes the word after `-w` as its value, whatever its help says.
    valued: [...ARCH.valued, "w"],
  },
  list: { long: ["json", "json-fd", "no-escape-slashes"], short: "jev" },
  listapps: {},
  location: { operands: 2 },
  openurl: {},
  pbcopy: { short: "v" },
  pbpaste: { short: "v" },
  privacy: { operands: 2 },
  push: { stdinFile: true },
  spawn: {
    ...ARCH,
    long: [...ARCH.long, "wait-for-debugger", "checked-allocations"],
    operands: 2,
    short: "w",
  },
  status_bar: { operands: 2 },
  terminate: { operands: 2 },
  ui: { operands: 2 },
  uninstall: {},
};

const REFUSED_VERB_REASONS: Readonly<Record<string, string>> = {
  boot: COME_BACK,
  io: SCREEN,
  pbsync: "it reaches the worker's pasteboard.",
  reboot: COME_BACK,
  shutdown: COME_BACK,
  upgrade: `${LEAVES_SANDBOX} ${LEASE_RUNTIME_GUIDANCE}`,
};

const REFUSED_OPTION_REASONS: Readonly<Record<string, string>> = {
  "bootstatus b": COME_BACK,
  "spawn s": OUTSIDE,
  "spawn standalone": OUTSIDE,
};

/** why: a lease holder on a sandboxed worker may only run what keeps the simulator inside its sandbox (ADR 0103 §5); `words` are the subcommand and everything after it. */
export function assertSandboxedSimctl(words: readonly string[]): void {
  const [verb, ...rest] = words;
  const rule = assertSandboxedVerb(verb);
  if (verb === undefined || rule === undefined) return;
  readWords(verb, rule, rest);
  if (rule.stdinFile === true && rest.at(-1) !== "-") refuse(verb, WORKER_FILE);
}

/** why: the verb alone decides for one off the list; returns the rule its options are read by, or nothing for a bare `simctl`. */
export function assertSandboxedVerb(verb: string | undefined): VerbRule | undefined {
  if (verb === undefined) return undefined;
  const rule = Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined;
  return rule ?? refuse(verb, refusedVerbReason(verb));
}

// why: an own-key lookup, so a word such as `constructor` is no verb of the table.
function refusedVerbReason(verb: string): string {
  return (Object.hasOwn(REFUSED_VERB_REASONS, verb) && REFUSED_VERB_REASONS[verb]) || WORKER_FILE;
}

/** why: reads each word up to the verb's last operand, so what follows goes to the app or program unread. */
function readWords(verb: string, rule: VerbRule, rest: readonly string[]): void {
  let operands = 0;
  let skipValue = false;
  for (const word of rest) {
    if (rule.operands !== undefined && operands >= rule.operands) return;
    if (skipValue) {
      skipValue = false;
    } else if (!word.startsWith("-") || word === "-") {
      operands += 1;
    } else {
      skipValue = readOption(verb, rule, word);
    }
  }
}

/** why: returns whether the option takes the next word as its value; a long option is read whole, a short cluster letter by letter. */
function readOption(verb: string, rule: VerbRule, word: string): boolean {
  if (word.startsWith("--")) {
    const name = word.slice(2).split("=")[0] ?? "";
    if (rule.long?.includes(name) !== true) refuseOption(verb, name);
    return rule.valued?.includes(name) === true && !word.includes("=");
  }
  const letters = word.slice(1);
  if (letters.length === 1 && rule.valued?.includes(letters) === true) return true;
  for (const letter of letters) {
    if (rule.short?.includes(letter) !== true) refuseOption(verb, letter);
  }
  return false;
}

function refuseOption(verb: string, name: string): never {
  return refuse(verb, REFUSED_OPTION_REASONS[`${verb} ${name}`] ?? WORKER_FILE);
}

function refuse(verb: string, reason: string): never {
  throw new PassthroughRefusedError(
    "simctl",
    `Refusing \`simctl ${verb}\` on a sandboxed worker: ${reason}`,
  );
}
