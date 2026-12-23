/** why: `simlock setup` could not put a copy of Simlock in place that stays, and set nothing up. */
export class SetupInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupInstallError";
  }
}
