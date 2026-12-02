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

function checkNumber(typed: string): { readonly value: unknown } | { readonly error: string } {
  const value = Number(typed);
  return typed.trim() === "" || !Number.isFinite(value) ? { error: "Not a number." } : { value };
}

function editAction(row: SettingsRow): ItemAction {
  const edit: SettingEditSpec = {
    applies: row.apply === "live" ? "Applies now." : "Applies when the daemon restarts.",
    check: checkNumber,
    key: row.key,
    initial: show(row.saved ?? row.running),
    title: row.key,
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
