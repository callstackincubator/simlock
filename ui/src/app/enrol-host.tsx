import { useSyncExternalStore } from "react";

import { EnrolDialog, type Enroller, type Enrolling } from "../ds";
import { useEnrolDialog } from "../state/attached";

function OpenEnrol({ enrolling }: { readonly enrolling: Enrolling }) {
  return <EnrolDialog {...useEnrolDialog()} enrolling={enrolling} />;
}

// why: the dialog lives only while an Enrol is open, and its list is read by the part inside it,
// so no read happens while it is closed.
export function EnrolHost({ enroller }: { readonly enroller: Enroller }) {
  const enrolling = useSyncExternalStore(enroller.subscribe, enroller.snapshot);
  return enrolling === undefined ? null : <OpenEnrol enrolling={enrolling} />;
}
