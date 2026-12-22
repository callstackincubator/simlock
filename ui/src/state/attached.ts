import type { EnrolDialogProps } from "../ds";
import { ENROL_WORDS } from "../model/actions";
import { type AttachedPhones, attachedNotes, phoneChoices } from "../model/attached";
import { useRouteQuery } from "./live";
import { loadView } from "./resource";

// why: the phones the Enrol dialog offers; it is rendered only while the dialog is open, so the
// list is read, and polled, only then (ADR 0095 §2).
export function useEnrolDialog(): Omit<EnrolDialogProps, "enrolling"> {
  const view = loadView(useRouteQuery<AttachedPhones>("/v1/attached-phones"));
  const data = view.kind === "ready" ? view.data : undefined;
  const refusal =
    view.kind === "refused" ? view.message : view.kind === "ready" ? view.refusal : undefined;
  return {
    loading: view.kind === "loading",
    notes: attachedNotes(data, refusal),
    phones: data === undefined ? [] : phoneChoices(data),
    refused: refusal !== undefined,
    words: ENROL_WORDS,
  };
}
