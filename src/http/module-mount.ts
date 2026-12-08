import type { MountDeps } from "../modules/index.js";
import type { HttpDispatch } from "./dispatcher-session.js";
import type { ErrorClassifier } from "./errors.js";

export function moduleMountDeps(dispatch: HttpDispatch, classifyError: ErrorClassifier): MountDeps {
  return {
    classifyError,
    dispatch,
    readError: () => ({ code: "INTERNAL", message: "" }),
    sessionOf: () => ({
      manageEventSubscription: () => undefined,
      principal: "",
      role: "agent",
      via: "token",
    }),
  };
}
