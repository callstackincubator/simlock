import type { ProcessOutcome } from "../../command-run.js";
import type { Clock } from "../../../../ports/clock/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";

const COMMAND_TIMEOUT_MS = 30_000;
const VOLUME_STATE_KEY = "com.apple.springboard.volumestate";
const VOLUME_PUBLISH_TIMEOUT_MS = 30_000;
const VOLUME_POLL_MS = 250;
const DEVICEHUB_BUNDLE_ID = "com.apple.dt.Devices";
const SIMULATOR_APP_BUNDLE_ID = "com.apple.iphonesimulator";

/** why: Simulator.app syncs the Mac clipboard into every simulator it attaches to, whatever DeviceHub's setting says (#1580). */
export async function simulatorAppRunning(commands: {
  readonly pgrep: (args: readonly string[], timeoutMs: number) => Promise<ProcessOutcome>;
}): Promise<boolean> {
  try {
    const outcome = await commands.pgrep(["-x", "Simulator"], COMMAND_TIMEOUT_MS);
    return outcome.kind === "finished" && outcome.result.code === 0;
  } catch {
    // why: an advisory is a hint; a host without pgrep gets none.
    return false;
  }
}

export interface SilenceFailedFact {
  readonly deviceId: string;
  readonly detail: string;
}

export interface WindowFailedFact {
  readonly deviceId: string;
  readonly detail: string;
}

/** why: the driver's two calls, each bounded and scoped as the driver scopes its own. */
export interface BootCommands {
  readonly simctl: (args: readonly string[], timeoutMs: number) => Promise<ProcessOutcome>;
  readonly open: (args: readonly string[], timeoutMs: number) => Promise<ProcessOutcome>;
}

/** why: what a boot is followed by, in the order the driver runs it; each step only reports a failure. */
export interface AfterBoot {
  readonly silent: boolean;
  readonly headless: boolean;
  readonly commands: BootCommands;
  readonly clock: Clock;
  readonly onSilenceFailed: ((fact: SilenceFailedFact) => void) | undefined;
  readonly onWindowFailed: ((fact: WindowFailedFact) => void) | undefined;
}

export async function runAfterBoot(
  after: AfterBoot,
  udid: string,
  deviceId: string,
): Promise<void> {
  if (after.silent) {
    await silenceSimulator(after, udid, deviceId);
  }
  if (!after.headless) {
    await openSimulatorWindow(after.commands, udid, deviceId, after.onWindowFailed);
  }
}

/** why: `ios.simulator.audio: false`; the device stays in use when this fails, so it only reports. */
async function silenceSimulator(after: AfterBoot, udid: string, deviceId: string): Promise<void> {
  const unpublished = await volumeUnpublished(after, udid);
  for (const command of [
    ["-s", VOLUME_STATE_KEY, "0"],
    ["-p", VOLUME_STATE_KEY],
  ]) {
    const failure = await failureDetail(() =>
      after.commands.simctl(["spawn", udid, "notifyutil", ...command], COMMAND_TIMEOUT_MS),
    );
    if (failure !== undefined) {
      after.onSilenceFailed?.({ deviceId, detail: failure.text });
      return;
    }
  }
  if (unpublished !== undefined) after.onSilenceFailed?.({ deviceId, detail: unpublished });
}

/**
 * why: SpringBoard publishes its own volume (60) once per boot, up to seconds after `bootstatus`
 * ends, over a 0 sent before it (#2685). Until then the state is unset, which also reads 0, so
 * anything else is SpringBoard's. Answers why that was not seen, `undefined` once it was.
 */
async function volumeUnpublished(after: AfterBoot, udid: string): Promise<string | undefined> {
  const { clock, commands } = after;
  const deadline = clock.now() + VOLUME_PUBLISH_TIMEOUT_MS;
  let failed = "";
  for (let left = VOLUME_PUBLISH_TIMEOUT_MS; left > 0; left = deadline - clock.now()) {
    let state = "";
    const failure = await failureDetail(async () => {
      const outcome = await commands.simctl(
        ["spawn", udid, "notifyutil", "-g", VOLUME_STATE_KEY],
        left,
      );
      if (outcome.kind === "finished") state = outcome.result.stdout;
      return outcome;
    });
    if (failure === undefined && /\s[1-9]\d*\s*$/.test(state)) return undefined;
    // why: one read can fail on a busy Mac, and a 0 sent at once would be overwritten.
    failed = failure === undefined ? "" : ` (last read: ${failure.text.trim()})`;
    await new Promise<void>((resolve) => {
      clock.setTimer(VOLUME_POLL_MS, resolve);
    });
  }
  return `volume not published within ${String(VOLUME_PUBLISH_TIMEOUT_MS / 1_000)} s of the boot; the simulator may play sound${failed}`;
}

/** why: `ios.simulator.headless: false`; a window is a courtesy to the operator, not a lease condition. */
async function openSimulatorWindow(
  commands: BootCommands,
  udid: string,
  deviceId: string,
  onFailed: ((fact: WindowFailedFact) => void) | undefined,
): Promise<void> {
  const open = (args: readonly string[]) =>
    failureDetail(() => commands.open(["-g", ...args], COMMAND_TIMEOUT_MS));
  const hub = await open([
    "-b",
    DEVICEHUB_BUNDLE_ID,
    "--args",
    "-shutdownStartedDevicesOnQuit",
    "NO",
  ]);
  // why: a non-zero exit means DeviceHub is not installed; any other failure leaves no window to fill.
  const hubMissing = hub?.refused === true;
  if (hub !== undefined && !hubMissing) {
    onFailed?.({ deviceId, detail: hub.text.trim() });
    return;
  }
  const window = hubMissing
    ? await open([
        "-b",
        SIMULATOR_APP_BUNDLE_ID,
        "--args",
        "-CurrentDeviceUDID",
        udid,
        "-DetachOnWindowClose",
        "YES",
        "-DetachOnAppQuit",
        "YES",
      ])
    : await open([`devices://manage/select?id=${udid}`]);
  if (window !== undefined) onFailed?.({ deviceId, detail: window.text.trim() });
}

/**
 * why: never throws; `refused` tells an app that exited non-zero from a call that did not finish,
 * and `undefined` is a command that exited 0.
 */
async function failureDetail(
  run: () => Promise<ProcessOutcome>,
): Promise<{ readonly text: string; readonly refused: boolean } | undefined> {
  try {
    const outcome = await run();
    if (outcome.kind === "timed-out") return { text: "timed out", refused: false };
    return outcome.result.code === 0 ? undefined : { text: outcome.result.stderr, refused: true };
  } catch (error: unknown) {
    return { text: errorMessage(error), refused: false };
  }
}
