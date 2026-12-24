import { BootTimeoutError } from "../../../../driver-api/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { ProcessResult } from "../../../../ports/process/index.js";

import { COMMAND_TIMEOUT_MS, Simctl, alreadyBooted } from "./simctl.js";

const INSTALLER_POLL_MS = 1_000;
const BOOT_RETRY_MS = 1_000;

interface SimulatorBootOptions {
  readonly clock: Clock;
  readonly simctl: Simctl;
}

/** why: the part of SimctlBackend (ADR 0063) that boots a simulator and waits until it is ready to take requests, on one deadline. */
export class SimulatorBoot {
  readonly #clock: Clock;
  readonly #simctl: Simctl;

  constructor(options: SimulatorBootOptions) {
    this.#clock = options.clock;
    this.#simctl = options.simctl;
  }

  async bootAndWait(
    udid: string,
    deviceId: string,
    bootstatusTimeoutMs: number,
    set?: string,
    bootEnvironment?: NodeJS.ProcessEnv,
  ): Promise<void> {
    const deadline = this.#clock.now() + bootstatusTimeoutMs;
    const boot = await this.#bootWithRetry(udid, deviceId, deadline, set, bootEnvironment);
    if (boot.result.code !== 0 && !alreadyBooted(boot.result.stderr)) {
      this.#simctl.assertSuccessful(["boot", udid], boot.result);
    }
    const outcome = await this.#simctl.invoke(
      ["bootstatus", udid, "-b"],
      this.#left(deadline),
      set,
    );
    if (outcome.kind === "finished") {
      this.#simctl.assertSuccessful(["bootstatus", udid, "-b"], outcome.result);
      if (await this.#waitForInstaller(udid, deadline, set)) return;
    }

    await this.#simctl.bestEffortShutdown(udid, set);
    throw new BootTimeoutError(deviceId);
  }

  /** why: throws when the boot timed out, so the caller reads a finished boot. */
  async #bootWithRetry(
    udid: string,
    deviceId: string,
    deadline: number,
    set?: string,
    bootEnvironment?: NodeJS.ProcessEnv,
  ): Promise<{ readonly result: ProcessResult }> {
    let boot = await this.#boot(udid, deadline, set, bootEnvironment);
    let lastInterrupted: ProcessResult | undefined;
    // why: under host load CoreSimulator interrupts a boot (EINTR) that the next one survives, so only that failure is run again, and only while the pause and a boot still fit the deadline.
    while (
      boot.kind === "finished" &&
      interrupted(boot.result) &&
      this.#left(deadline) > BOOT_RETRY_MS
    ) {
      lastInterrupted = boot.result;
      await this.#pause(BOOT_RETRY_MS);
      boot = await this.#boot(udid, deadline, set, bootEnvironment);
    }
    if (boot.kind === "timed-out") {
      // why: a retry that ran out of time says nothing the interrupted boot did not, and its text is the cause.
      if (lastInterrupted) this.#simctl.assertSuccessful(["boot", udid], lastInterrupted);
      throw new BootTimeoutError(deviceId);
    }
    return boot;
  }

  #boot(udid: string, deadline: number, set?: string, bootEnvironment?: NodeJS.ProcessEnv) {
    return this.#simctl.invoke(
      ["boot", udid],
      this.#left(deadline),
      set,
      undefined,
      bootEnvironment,
    );
  }

  async #pause(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#clock.setTimer(ms, resolve);
    });
  }

  #left(deadline: number): number {
    return Math.max(0, deadline - this.#clock.now());
  }

  async #waitForInstaller(udid: string, deadline: number, set?: string): Promise<boolean> {
    // why: bootstatus can finish before the installer accepts requests after an erase (#547).
    while (this.#clock.now() < deadline) {
      const outcome = await this.#simctl.invoke(
        ["listapps", udid],
        Math.min(COMMAND_TIMEOUT_MS, deadline - this.#clock.now()),
        set,
      );
      if (outcome.kind === "finished" && outcome.result.code === 0) {
        return this.#clock.now() < deadline;
      }
      const remainingMs = deadline - this.#clock.now();
      if (remainingMs <= 0) break;
      await this.#pause(Math.min(INSTALLER_POLL_MS, remainingMs));
    }
    return false;
  }
}

function interrupted(result: { readonly code: number | null; readonly stderr: string }): boolean {
  return result.code === 4 && /Interrupted system call/i.test(result.stderr);
}
