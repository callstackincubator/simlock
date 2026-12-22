// why: the Daemon card's rows as the page draws them, built from `GET /v1/settings`; the daemon
// owns what a key is, this only words it and decides what the operator may do with it.
import type { SettingsRow } from "../../../src/contract/index";
import {
  type ActionConfirm,
  type ItemAction,
  restartAction,
  type SettingEditSpec,
  type SettingInput,
} from "./actions";
import { configSections } from "./config-view";

export interface SettingsAnswer {
  readonly rows: readonly SettingsRow[];
  readonly fileProblem?: string;
  readonly consoleUrl: string | null;
}

export interface SettingRowView {
  readonly id: string;
  readonly section: string;
  readonly key: string;
  readonly value: string;
  // why: the line under the key and the line under the value, worded as the page shows them.
  readonly default?: string;
  readonly saved?: string;
  readonly when?: "Live" | "On restart" | "Restart pending";
  readonly edit?: ItemAction;
  // why: a program key is set on the daemon's machine, so it is copied as a command instead.
  readonly copyValue?: string;
}

function show(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "Not set");
}

type Checked = { readonly value: unknown } | { readonly error: string };

function checkNumber(typed: string): Checked {
  const value = Number(typed);
  return typed.trim() === "" || !Number.isFinite(value) ? { error: "Not a number." } : { value };
}

function checkJson(typed: string): Checked {
  try {
    return { value: JSON.parse(typed) as unknown };
  } catch {
    return { error: "Not valid JSON." };
  }
}

function checkOf(kind: SettingsRow["kind"]): (typed: string) => Checked {
  switch (kind) {
    case "boolean":
      return (typed) => ({ value: typed === "true" });
    case "number":
      return checkNumber;
    case "json":
      return checkJson;
    case "string":
    case "enum":
      return (typed) => ({ value: typed });
  }
}

function textOf(value: unknown, kind: SettingsRow["kind"]): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return kind === "json" ? JSON.stringify(value, null, 2) : String(value);
}

// why: the field starts with the value as the operator would type it: a string as it is, anything
// else as JSON, a switch as `true` or `false`.
function initialOf(row: SettingsRow): string {
  // why: a pending row whose saved value was removed starts empty, so Save does not write the
  // running value back; the running value is the start only while nothing waits for a restart.
  const value = row.pending ? row.saved : (row.saved ?? row.running);
  if (row.kind === "boolean") return String(value === true);
  if (row.kind === "enum") return typeof value === "string" ? value : (row.values?.[0] ?? "");
  return textOf(value, row.kind);
}

const SAVE = { busy: "Saving…", confirm: "Save" } as const;

// why: ADR 0099 §7: the keys that decide where the console is, and who may sign in to it, are the
// ones a wrong value cuts the console off from; turning HTTP on cannot.
function confirmOf(row: SettingsRow): (input: SettingInput) => ActionConfirm | undefined {
  switch (row.key) {
    case "http.host":
    case "http.port":
      return () => ({
        ...SAVE,
        body: "After the restart, the console moves to the new address.",
        title: `Change ${row.key}?`,
      });
    case "http.proxyAuth":
      return () => ({
        ...SAVE,
        body: "After the restart, the console asks for the new sign-in. A wrong value locks every person out.",
        title: "Change sign-in?",
      });
    case "http.enabled":
      return (input) =>
        ("useDefault" in input ? row.default : input.value) === false
          ? {
              ...SAVE,
              body: "After the restart, this console stops. Turn it back on with simlock config set http.enabled true.",
              title: "Turn HTTP off?",
            }
          : undefined;
    default:
      return () => undefined;
  }
}

function editAction(row: SettingsRow): ItemAction {
  const edit: SettingEditSpec = {
    applies: row.apply === "live" ? "Applies now." : "Applies when the daemon restarts.",
    canDefault: row.inFile,
    check: checkOf(row.kind),
    confirmFor: confirmOf(row),
    initial: initialOf(row),
    key: row.key,
    kind: row.kind,
    secret: row.secret,
    title: row.key,
    values: row.values ?? [],
  };
  return {
    danger: false,
    edit,
    failure: `Couldn't save ${row.key}`,
    form: "setting",
    id: "save-setting",
    itemKey: `setting/${row.key}`,
    label: "Edit",
    method: "PATCH",
    path: "/v1/settings",
    shows: "/v1/settings",
    success: {
      description: row.apply === "live" ? "Applied now." : "Applies when the daemon restarts.",
      title: `Saved ${row.key}`,
    },
  };
}

// why: ADR 0099 §7 and I24: the fleet keys are refused one without another, and a joined worker has
// no console, so a worker's page offers no Edit for them; a gateway has no such rows.
const FLEET_KEYS: readonly string[] = [
  "gateway.url",
  "gateway.token",
  "gateway.headers",
  "gateway.localLeases",
];

function valueOf(row: SettingsRow): string {
  if (row.secret) return row.set === true ? "Set" : "Not set";
  return show(row.running);
}

function whenOf(row: SettingsRow): NonNullable<SettingRowView["when"]> {
  if (row.pending) return "Restart pending";
  return row.apply === "live" ? "Live" : "On restart";
}

export interface SettingsView {
  readonly rows: readonly SettingRowView[];
  readonly readOnly?: true;
  // why: the loader's own message, shown above the rows when `config.json` does not load.
  readonly fileProblem?: string;
  // why: a waiting `http.*` change moves or stops the console, so the page says where it will be.
  readonly httpNote?: string;
  // why: a restart is offered while a saved change waits for it, and not while the file does not
  // load, for the daemon would stop and not come back.
  readonly restart?: ItemAction;
}

export function runningConfigView(config: Record<string, unknown>): SettingsView {
  return {
    readOnly: true,
    rows: configSections(config).flatMap(({ name, entries }) =>
      entries.map(({ key, value, masked }) => ({
        id: key,
        key,
        section: name,
        value,
        ...(masked ? {} : { copyValue: value }),
      })),
    ),
  };
}

export function settingsView(answer: SettingsAnswer): SettingsView {
  return {
    ...(answer.fileProblem === undefined
      ? {}
      : { fileProblem: `config.json does not load: ${answer.fileProblem}` }),
    ...(answer.rows.some((row) => row.pending && row.key.startsWith("http."))
      ? {
          httpNote:
            answer.consoleUrl === null
              ? "After the restart, HTTP is off and this console stops."
              : `After the restart, the console is at ${answer.consoleUrl}.`,
        }
      : {}),
    ...(answer.fileProblem === undefined && answer.rows.some((row) => row.pending)
      ? { restart: restartAction() }
      : {}),
    rows: settingRows(answer.rows),
  };
}

function optionalParts(row: SettingsRow): Partial<SettingRowView> {
  const editable = !row.machineOnly && !FLEET_KEYS.includes(row.key);
  return {
    ...(row.machineOnly && row.running !== undefined
      ? { copyValue: show(row.saved ?? row.running) }
      : {}),
    ...(row.secret ? {} : { default: `default ${show(row.default)}` }),
    ...(editable ? { edit: editAction(row) } : {}),
    ...(row.pending && !row.secret ? { saved: `Saved: ${show(row.saved)}` } : {}),
  };
}

function settingRows(rows: readonly SettingsRow[]): readonly SettingRowView[] {
  return rows.map((row) => ({
    ...optionalParts(row),
    id: row.key,
    key: row.key,
    section: row.key.split(".")[0] ?? row.key,
    value: valueOf(row),
    when: whenOf(row),
  }));
}
