// why: the questions of a join. What a join changes, and what puts it back, is in `setup-join.ts`.
import { withStop } from "../shared/error-message/index.js";
import { escapeControl as esc } from "./escape.js";
import type { Prompts, WaitPicture } from "./prompts.js";
import type { JoinPicture } from "./setup-animation.js";
import {
  addressProblem,
  joining,
  joinNotes,
  keepsAddress,
  readJoin,
  shownAddress,
  type JoinAnswer,
  type JoinChange,
  type JoinOutcome,
  type PresentJoin,
} from "./setup-join.js";
import { readBusy } from "./setup-worker.js";
import { isTokenText } from "./token-source.js";
import type { CommandContext } from "./tree.js";

/** why: the closing command names a file, since a token in it would be in the shell's history. */
export const TOKEN_FILE = "./join-token";

export interface JoinVisit {
  /** why: `undefined` when the worker has the settings it had before. */
  readonly settings: JoinAnswer | undefined;
  readonly connected: boolean;
}

interface Step {
  readonly context: CommandContext;
  readonly prompts: Prompts;
  /** why: absent for a plain spinner. */
  readonly picture: JoinPicture | undefined;
}

/** why: cmd.exe takes single quotes as part of the word, and a double-quoted one still reads `$` in a shell, so only the plainest words stay bare. */
export function shellWord(text: string, windows: boolean): string {
  if (/^[\w@%+=:,./-]+$/.test(text)) return text;
  return windows ? `"${text.replaceAll('"', '\\"')}"` : `'${text.replaceAll("'", "'\\''")}'`;
}

export function joinFlags(
  { environment: { hostPlatform } }: CommandContext,
  { label, url }: Pick<JoinAnswer, "label" | "url">,
): readonly string[] {
  const word = (text: string): string => shellWord(esc(text), hostPlatform === "win32");
  return [
    `--join ${word(shownAddress(url))}`,
    `--join-token-file ${TOKEN_FILE}`,
    ...(label === undefined ? [] : [`--label ${word(label)}`]),
  ];
}

function askToken({ prompts }: Step, present: string | undefined): Promise<string> {
  return prompts.text("Join token", {
    secret: true,
    present,
    hint: "Make one on the gateway: simlock --gateway token create --role worker. What you type is not shown.",
    problem: (text) =>
      isTokenText(text) ? undefined : "A join token is one word with no spaces. Paste it alone.",
  });
}

async function askAnswer(step: Step, present: PresentJoin): Promise<JoinAnswer> {
  const { label, token } = present;
  const shown = present.url === undefined ? undefined : shownAddress(present.url);
  const url = await step.prompts.text("Gateway address", {
    hint: "Such as wss://gateway.example.com",
    present: shown,
    problem: (text) => {
      const problem = addressProblem(text);
      return problem === undefined ? undefined : `This ${problem}.`;
    },
  });
  // why: an address left as it is keeps what the file has, also the part that is not shown.
  const kept = url === shown ? (present.url ?? url) : url;
  const old = keepsAddress(present, { url: kept }) ? token : undefined;
  return { url: kept, token: await askToken(step, old), label };
}

/** why: a lease on this worker is someone's running test, so it is named and no is the easy answer. */
export function mayRestart({ prompts }: Pick<Step, "prompts">, busy: string): Promise<boolean> {
  return prompts.confirm(
    "Restart this worker anyway?",
    false,
    `To join, it must restart: ${esc(busy)}.`,
  );
}

type Next = "token" | "keep" | "back";

function askNext({ prompts }: Step, { undoes }: JoinChange): Promise<Next> {
  return prompts.select<Next>(
    "What should setup do now?",
    [
      { value: "token", label: "Try another token" },
      ...(undoes
        ? [
            {
              value: "keep" as const,
              label: "Keep the new settings",
              hint: "the worker goes on trying to join",
            },
          ]
        : []),
      undoes
        ? { value: "back", label: "Put the old settings back", hint: "restarts the worker" }
        : { value: "back", label: "Leave the settings as they are" },
    ],
    "back",
  );
}

/** why: a join looks the same whichever gateway it is for: the groups of phones close up only when the worker is connected. */
export function drawnJoin<T>(
  picture: JoinPicture | undefined,
  isConnected: (outcome: T) => boolean,
): {
  readonly yields: true;
  readonly result: (outcome: T) => string;
  readonly picture: WaitPicture<T> | undefined;
} {
  return {
    yields: true,
    result: (outcome) => (isConnected(outcome) ? "connected" : ""),
    picture: picture && {
      during: picture.crossing,
      after: (outcome) => (isConnected(outcome) ? picture.closing : undefined),
    },
  };
}

async function tryOnce(
  step: Step,
  change: JoinChange,
  answer: JoinAnswer,
): Promise<JoinOutcome | "not-now"> {
  const { context, picture, prompts } = step;
  const busy = change.changes(answer) ? await readBusy(context) : undefined;
  if (busy !== undefined && !(await mayRestart(step, busy))) return "not-now";
  return prompts.work(
    "Joining the gateway",
    (stopped) => change.join(answer, { busy, readBusy: () => readBusy(context), stopped }),
    drawnJoin<JoinOutcome>(picture, ({ joined }) => joined),
  );
}

async function untilJoined(step: Step, change: JoinChange, first: JoinAnswer): Promise<JoinVisit> {
  const { prompts } = step;
  let answer = first;
  for (;;) {
    const outcome = await tryOnce(step, change, answer);
    if (outcome === "not-now") {
      prompts.info(["The worker was not restarted, so it did not join."]);
      if (!change.undoes) return { settings: undefined, connected: false };
    } else if (outcome.joined) return { settings: answer, connected: true };
    else prompts.failure("This worker did not join", esc(withStop(outcome.reason)));
    const next = await askNext(step, change);
    if (next === "keep") {
      change.keep();
      return { settings: answer, connected: false };
    }
    if (next === "back") return { settings: undefined, connected: false };
    answer = { ...answer, token: await askToken(step, undefined) };
  }
}

export async function askJoin(
  context: CommandContext,
  prompts: Prompts,
  picture?: JoinPicture,
): Promise<JoinVisit> {
  const step = { context, prompts, picture };
  const present = await readJoin(context);
  const answer = await askAnswer(step, present);
  const notes = joinNotes(present, answer);
  if (notes.length > 0) prompts.info(notes);
  return joining(
    context,
    present,
    (change) => untilJoined(step, change, answer),
    (putBack) => prompts.work("Putting the old settings back", putBack, { undoes: true }),
  );
}
