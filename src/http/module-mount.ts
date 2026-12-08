import type { Identity } from "../auth/index.js";
import type { MountDeps } from "../modules/index.js";
import { buildHttpSession, type HttpDispatch } from "./dispatcher-session.js";
import { mapError, type ErrorClassifier } from "./errors.js";

export function moduleMountDeps(dispatch: HttpDispatch, classifyError: ErrorClassifier): MountDeps {
  return {
    dispatch,
    readError: (error) => {
      const { code, message } = mapError(error, classifyError);
      return { code, message };
    },
    // why: a mount is only ever handed an HTTP identity, which `ModuleIdentity` copies by shape.
    sessionOf: (identity, extra) => buildHttpSession(identity as Identity, extra),
  };
}
