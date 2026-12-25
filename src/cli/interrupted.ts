import { errorMessage } from "../shared/error-message/index.js";

/** why: a person or another program asked the command to stop. Nothing after it runs. `cause` is a change that failed before it stopped, and was undone; `changed` is one that was made. */
export class InterruptedError extends Error {
  readonly changed: boolean;

  constructor(options?: ErrorOptions & { readonly changed?: true }) {
    super(options?.cause === undefined ? "Interrupted" : errorMessage(options.cause), options);
    this.name = "InterruptedError";
    this.changed = options?.changed === true;
  }
}

export const INTERRUPTED_EXIT_CODE = 130;
