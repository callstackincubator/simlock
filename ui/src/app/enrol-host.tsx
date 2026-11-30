import { useEffect, useSyncExternalStore } from "react";

import { EnrolDialog, type Enroller, type Enrolling } from "../ds";
import { useEnrolDialog } from "../state/attached";

function OpenEnrol({ enrolling }: { readonly enrolling: Enrolling }) {
  return <EnrolDialog {...useEnrolDialog()} enrolling={enrolling} />;
}

// why: the dialog lives only while an Enrol is open, and its list is read by the part inside it,
// so no read happens while it is closed.
export function EnrolHost({ enroller }: { readonly enroller: Enroller }) {
  const enrolling = useSyncExternalStore(enroller.subscribe, enroller.snapshot);
  // why: the enroller outlives this host, so an Enrol left open when the session ends would come
  // back after the next sign-in and block a new one; a write already sent settles and closes itself.
  useEffect(
    () => () => {
      const open = enroller.snapshot();
      if (open !== undefined && !open.busy) open.cancel();
    },
    [enroller],
  );
  return enrolling === undefined ? null : <OpenEnrol enrolling={enrolling} />;
}
