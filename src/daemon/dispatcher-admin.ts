import type { TokenOperations } from "../auth/index.js";
import { DispatchError, runUpdateCall } from "../dispatch/index.js";
import type { DispatcherOptions, Handler } from "./dispatcher-options.js";

export class DoctorUnavailableError extends Error {
  constructor() {
    super("Doctor is unavailable");
    this.name = "DoctorUnavailableError";
  }
}

export class NukeUnavailableError extends Error {
  constructor() {
    super("Nuke is unavailable");
    this.name = "NukeUnavailableError";
  }
}

export class AdminHandlers {
  constructor(private readonly options: DispatcherOptions) {}

  readonly daemonUpdate: Handler<"daemon.update"> = async (input) => {
    const update = this.options.update;
    if (update === undefined) {
      throw new DispatchError("UNKNOWN_REQUEST", "This daemon does not update itself");
    }
    return {
      ...(await update.request(input)),
      version: this.options.version,
      health: this.options.health(),
    };
  };

  readonly updateStatus: Handler<"update.status"> = async () => this.#updateControl().status();

  readonly updatePause: Handler<"update.pause"> = () =>
    runUpdateCall(this.#updateControl(), "pause");

  readonly updateResume: Handler<"update.resume"> = () =>
    runUpdateCall(this.#updateControl(), "resume");

  readonly updateNow: Handler<"update.now"> = () => runUpdateCall(this.#updateControl(), "now");

  #updateControl() {
    const control = this.options.updateControl;
    if (control === undefined) {
      throw new DispatchError("INTERNAL", "Automatic updates are unavailable");
    }
    return control;
  }

  readonly daemonRestart: Handler<"daemon.restart"> = async () => {
    const update = this.options.update;
    if (update === undefined) {
      throw new DispatchError("UNKNOWN_REQUEST", "This daemon does not update itself");
    }
    await update.restart();
    return { restarting: true };
  };

  readonly settingsGet: Handler<"settings.get"> = async () => {
    if (this.options.settings === undefined) {
      throw new DispatchError("INTERNAL", "Settings are unavailable");
    }
    return this.options.settings.get();
  };

  readonly settingsSet: Handler<"settings.set"> = async (input, session) => {
    if (this.options.settings === undefined) {
      throw new DispatchError("INTERNAL", "Settings are unavailable");
    }
    return this.options.settings.set(input, session);
  };

  readonly doctorRun: Handler<"doctor.run"> = async (input) => {
    if (this.options.doctor === undefined) throw new DoctorUnavailableError();
    // why: `purgeOrphans` travels as its own flag all the way down, never folded into `fix`:
    // someone already running `doctor --fix` unattended in CI must not acquire a
    // destructive behaviour by upgrading (ADR 0001, decision 6).
    return this.options.doctor.reconcile({
      fix: input.fix ?? false,
      prerequisites: true,
      purgeOrphans: input.purgeOrphans ?? false,
    });
  };

  readonly cleanupRun: Handler<"cleanup.run"> = async (input) =>
    this.options.reaper.run({
      dryRun: input.dryRun ?? false,
      ...(input.rule === undefined ? {} : { rule: input.rule }),
    });

  readonly nukeRun: Handler<"nuke.run"> = async (input) => {
    if (this.options.nuke === undefined) throw new NukeUnavailableError();
    return this.options.nuke.run({
      deleteDevices: input.deleteDevices ?? false,
      ...(input.platform === undefined ? {} : { platform: input.platform }),
    });
  };

  readonly tokenCreate: Handler<"token.create"> = async (input) => {
    const { record, secret } = await requireTokens(this.options).create(
      input.role,
      input.label,
      input.expiresInMs,
    );
    return { secret, token: record };
  };

  readonly tokenList: Handler<"token.list"> = async () => ({
    tokens: await requireTokens(this.options).list(),
  });

  readonly tokenRevoke: Handler<"token.revoke"> = async (input) => {
    const revoked = await requireTokens(this.options).revoke(input.id);
    if (revoked) this.options.closeSessionsForToken?.(input.id);
    return { revoked };
  };
}

export function requireTokens(options: DispatcherOptions): TokenOperations {
  if (options.tokens === undefined) {
    throw new DispatchError("INTERNAL", "Token store is unavailable");
  }
  return options.tokens;
}
