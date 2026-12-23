import type { ScreenFeed, ScreenSettings } from "../../driver-api/io/screen/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { BytePipeLauncher, BytePipeProcess } from "../../ports/supervision/index.js";

export interface CaptureProgramHost {
  readonly launcher: BytePipeLauncher;
  readonly clock: Clock;
  readonly baseEnvironment: NodeJS.ProcessEnv;
  readonly onLog?: (line: string) => void;
}

export interface CaptureProgram {
  readonly command: string;
  // why: what this program takes beside the settings every capture program takes.
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

// why: closing stdin is the stop the capture program was built for, and it needs a moment to flush
// its last log line; a program that ignores its liveness handle is killed after this, so a stuck
// encoder cannot pin a simulator's framebuffer.
const STOP_GRACE_MS = 2_000;
// why: a SIGKILLed child is reaped by the kernel at once; the bound exists only so a close cannot
// wait forever on an exit that the OS never reports.
const KILL_WAIT_MS = 2_000;
const LOG_TAIL = 20;

export class CaptureProgramError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "CaptureProgramError";
  }
}

export function startCaptureProgram(
  host: CaptureProgramHost,
  program: CaptureProgram,
  udid: string,
  settings: ScreenSettings,
): ScreenFeed {
  const tail: string[] = [];
  const child = host.launcher.start(
    program.command,
    [
      udid,
      ...(program.args ?? []),
      "--codec",
      "avcc",
      "--fps",
      String(settings.fps),
      "--bitrate",
      String(settings.bitrateKbps * 1_000),
      "--max-dimension",
      String(settings.maxDimension),
    ],
    {
      env: { ...programEnvironment(host.baseEnvironment), ...program.env },
      onStderrLine: (line) => {
        tail.push(line);
        if (tail.length > LOG_TAIL) tail.shift();
        host.onLog?.(line);
      },
    },
  );
  const close = once(() => stopProgram(child, host.clock));
  return { body: bodyOf(child, tail, close), close };
}

// why: the environment the daemon carries must not reach a program: a device set named for a simulator
// would send another program looking in the wrong place, a SIMLOCK_COREDEVICE_INFO_PLIST from outside
// would pick which CoreDevice the iPhone stream believes it runs against, and the own-identity mark
// would keep the USB program from asking macOS under its own name.
export function programEnvironment(daemon: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const {
    SIMLOCK_COREDEVICE_INFO_PLIST: _coreDevicePlist,
    SIMLOCK_IOS_DEVICE_SET: _daemonDeviceSet,
    SIMLOCK_USB_CAPTURE_OWN_IDENTITY: _ownIdentity,
    ...environment
  } = daemon;
  return environment;
}

// why: a program that dies mid-picture ends its stdout like one that finished, so the body asks how
// it exited and fails with its last log line rather than ending cleanly -- a viewer must be able to
// tell a simulator that shut down from a stream that was asked to stop.
function bodyOf(
  child: BytePipeProcess,
  tail: readonly string[],
  close: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = child.stdout.getReader();
  return new ReadableStream<Uint8Array>({
    cancel: async (reason) => {
      // why: the program's stdin closing is its stop signal; letting go of its stdout first breaks
      // its pipe, so its next frame write fails and it ends the stream itself, where it should
      // have been asked to stop first.
      await close();
      await reader.cancel(reason).catch(() => undefined);
    },
    pull: async (controller) => {
      const step = await reader.read().catch((error: unknown) => ({ error }));
      if ("error" in step) {
        await close();
        controller.error(step.error);
        return;
      }
      if (!step.done) {
        controller.enqueue(step.value);
        return;
      }
      const exit = await child.exited;
      await close();
      if (exit.code === 0) controller.close();
      else {
        const how =
          exit.error ??
          (exit.signal === null
            ? `exited with code ${String(exit.code)}`
            : `was killed by ${exit.signal}`);
        const last = tail.at(-1);
        controller.error(
          new CaptureProgramError(
            `The screen capture program ${how}${last === undefined ? "" : `: ${last}`}`,
            exit.code,
          ),
        );
      }
    },
  });
}

export async function stopProgram(child: BytePipeProcess, clock: Clock): Promise<void> {
  child.closeStdin();
  if (await exitsWithin(child, clock, STOP_GRACE_MS)) return;
  child.kill("SIGKILL");
  await exitsWithin(child, clock, KILL_WAIT_MS);
}

function exitsWithin(child: BytePipeProcess, clock: Clock, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = clock.setTimer(ms, () => resolve(false));
    void child.exited.then(() => {
      clock.cancel(timer);
      resolve(true);
    });
  });
}

function once(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => (running ??= fn());
}
