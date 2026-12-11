import { AppFilesError } from "../driver-api/io/app-files/index.js";
import { LeaseFilesError } from "../lease-files/index.js";
import { errorMessage } from "../shared/error-message/index.js";

/** why: the driver's refusal reaches the caller as the lease-files code of the same name; a refusal lease-files already made passes, and anything else the driver threw (a timeout, a closed gate, an errno) is a failed copy with its message (ADR 0100). */
export function appFilesRefusal(
  app: string,
  error: unknown,
  copy: { readonly direction: "into" } | { readonly direction: "out of"; readonly from: string } = {
    direction: "into",
  },
): unknown {
  if (error instanceof LeaseFilesError) return error;
  if (error instanceof AppFilesError && error.code === "UNKNOWN_APP") {
    return new LeaseFilesError("UNKNOWN_APP", `${app} is not installed on the leased device`, {
      app,
    });
  }
  if (error instanceof AppFilesError && error.code === "UNKNOWN_FILE" && "from" in copy) {
    return new LeaseFilesError("UNKNOWN_FILE", `No ${copy.from} in ${app}`, { name: copy.from });
  }
  if (error instanceof AppFilesError && error.code === "BAD_REQUEST") {
    return new LeaseFilesError("BAD_REQUEST", error.message, {});
  }
  return new LeaseFilesError(
    "APP_FILES_FAILED",
    `Copying ${copy.direction} ${app} failed: ${errorMessage(error)}`,
    { app },
  );
}
