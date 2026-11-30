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
  const direct = (command, args, options) => {
    if (process.env.E1920_MODE !== "direct") return spawn(command, args, options);
    const stdio = ["ignore", ...options.stdio.slice(1, 3)];
    return spawn(args[1], args.slice(2), { ...options, stdio });
  };
  cp.spawn = (command, ...rest) => {
    const t0 = performance.now();
    const isConhost = /conhost/i.test(String(command));
    const child = isConhost ? direct(command, ...rest) : spawn(command, ...rest);
    if (isConhost)
      log(`conhost spawn pid=${child.pid} took ${(performance.now() - t0).toFixed(1)}ms`);
    return child;
  };
  syncBuiltinESMExports();
}
