import { useCallback, useSyncExternalStore } from "react";

import { ApiError } from "../data/api";
import type { MenuEntry, SettingResult, ToastSpec } from "../ds";
import { enrolWrite, type ItemAction, settingWrite } from "../model/actions";
import { useCanAct, useRouteWriter } from "./live";
import { navigate } from "./router";
import { useApi, useConfirm, useEnrol, useNotify, useSession, useSetting } from "./services";

// why: the in-flight flag is kept per item key, outside any component, so every surface that offers
// an item's actions (its row, its drawer, the Inbox) sees the same flag and disables the same entries.
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
// why: the item keys whose form dialog (Enrol, or a setting's Edit) is open, so a Retry toast left
// from an earlier refusal of that item sends nothing over its open dialog, whose own submit would
// then find the item's flag held and send nothing; another item's Retry is not held.
const formOpen = new Map<string, number>();

async function whileOpen(itemKey: string, open: () => Promise<void>): Promise<void> {
  formOpen.set(itemKey, (formOpen.get(itemKey) ?? 0) + 1);
  try {
    await open();
  } finally {
    const left = (formOpen.get(itemKey) ?? 1) - 1;
    if (left === 0) formOpen.delete(itemKey);
    else formOpen.set(itemKey, left);
  }
}

function setInFlight(key: string, on: boolean): void {
  if (on) inFlight.add(key);
  else inFlight.delete(key);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let snapshot: ReadonlySet<string> = new Set();
function current(): ReadonlySet<string> {
  if (snapshot.size !== inFlight.size || [...inFlight].some((key) => !snapshot.has(key))) {
    snapshot = new Set(inFlight);
  }
  return snapshot;
}

export interface Actions {
  readonly run: (action: ItemAction) => Promise<void>;
  readonly entries: (actions: readonly ItemAction[]) => readonly MenuEntry[];
}

// why: the toast an action earns: its outcome (or success) words, the view link, or Undo.
function successToast(
  action: ItemAction,
  answer: unknown,
  run: (action: ItemAction) => Promise<void>,
): ToastSpec {
  const { description, title, view } = action.outcome?.(answer) ?? action.success;
  const { undo } = action;
  return {
    title,
    ...(description === undefined ? {} : { description }),
    ...(view === undefined
      ? {}
      : { action: { label: view.label, onClick: () => navigate(view.to) } }),
    ...(undo === undefined
      ? {}
      : {
          action: {
            label: "Undo",
            onClick: () => {
              void run(undo);
            },
          },
        }),
  };
}

// why: anything but the daemon's own refusal is a write that got no answer (a dropped connection or
// the client's timeout).
function failureWords(error: unknown): string {
  return error instanceof ApiError ? error.message : "The daemon did not answer.";
}

export function useActions(): Actions {
  const api = useApi();
  const canAct = useCanAct();
  const session = useSession();
  const actor = session.state();
  const confirm = useConfirm();
  const enrol = useEnrol();
  const setting = useSetting();
  const showRoute = useRouteWriter();
  const notify = useNotify();
  const busy = useSyncExternalStore(subscribe, current, current);
  const run = useCallback(
    async (opened: ItemAction): Promise<void> => {
      // why: a Retry, Undo or dialog may execute after the API client has switched credentials.
      const allowed = (key: string) => canAct && session.state() === actor && !inFlight.has(key);
      if (!allowed(opened.itemKey)) return;
      // why: an action with a form is sent from what the form collects, so what it sends, and
      // what its toasts say, is that write's.
      // why: it answers whether the write was made, so a dialog closes only on a save; with
      // `inline` a failure is the answer's `error` for the dialog to show, and raises no toast.
      const send = async (action: ItemAction, inline = false): Promise<SettingResult> => {
        let made = false;
        let shown: string | undefined;
        const perform = async (): Promise<void> => {
          if (!allowed(action.itemKey)) return;
          setInFlight(action.itemKey, true);
          try {
            const answer = await api.write(action.method, action.path, {
              ...(action.body === undefined ? {} : { body: action.body }),
              ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
            });
            made = true;
            if (action.shows !== undefined) showRoute(action.shows, answer);
            notify(successToast(action, answer, run));
          } catch (error: unknown) {
            // why: a 401 has already signed the session out, and that is not a toast.
            if (error instanceof ApiError && error.status === 401) return;
            const message = failureWords(error);
            if (inline) {
              shown = message;
              return;
            }
            notify({
              action: {
                label: "Retry",
                onClick: () => {
                  if (!formOpen.has(action.itemKey)) void perform();
                },
              },
              description: message,
              title: action.failure,
              tone: "error",
            });
          } finally {
            setInFlight(action.itemKey, false);
          }
        };
        if (action.confirm === undefined) await perform();
        else await confirm(action.confirm, perform);
        return made
          ? { made: true }
          : { made: false, ...(shown === undefined ? {} : { error: shown }) };
      };
      if (opened.form === undefined) await send(opened);
      else if (opened.form === "setting" && opened.edit !== undefined) {
        const { edit } = opened;
        await whileOpen(opened.itemKey, () =>
          setting(edit, (input) => send(settingWrite(opened, edit, input), true)),
        );
      } else {
        await whileOpen(opened.itemKey, () =>
          enrol(opened, async (input) => {
            await send(enrolWrite(opened, input));
          }),
        );
      }
    },
    [actor, api, canAct, confirm, enrol, notify, session, setting, showRoute],
  );
  const entries = useCallback(
    (actions: readonly ItemAction[]) =>
      canAct
        ? actions.map((action) => ({
            danger: action.danger,
            disabled: busy.has(action.itemKey),
            key: action.id,
            label: action.label,
            onSelect: () => {
              void run(action);
            },
          }))
        : [],
    [busy, canAct, run],
  );
  return { entries, run };
}
