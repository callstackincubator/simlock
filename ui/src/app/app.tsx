import { useEffect, useState, useSyncExternalStore } from "react";

import type { ApiClient, Fetch } from "../data/api";
import type { Preferences } from "../data/preferences";
import type { Session, SessionState } from "../data/session";
import {
  ConfirmHost,
  createConfirmer,
  createEnroller,
  createSettler,
  createToaster,
  DesignProvider,
  NavigationProvider,
  ToastHost,
} from "../ds";
import { SignInEndedScreen, SignInScreen, SigningInScreen } from "../screens/sign-in";
import { LiveProvider } from "../state/live";
import { navigate } from "../state/router";
import { ConsoleProvider } from "../state/services";
import { EnrolHost } from "./enrol-host";
import { SettingHost } from "./setting-host";
import { Shell } from "./shell";

interface AppProps {
  readonly api: ApiClient;
  readonly fetch: Fetch;
  readonly preferences: Preferences;
  readonly session: Session;
}

export function App(props: AppProps) {
  const { session } = props;
  const state = useSyncExternalStore(session.subscribe, session.state, session.state);
  // why: a session's live data, dialogs and actionable toasts end with that session.
  const key = state.kind === "token" ? `token:${state.token}` : state.kind;
  return <SessionApp key={key} {...props} state={state} />;
}

function SessionApp({ state, ...props }: AppProps & { readonly state: SessionState }) {
  const [toaster] = useState(createToaster);
  const [confirmer] = useState(createConfirmer);
  const [enroller] = useState(createEnroller);
  const [settler] = useState(createSettler);
  useEffect(
    () => () => {
      const pending = confirmer.snapshot();
      if (pending !== undefined && !pending.busy) pending.answer(false);
    },
    [confirmer],
  );
  return (
    <ConsoleProvider
      {...props}
      notify={toaster.notify}
      confirm={confirmer.confirm}
      enrol={(_action, submit) => enroller.enrol(submit)}
      setting={(edit, submit) => settler.settle(edit, submit)}
    >
      <NavigationProvider navigate={navigate}>
        <DesignProvider>
          {state.kind === "checking" ? (
            <SigningInScreen />
          ) : state.kind === "ended" ? (
            <SignInEndedScreen />
          ) : state.kind === "none" ? (
            <SignInScreen />
          ) : (
            <LiveProvider>
              <Shell />
              <EnrolHost enroller={enroller} />
              <SettingHost settler={settler} />
            </LiveProvider>
          )}
          <ToastHost toaster={toaster} />
          <ConfirmHost confirmer={confirmer} />
        </DesignProvider>
      </NavigationProvider>
    </ConsoleProvider>
  );
}
