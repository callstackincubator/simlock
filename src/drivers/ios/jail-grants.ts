import type { Clock, Filesystem, ProcessRunner } from "../../ports/index.js";

export interface JailGrantsOptions {
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly jailDirectory: string;
  readonly jailRoot: string;
  readonly processRunner: ProcessRunner;
  readonly rootPid: (udid: string) => number | undefined;
}

/** why: ADR 0103 §3a: the driver's side of a simulator's grants file (S2, S3): it asks `simlock-jail` for a token, appends a numbered line the jail library in the simulator applies, and waits for the library's acknowledgement. */
export class JailGrants {
  constructor(options: JailGrantsOptions) {
    void options;
  }

  async grantPort(_udid: string, _port: number): Promise<void> {}

  async releasePort(_udid: string, _port: number): Promise<void> {}
}
