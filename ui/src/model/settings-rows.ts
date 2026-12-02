// why: the Daemon card's rows as the page draws them, built from `GET /v1/settings`; the daemon
// owns what a key is, this only words it and decides what the operator may do with it.
import type { SettingsRow } from "../../../src/contract/index";
import type { ItemAction, SettingEditSpec } from "./actions";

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
  readonly when: "Live" | "On restart";
  readonly edit?: ItemAction;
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

// why: the field starts with the value as the operator would type it: a string as it is, anything
// else as JSON, a switch as `true` or `false`.
function initialOf(row: SettingsRow): string {
  const value = row.saved ?? row.running;
  if (row.kind === "boolean") return String(value === true);
  if (row.kind === "enum") return typeof value === "string" ? value : (row.values?.[0] ?? "");
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return row.kind === "json" ? JSON.stringify(value, null, 2) : String(value);
}

function editAction(row: SettingsRow): ItemAction {
  const edit: SettingEditSpec = {
    applies: row.apply === "live" ? "Applies now." : "Applies when the daemon restarts.",
    canDefault: row.inFile,
    check: checkOf(row.kind),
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

export function settingRows(rows: readonly SettingsRow[]): readonly SettingRowView[] {
  return rows.map((row) => ({
    edit: editAction(row),
    id: row.key,
    key: row.key,
    section: row.key.split(".")[0] ?? row.key,
    value: show(row.running),
    when: row.apply === "live" ? "Live" : "On restart",
  }));
}
