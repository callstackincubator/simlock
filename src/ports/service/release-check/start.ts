import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { checkEnvironment } from "./environment.js";

// why: Node reads the certificates to trust only as it starts, so the check is a process of its own under the environment made here.
const child = spawn(process.execPath, [fileURLToPath(new URL("./main.js", import.meta.url))], {
  env: checkEnvironment(process.env),
  stdio: ["ignore", "inherit", "inherit"],
  windowsHide: true,
});
child.once("error", () => {
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
