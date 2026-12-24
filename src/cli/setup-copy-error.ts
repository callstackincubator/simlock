/** why: `simlock setup` could not put a copy of Simlock in place that stays, and set nothing up. */
export class SetupInstallError extends Error {
  constructor(
    message: string,
    /** why: npm did install the package, so nobody may be told that it is not there. */
    readonly isInstalled = false,
  ) {
    super(message);
    this.name = "SetupInstallError";
  }
}
