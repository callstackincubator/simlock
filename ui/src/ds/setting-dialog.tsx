import "./setting-dialog.css";

import { Dialog } from "@base-ui/react/dialog";
import { useId, useState } from "react";

import { Button } from "./button";

export type SettingInput = { readonly value: unknown } | { readonly useDefault: true };

// why: plain words and values, so `ds` knows nothing of the daemon's settings: the model builds
// this from a row, and `check` turns what was typed into the value to send, or the line under the field.
export interface SettingEdit {
  readonly title: string;
  readonly applies: string;
  readonly kind: "boolean" | "number" | "string" | "enum" | "json";
  readonly values: readonly string[];
  readonly canDefault: boolean;
  readonly secret: boolean;
  readonly initial: string;
  readonly check: (typed: string) => { readonly value: unknown } | { readonly error: string };
}

// why: a write that was not made may carry the line to show under the field.
export type SettingResult =
  | { readonly made: true }
  | { readonly made: false; readonly error?: string };

export interface Settling {
  readonly edit: SettingEdit;
  readonly error?: string;
  readonly busy: boolean;
  readonly submit: (input: SettingInput) => void;
  readonly cancel: () => void;
}

// why: `work` runs while the dialog stays open, its button disabled and worded busy, as the
// confirmer's does; it answers whether the write was made, and only then does the dialog close, so a
// refusal leaves what was typed where it was and its message under the field.
export interface Settler {
  readonly settle: (
    edit: SettingEdit,
    work: (input: SettingInput) => Promise<SettingResult>,
  ) => Promise<void>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => Settling | undefined;
}

export function createSettler(): Settler {
  let pending: Settling | undefined;
  const listeners = new Set<() => void>();
  const set = (next: Settling | undefined) => {
    pending = next;
    for (const listener of listeners) listener();
  };
  return {
    settle: (edit, work) => {
      if (pending !== undefined) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const cancel = () => {
          set(undefined);
          resolve();
        };
        const open = (busy: boolean, error?: string): Settling => ({
          busy,
          cancel,
          edit,
          ...(error === undefined ? {} : { error }),
          submit,
        });
        const submit = (input: SettingInput) => {
          set(open(true));
          void work(input).then((result) => {
            if (result.made) cancel();
            else set(open(false, result.error));
          });
        };
        set(open(false));
      });
    },
    snapshot: () => pending,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function SettingField(props: {
  readonly edit: SettingEdit;
  readonly id: string;
  readonly typed: string;
  readonly busy: boolean;
  readonly onType: (typed: string) => void;
}) {
  const { busy, edit, id, onType, typed } = props;
  switch (edit.kind) {
    case "boolean":
      return (
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={typed === "true"}
          disabled={busy}
          onChange={(event) => onType(String(event.target.checked))}
        />
      );
    case "enum":
      return (
        <select
          id={id}
          className="confirm-input"
          value={typed}
          disabled={busy}
          onChange={(event) => onType(event.target.value)}
        >
          {edit.values.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      );
    case "json":
      return (
        <textarea
          id={id}
          className="confirm-input setting-json"
          value={typed}
          rows={6}
          spellCheck={false}
          disabled={busy}
          onChange={(event) => onType(event.target.value)}
        />
      );
    case "number":
    case "string":
      return (
        <input
          id={id}
          className="confirm-input"
          type={edit.kind === "number" ? "number" : "text"}
          value={typed}
          autoComplete="off"
          disabled={busy}
          onChange={(event) => onType(event.target.value)}
        />
      );
  }
}

export function SettingDialog({ settling }: { readonly settling: Settling }) {
  const { edit } = settling;
  const field = useId();
  const [typed, setTyped] = useState(edit.initial);
  const checked = edit.check(typed);
  // why: a field is not called wrong before the operator has tried to save it.
  const [tried, setTried] = useState(false);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !settling.busy) settling.cancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="confirm-dim" />
        <Dialog.Popup className="confirm setting">
          <Dialog.Title className="confirm-title mono">{edit.title}</Dialog.Title>
          <Dialog.Description className="confirm-body">{edit.applies}</Dialog.Description>
          <label htmlFor={field} className="visually-hidden">
            {edit.title}
          </label>
          <SettingField
            edit={edit}
            id={field}
            typed={typed}
            onType={setTyped}
            busy={settling.busy}
          />
          {tried && "error" in checked ? (
            <p className="setting-error">{checked.error}</p>
          ) : settling.error === undefined ? null : (
            <p className="setting-error" role="alert">
              {settling.error}
            </p>
          )}
          <div className="confirm-actions">
            <Button variant="secondary" disabled={settling.busy} onClick={settling.cancel}>
              Cancel
            </Button>
            {edit.canDefault ? (
              <Button
                variant="secondary"
                disabled={settling.busy}
                onClick={() => settling.submit({ useDefault: true })}
              >
                Use default
              </Button>
            ) : null}
            <Button
              variant="primary"
              disabled={settling.busy || (edit.secret && typed.trim() === "")}
              onClick={() => {
                setTried(true);
                if ("value" in checked) settling.submit({ value: checked.value });
              }}
            >
              {settling.busy ? "Saving…" : "Save"}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
