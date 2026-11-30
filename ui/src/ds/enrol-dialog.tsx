import "./enrol-dialog.css";

import { Dialog } from "@base-ui/react/dialog";
import { useId, useState } from "react";

import { Button } from "./button";

export interface EnrolInput {
  readonly platform: "ios" | "android";
  readonly id: string;
}

export interface Enrolling {
  readonly busy: boolean;
  readonly submit: (input: EnrolInput) => void;
  readonly cancel: () => void;
}

// why: `work` runs while the dialog stays open, its button disabled and worded busy, so a second
// click sends nothing, as the confirmer's does; a second open while one is shown does nothing.
export interface Enroller {
  readonly enrol: (work: (input: EnrolInput) => Promise<void>) => Promise<void>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => Enrolling | undefined;
}

export function createEnroller(): Enroller {
  let pending: Enrolling | undefined;
  const listeners = new Set<() => void>();
  const set = (next: Enrolling | undefined) => {
    pending = next;
    for (const listener of listeners) listener();
  };
  return {
    enrol: (work) => {
      if (pending !== undefined) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const cancel = () => {
          set(undefined);
          resolve();
        };
        const submit = (input: EnrolInput) => {
          set({ busy: true, cancel, submit });
          void work(input).finally(cancel);
        };
        set({ busy: false, cancel, submit });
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

export interface EnrolWords {
  readonly title: string;
  readonly body: string;
  readonly loading: string;
  readonly empty: string;
  readonly another: string;
  readonly platform: string;
  readonly ios: string;
  readonly android: string;
  readonly phoneId: string;
  readonly hint: string;
  readonly cancel: string;
  readonly enrol: string;
  readonly busy: string;
}

export interface EnrolDialogProps {
  readonly words: EnrolWords;
  // why: the phones the worker lists, each worded by the model; `loading` is a read still out.
  readonly phones: readonly (EnrolInput & { readonly label: string })[];
  readonly loading: boolean;
  readonly notes: readonly string[];
  readonly enrolling: Enrolling;
}

const OTHER = "other";

function keyOf(phone: EnrolInput): string {
  return `${phone.platform}:${phone.id}`;
}

export function EnrolDialog(props: EnrolDialogProps) {
  const { enrolling, loading, notes, phones, words } = props;
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [platform, setPlatform] = useState<EnrolInput["platform"]>("ios");
  const [typed, setTyped] = useState("");
  const idField = useId();
  const platformName = useId();
  const choiceName = useId();
  // why: the first listed phone is chosen until the operator chooses; a phone that leaves the list
  // while chosen hands the choice back to that default.
  const first = phones[0];
  const chosen =
    picked !== undefined && (picked === OTHER || phones.some((phone) => keyOf(phone) === picked))
      ? picked
      : first === undefined
        ? OTHER
        : keyOf(first);
  const phone = phones.find((candidate) => keyOf(candidate) === chosen);
  const ready = chosen === OTHER ? typed !== "" : phone !== undefined;
  const send = () => {
    if (chosen === OTHER) enrolling.submit({ id: typed, platform });
    else if (phone !== undefined) enrolling.submit({ id: phone.id, platform: phone.platform });
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !enrolling.busy) enrolling.cancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="confirm-dim" />
        <Dialog.Popup className="confirm enrol">
          <Dialog.Title className="confirm-title">{words.title}</Dialog.Title>
          <Dialog.Description className="confirm-body">{words.body}</Dialog.Description>
          <fieldset className="enrol-choices" disabled={enrolling.busy}>
            <legend className="visually-hidden">{words.title}</legend>
            {loading ? <p className="muted">{words.loading}</p> : null}
            {!loading && phones.length === 0 ? <p className="muted">{words.empty}</p> : null}
            {notes.map((note) => (
              <p key={note} className="muted">
                {note}
              </p>
            ))}
            {phones.map((listed) => (
              <label key={keyOf(listed)} className="enrol-choice">
                <input
                  type="radio"
                  name={choiceName}
                  checked={chosen === keyOf(listed)}
                  onChange={() => setPicked(keyOf(listed))}
                />
                <span className="mono">{listed.label}</span>
              </label>
            ))}
            <label className="enrol-choice">
              <input
                type="radio"
                name={choiceName}
                checked={chosen === OTHER}
                onChange={() => setPicked(OTHER)}
              />
              <span>{words.another}</span>
            </label>
          </fieldset>
          {chosen === OTHER ? (
            <div className="enrol-typed">
              <fieldset className="enrol-platform" disabled={enrolling.busy}>
                <legend>{words.platform}</legend>
                {(["ios", "android"] as const).map((value) => (
                  <label key={value}>
                    <input
                      type="radio"
                      name={platformName}
                      checked={platform === value}
                      onChange={() => setPlatform(value)}
                    />
                    {value === "ios" ? words.ios : words.android}
                  </label>
                ))}
              </fieldset>
              <label htmlFor={idField}>{words.phoneId}</label>
              <input
                id={idField}
                className="confirm-input"
                value={typed}
                autoComplete="off"
                disabled={enrolling.busy}
                onChange={(event) => setTyped(event.target.value)}
              />
              <p className="muted">{words.hint}</p>
            </div>
          ) : null}
          <div className="confirm-actions">
            <Button variant="secondary" disabled={enrolling.busy} onClick={enrolling.cancel}>
              {words.cancel}
            </Button>
            <Button variant="primary" disabled={enrolling.busy || !ready} onClick={send}>
              {enrolling.busy ? words.busy : words.enrol}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
