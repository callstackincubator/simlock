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
  // why: a refused read says nothing about the phones, so the empty line is not drawn for it.
  readonly refused: boolean;
  readonly enrolling: Enrolling;
}

const OTHER = "other";

function keyOf(phone: EnrolInput): string {
  return `${phone.platform}:${phone.id}`;
}

function PhoneChoices(props: {
  readonly props: EnrolDialogProps;
  readonly chosen: string;
  readonly choose: (key: string) => void;
}) {
  const { enrolling, loading, notes, phones, refused, words } = props.props;
  const { choose, chosen } = props;
  const name = useId();
  return (
    <fieldset className="enrol-choices" disabled={enrolling.busy}>
      <legend className="visually-hidden">{words.title}</legend>
      {loading ? <p className="muted">{words.loading}</p> : null}
      {!loading && !refused && phones.length === 0 ? <p className="muted">{words.empty}</p> : null}
      {notes.map((note) => (
        <p key={note} className="muted">
          {note}
        </p>
      ))}
      {phones.map((listed) => (
        <label key={keyOf(listed)} className="enrol-choice">
          <input
            type="radio"
            name={name}
            checked={chosen === keyOf(listed)}
            onChange={() => choose(keyOf(listed))}
          />
          <span className="mono enrol-label" title={listed.label}>
            {listed.label}
          </span>
        </label>
      ))}
      <label className="enrol-choice">
        <input type="radio" name={name} checked={chosen === OTHER} onChange={() => choose(OTHER)} />
        <span>{words.another}</span>
      </label>
    </fieldset>
  );
}

function TypedPhone(props: {
  readonly words: EnrolWords;
  readonly busy: boolean;
  readonly platform: EnrolInput["platform"];
  readonly typed: string;
  readonly onPlatform: (platform: EnrolInput["platform"]) => void;
  readonly onType: (typed: string) => void;
}) {
  const { busy, onPlatform, onType, platform, typed, words } = props;
  const idField = useId();
  const platformName = useId();
  return (
    <div className="enrol-typed">
      <fieldset className="enrol-platform" disabled={busy}>
        <legend>{words.platform}</legend>
        {(["ios", "android"] as const).map((value) => (
          <label key={value}>
            <input
              type="radio"
              name={platformName}
              checked={platform === value}
              onChange={() => onPlatform(value)}
            />
            {words[value]}
          </label>
        ))}
      </fieldset>
      <label htmlFor={idField}>{words.phoneId}</label>
      <input
        id={idField}
        className="confirm-input"
        value={typed}
        autoComplete="off"
        disabled={busy}
        onChange={(event) => onType(event.target.value)}
      />
      <p className="muted">{words.hint}</p>
    </div>
  );
}

export function EnrolDialog(props: EnrolDialogProps) {
  const { enrolling, phones, words } = props;
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [platform, setPlatform] = useState<EnrolInput["platform"]>("ios");
  const [typed, setTyped] = useState("");
  const [defaulted, setDefaulted] = useState<string | undefined>(undefined);
  // why: the first listed phone is chosen until the operator chooses, and is remembered once chosen;
  // a typed id or a platform is a choice of Another id, so a list that arrives later never replaces
  // either, and a chosen phone, picked or default, that leaves the list leaves nothing chosen and
  // Enrol disabled.
  const first = phones[0];
  if (defaulted === undefined && first !== undefined) setDefaulted(keyOf(first));
  const chosen = picked ?? defaulted ?? (first ? keyOf(first) : OTHER);
  const phone = phones.find((candidate) => keyOf(candidate) === chosen);
  const typing = chosen === OTHER;
  const send = () => {
    if (typing) enrolling.submit({ id: typed, platform });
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
          <PhoneChoices props={props} chosen={chosen} choose={setPicked} />
          {typing ? (
            <TypedPhone
              words={words}
              busy={enrolling.busy}
              platform={platform}
              typed={typed}
              onPlatform={(next) => {
                setPicked(OTHER);
                setPlatform(next);
              }}
              onType={(next) => {
                setPicked(OTHER);
                setTyped(next);
              }}
            />
          ) : null}
          <div className="confirm-actions">
            <Button variant="secondary" disabled={enrolling.busy} onClick={enrolling.cancel}>
              {words.cancel}
            </Button>
            <Button
              variant="primary"
              disabled={enrolling.busy || (typing ? typed === "" : phone === undefined)}
              onClick={send}
            >
              {enrolling.busy ? words.busy : words.enrol}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
