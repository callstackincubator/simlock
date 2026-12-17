import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { ProcessResult } from "../ports/process/index.js";
import { type RecordedCall, toolName, type ToolRecording } from "./recording-process-runner.js";

const RECORDINGS_DIRECTORY = fileURLToPath(new URL("./recordings", import.meta.url));

interface RecordedAnswer extends RecordedCall {
  readonly tool: string;
  readonly version: string;
}

/** why: every recording under a folder, newest tool version first, so the first match is today's tool. */
export function loadRecordings(directory: string = RECORDINGS_DIRECTORY): readonly ToolRecording[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as ToolRecording)
    .sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }));
}

/**
 * why: Two calls are the same call when they differ only in what one machine or one run chose: a
 * folder, a simulator's UDID, an emulator's serial. A recording holds a real run's, a test made-up ones.
 */
function callKey(command: string, args: readonly string[]): string {
  return [toolName(command), ...args.map(placeholderFor)].join(" ");
}

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

function placeholderFor(argument: string): string {
  if (UDID.test(argument)) return "<udid>";
  if (/^emulator-\d+$/.test(argument)) return "<serial>";
  if (/^(?:\/|[A-Za-z]:[\\/]|<home>|<root>)/.test(argument)) return "<path>";
  return argument;
}

/** why: every recorded answer to a call, newest tool version first. */
function recordedAnswers(
  recordings: readonly ToolRecording[],
  command: string,
  args: readonly string[],
): readonly RecordedAnswer[] {
  const key = callKey(command, args);
  return recordings.flatMap(({ calls, tool, version }) =>
    calls
      .filter((call) => callKey(tool, call.argv) === key)
      .map((call) => ({ ...call, tool, version })),
  );
}

/**
 * why: what a recorded tool answered, as a result a scripted runner hands back: the newest version's,
 * or that of the `version` named. A test that replays a call nobody recorded fails here.
 */
export function recorded(
  command: string,
  args: readonly string[],
  version?: string,
): ProcessResult {
  const answer = recordedAnswers(loadRecordings(), command, args).find(
    (candidate) => version === undefined || candidate.version === version,
  );
  if (answer === undefined) {
    throw new Error(
      `No recording of \`${callKey(command, args)}\`${version === undefined ? "" : ` by version ${version}`} under src/drivers/recordings; record it (record-tools.test.ts) or script the output by hand`,
    );
  }
  return { code: answer.code, stderr: answer.stderr ?? "", stdout: answer.stdout };
}

export interface RecordedSystemImage {
  /** why: the level as the SDK spells it in the package and in its folder: `37.0`, `36.1`, `34-ext12`, `CANARY`. */
  readonly apiLevel: string;
  readonly tag: string;
  readonly abi: string;
}

/**
 * why: every system image the newest recorded `sdkmanager --list` offers, read from its `Available
 * Packages` rows (`system-images;android-37.0;google_apis;arm64-v8a`); the installed rows above them
 * are one machine's. A fixture built from these spells a level as the SDK does, which a level typed
 * by hand did not (#2489). sdkmanager installs a package into the folder its id spells with `/`.
 */
export function recordedSystemImages(): readonly RecordedSystemImage[] {
  const { stdout } = recorded("sdkmanager", ["--list"]);
  const start = stdout.indexOf("Available Packages:");
  if (start === -1) {
    throw new Error("The recorded `sdkmanager --list` has no `Available Packages:` section");
  }
  const end = stdout.indexOf("Available Updates:", start);
  const rows = stdout.slice(start, end === -1 ? undefined : end);
  return [...rows.matchAll(/^\s*system-images;android-([^;\s]+);([^;\s]+);([^;\s]+)\s*\|/gm)].map(
    ([, apiLevel = "", tag = "", abi = ""]) => ({ abi, apiLevel, tag }),
  );
}

interface Shape {
  readonly kinds: Set<string>;
  readonly keys: Map<string, Shape>;
  items?: Shape;
}

const emptyShape = (): Shape => ({ keys: new Map(), kinds: new Set() });

// why: an object keyed by data (a runtime identifier, a UDID, a number) is a list in disguise: its keys differ on every machine, its values share a shape.
function isDataKey(key: string): boolean {
  return key.includes(".") || UDID.test(key) || /^\d+$/.test(key);
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

function addShape(value: unknown, into: Shape): Shape {
  const kind = kindOf(value);
  into.kinds.add(kind);
  if (kind === "array") {
    for (const item of value as readonly unknown[])
      into.items = addShape(item, into.items ?? emptyShape());
  }
  if (kind === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const name = isDataKey(key) ? "*" : key;
      into.keys.set(name, addShape(child, into.keys.get(name) ?? emptyShape()));
    }
  }
  return into;
}

function kindDiff(handWritten: Shape, real: Shape, path: string): readonly string[] {
  const unseen = [...handWritten.kinds].filter((kind) => kind !== "null" && !real.kinds.has(kind));
  if (unseen.length === 0 || real.kinds.size === 0) return [];
  return [
    `${path}: hand-written ${unseen.join(" or ")}, the tool prints ${[...real.kinds].sort().join(" or ")}`,
  ];
}

function keyDiff(handWritten: Shape, real: Shape, path: string): readonly string[] {
  // why: an object the tool printed empty says nothing about the keys it prints when it is not.
  if (real.keys.size === 0) return [];
  return [...handWritten.keys].flatMap(([key, child]) => {
    const realChild = real.keys.get(key);
    return realChild === undefined
      ? [`${path}.${key}: the tool prints no such key`]
      : compareShapes(child, realChild, `${path}.${key}`);
  });
}

function compareShapes(handWritten: Shape, real: Shape, path: string): readonly string[] {
  return [
    ...kindDiff(handWritten, real, path),
    ...keyDiff(handWritten, real, path),
    ...(handWritten.items === undefined || real.items === undefined
      ? []
      : compareShapes(handWritten.items, real.items, `${path}[]`)),
  ];
}

function parsed(text: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/**
 * why: A hand-written JSON answer may leave out what its test does not read, and holds made-up
 * values; what it may not do is name a key the tool never prints, or give a key another type.
 * `real` is every recorded answer to the same call; a key any of them prints is one the tool prints.
 */
function shapeDiff(handWritten: string, real: readonly string[]): readonly string[] {
  const realValues = real.flatMap((text) => parsed(text) ?? []);
  if (realValues.length === 0) return [];
  const handValue = parsed(handWritten);
  if (handValue === undefined) return ["$: hand-written output is not JSON, the tool prints JSON"];
  const realShape = realValues.reduce((shape, { value }) => addShape(value, shape), emptyShape());
  return compareShapes(addShape(handValue.value, emptyShape()), realShape, "$");
}

/** why: the options a tool's own help lists, and whether each takes a value, read from lines like `    -port <port>   TCP port`. */
function listedOptions(help: string): ReadonlyMap<string, boolean> {
  const options = new Map<string, boolean>();
  for (const match of help.matchAll(/^\s+(-[\w-]+)( <[^>]+>)?(?:\s{2,}|$)/gm)) {
    options.set(String(match[1]), match[2] !== undefined);
  }
  return options;
}

/** why: an option the tool's help does not list makes the real tool exit at once (#1297), which no scripted run shows. */
function unlistedOptions(args: readonly string[], help: string): readonly string[] {
  const listed = listedOptions(help);
  if (listed.size === 0) return [];
  const unlisted: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = String(args[index]);
    // why: everything after `-qemu` is QEMU's, which this help does not list.
    if (argument === "-qemu") break;
    if (!argument.startsWith("-")) continue;
    const takesValue = listed.get(argument);
    if (takesValue === undefined) unlisted.push(argument);
    if (takesValue === true) index += 1;
  }
  return unlisted;
}

export interface ScriptedCall {
  readonly command: string;
  readonly args: readonly string[];
}

const HELP_ARGS: Readonly<Record<string, readonly string[]>> = { emulator: ["-help"] };

/** why: whether a call asks a tool for its own help, whose answer then lists the options a launch may pass. */
export function isHelpCall(call: ScriptedCall): boolean {
  const helpArgs = HELP_ARGS[toolName(call.command)];
  return (
    helpArgs !== undefined && callKey(call.command, call.args) === callKey(call.command, helpArgs)
  );
}

const named = (call: ScriptedCall, findings: readonly string[]): readonly string[] =>
  findings.map((finding) => `\`${callKey(call.command, call.args)}\` ${finding}`);

/**
 * why: the options a call passes that a tool's help does not list. The help is the one the same
 * test scripted (`scriptedHelp`), else that of every recorded version: each is a version in use
 * somewhere, and one that lacks the option exits on it. With neither there is no finding.
 */
export function optionDiff(
  recordings: readonly ToolRecording[],
  call: ScriptedCall,
  scriptedHelp?: string,
): readonly string[] {
  const helpArgs = HELP_ARGS[toolName(call.command)];
  if (helpArgs === undefined || isHelpCall(call)) return [];
  const helps =
    scriptedHelp === undefined
      ? recordedAnswers(recordings, call.command, helpArgs).map(
          (answer) => [`the help of ${answer.tool} ${answer.version}`, answer.stdout] as const,
        )
      : [["the help this test scripted", scriptedHelp] as const];
  return named(
    call,
    helps.flatMap(([source, help]) =>
      unlistedOptions(call.args, help).map(
        (option) => `passes ${option}, which ${source} does not list`,
      ),
    ),
  );
}

/** why: what a hand-written answer says that no recorded answer to the same call does; none when no recording answers the call, or either side failed. */
export function answerDiff(
  recordings: readonly ToolRecording[],
  call: ScriptedCall,
  result: ProcessResult,
): readonly string[] {
  const answers = recordedAnswers(recordings, call.command, call.args).filter(
    (answer) => answer.code === 0,
  );
  if (result.code !== 0 || answers.length === 0) return [];
  return named(
    call,
    shapeDiff(
      result.stdout,
      answers.map((answer) => answer.stdout),
    ),
  );
}
