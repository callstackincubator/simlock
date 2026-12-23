/** why: a person or another program asked the command to stop. Nothing after it runs. `cause` is a change that failed before it stopped, and was undone. */
export class InterruptedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Interrupted", options);
    this.name = "InterruptedError";
  }
}

export const INTERRUPTED_EXIT_CODE = 130;
