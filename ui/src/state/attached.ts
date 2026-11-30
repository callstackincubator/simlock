import type { EnrolDialogProps } from "../ds";
import { ENROL_WORDS } from "../model/actions";
import { type AttachedPhones, phoneChoices } from "../model/attached";
import { useRouteQuery } from "./live";

// why: the phones the Enrol dialog offers; it is rendered only while the dialog is open, so the
// list is read, and polled, only then (ADR 0095 §2).
export function useEnrolDialog(): Omit<EnrolDialogProps, "enrolling"> {
  const { data } = useRouteQuery<AttachedPhones>("/v1/attached-phones");
  return {
    loading: data === undefined,
    notes: [],
    phones: data === undefined ? [] : phoneChoices(data),
    words: ENROL_WORDS,
  };
}
