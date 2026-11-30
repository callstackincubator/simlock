"use strict";
if (String(process.argv[1]).replaceAll("\\", "/").endsWith("dist/daemon/main.js")) {
  const fs = require("node:fs");
  const cp = require("node:child_process");
  const { syncBuiltinESMExports } = require("node:module");
  const log = (t) =>
    fs.appendFileSync(
      process.env.E1920_TIMES,
      `${process.pid} +${performance.now().toFixed(1)}ms ${t}\n`,
    );
  const { openSync } = fs;
  fs.openSync = (path, ...rest) => {
    const fd = openSync(path, ...rest);
    if (String(path).includes("simlock-stdin")) log("stdin pair client end opened");
    return fd;
  };
  const { spawn } = cp;
  cp.spawn = (command, ...rest) => {
    const t0 = performance.now();
    const child = spawn(command, ...rest);
    if (/conhost/i.test(String(command)))
      log(`conhost spawn pid=${child.pid} took ${(performance.now() - t0).toFixed(1)}ms`);
    return child;
  };
  syncBuiltinESMExports();
}
