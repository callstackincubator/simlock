import type { ProcessRunner } from "../../ports/process/index.js";
import type { AdbServerSupervisor } from "./adb-server.js";
import type { AndroidAdbServer } from "./services.js";

/**
 * why: The command timeout on an `adb devices` read. It sits below the 60-second limit the daemon's
 * startup read puts on a whole platform, so a hung adb server ends this call first and the read
 * reports the platform's failure rather than its own timeout.
 */
export const ADB_DEVICES_TIMEOUT_MS = 30_000;

export interface AndroidAdbServerOptions {
  readonly adb: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly ownedRoot: string;
  readonly port: number;
  readonly processRunner: ProcessRunner;
  readonly supervisor: Pick<AdbServerSupervisor, "leave" | "stop">;
}

/** why: ADR 0131 I11: Simlock's adb server as its backends use it by name, and its end, which only the platform decides. */
export function createAndroidAdbServer(options: AndroidAdbServerOptions): {
  readonly service: AndroidAdbServer;
  readonly dispose: () => Promise<void>;
} {
  const asks: ((attached: string) => Promise<boolean>)[] = [];
  const service: AndroidAdbServer = {
    adb: options.adb,
    // why: The single insertion point for Android's scoping, the way `--set` is iOS's: every `adb`,
    // `emulator` and `avdmanager` invocation carries both keys, so a call that slipped past here
    // would address the user's AVD home and the shared adb server. Layered over the injected
    // environment because `ProcessRunner` replaces a child's environment wholesale: a scoped env
    // alone would drop `PATH` and `ANDROID_HOME` and break every tool it scopes.
    env: () => ({
      ...options.baseEnv,
      ANDROID_ADB_SERVER_PORT: String(options.port),
      ANDROID_AVD_HOME: options.ownedRoot,
    }),
    keepWhile: (ask) => {
      asks.push(ask);
    },
    port: options.port,
  };

  /**
   * why: ADR 0131 I11: a backend that outlives the daemon (an emulator, a container) asks, through `keepWhile`, that the server stay. An emulator that outlives the daemon starts its own adb `fork-server` on this port once the server is gone, and the next daemon refuses that one as `occupied`; so the server stays while one asks and the next daemon adopts it. `adb devices` is read once and every ask is handed its text; an unreadable list, or an ask that fails, counts as no: the server is reaped as it always was.
   */
  async function wanted(): Promise<boolean> {
    if (asks.length === 0) return false;
    try {
      const result = await options.processRunner.run(options.adb, ["devices"], {
        env: service.env(),
        timeoutMs: ADB_DEVICES_TIMEOUT_MS,
      });
      if (result.code !== 0) return false;
      for (const ask of asks) {
        if (await ask(result.stdout).catch(() => false)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  return {
    /**
     * why: Stops the adb server the platform started. Nothing else can: `ADB_REJECT_KILL_SERVER=1`
     * makes `adb kill-server` refuse Simlock too, and the spawned child is not unref'd, so a
     * shutdown that skipped this would leave both a server and a daemon that cannot exit.
     */
    dispose: async () => {
      if (await wanted()) {
        options.supervisor.leave();
        return;
      }
      await options.supervisor.stop();
    },
    service,
  };
}
