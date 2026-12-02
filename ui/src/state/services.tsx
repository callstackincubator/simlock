import { createContext, type ReactNode, useContext } from "react";

import type { ApiClient, Fetch } from "../data/api";
import type { Preferences } from "../data/preferences";
import type { Session } from "../data/session";
import type {
  ConfirmSpec,
  EnrolInput,
  SettingEdit,
  SettingInput,
  SettingResult,
  ToastSpec,
} from "../ds";
import type { ItemAction } from "../model/actions";

interface ConsoleServices {
  readonly api: ApiClient;
  readonly fetch: Fetch;
  readonly preferences: Preferences;
  readonly session: Session;
  // why: plain functions the app passes in, so state raises a toast or a dialog without knowing
  // what draws it.
  readonly notify: (toast: ToastSpec) => void;
  readonly confirm: (spec: ConfirmSpec, work: () => Promise<void>) => Promise<void>;
  // why: opens the form of an action that has one; `submit` is the write with what was typed there.
  readonly enrol: (
    action: ItemAction,
    submit: (input: EnrolInput) => Promise<void>,
  ) => Promise<void>;
  // why: opens the edit dialog of a setting; `submit` answers whether the write was made, and the
  // dialog closes only then.
  readonly setting: (
    edit: SettingEdit,
    submit: (input: SettingInput) => Promise<SettingResult>,
  ) => Promise<void>;
}

const ConsoleContext = createContext<ConsoleServices | undefined>(undefined);

export function ConsoleProvider(props: ConsoleServices & { readonly children: ReactNode }) {
  const { children, ...services } = props;
  return <ConsoleContext.Provider value={services}>{children}</ConsoleContext.Provider>;
}

function useServices(): ConsoleServices {
  const services = useContext(ConsoleContext);
  if (services === undefined) throw new Error("Console services used outside ConsoleProvider");
  return services;
}

export function useApi(): ApiClient {
  return useServices().api;
}

export function useSession(): Session {
  return useServices().session;
}

export function useFetch(): Fetch {
  return useServices().fetch;
}

export function usePreferences(): Preferences {
  return useServices().preferences;
}

export function useNotify(): ConsoleServices["notify"] {
  return useServices().notify;
}

export function useConfirm(): ConsoleServices["confirm"] {
  return useServices().confirm;
}

export function useEnrol(): ConsoleServices["enrol"] {
  return useServices().enrol;
}

export function useSetting(): ConsoleServices["setting"] {
  return useServices().setting;
}
