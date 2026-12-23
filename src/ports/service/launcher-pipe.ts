import { Socket } from "node:net";

const VARIABLE = "SIMLOCK_LAUNCHER_FD";

/**
 * why: ADR 0138 §4: `simlock-daemon` holds the other end of this pipe and never writes to it, so its
 * end means the launcher is gone, and a daemon that ran on would be supervised by nobody. The
 * variable is taken out, because a process the daemon starts has no such descriptor. A socket and
 * not `fs.read`, whose pending read keeps `process.exit` from ending the process; `unref`, because a
 * daemon stopped by a command exits once nothing holds it open. A daemon no launcher started has no
 * variable and is not watched.
 */
export function onLauncherGone(env: NodeJS.ProcessEnv, gone: () => void): void {
  const descriptor = env[VARIABLE];
  if (descriptor === undefined) return;
  delete env[VARIABLE];
  const pipe = new Socket({ fd: Number(descriptor), readable: true, writable: false });
  // why: a read that fails closes the socket too, and `close` is what counts.
  pipe.on("error", () => undefined);
  pipe.once("close", gone);
  pipe.resume();
  pipe.unref();
}
