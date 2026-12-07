import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient, Fetch } from "../data/api";
import { createPreferences } from "../data/preferences";
import type { Session } from "../data/session";
import { type Live, LiveContext } from "./live";
import { ConsoleProvider } from "./services";

// why: a screen rendered for a claim about its markup never talks to a daemon, so the services it
// reads are there to satisfy the context, and a call into any of them would be the finding.
const noFacts = { latestVersion: null };

export function inConsole(
  node: ReactNode,
  mode?: Partial<Live["mode"]>,
  role: "admin" | "viewer" = "admin",
): string {
  const actor = { kind: "token", token: "tok_test" } as const;
  const services = {
    api: {} as unknown as ApiClient,
    confirm: () => Promise.resolve(),
    fetch: (() => Promise.reject(new Error("unused"))) as unknown as Fetch,
    notify: () => undefined,
    enrol: () => Promise.resolve(),
    setting: () => Promise.resolve(),
    preferences: createPreferences(() => ({ getItem: () => null, setItem: () => undefined })),
    session: { state: () => actor } as unknown as Session,
  };
  const live = {
    identity: { canSignOut: true, name: "operator", role },
    mode: {
      daemon: () => noFacts,
      dispose: () => undefined,
      mode: () => undefined,
      subscribe: () => () => undefined,
      ...mode,
    },
  } as unknown as Live;
  return renderToStaticMarkup(
    <ConsoleProvider {...services}>
      <LiveContext.Provider value={live}>{node}</LiveContext.Provider>
    </ConsoleProvider>,
  );
}
