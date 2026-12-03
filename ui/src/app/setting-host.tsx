import { useEffect, useSyncExternalStore } from "react";

import { SettingDialog, type Settler } from "../ds";

// why: the dialog lives only while an Edit is open; the settler outlives this host, so an Edit left
// open when the session ends would come back after the next sign-in and block a new one.
export function SettingHost({ settler }: { readonly settler: Settler }) {
  const settling = useSyncExternalStore(settler.subscribe, settler.snapshot);
  useEffect(
    () => () => {
      const open = settler.snapshot();
      if (open !== undefined && !open.busy) open.cancel();
    },
    [settler],
  );
  return settling === undefined ? null : <SettingDialog settling={settling} />;
}
