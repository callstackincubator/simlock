import { expect, it } from "vitest";

import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { NodeProcessTable } from "../ports/supervision/index.js";
import { deviceCpuTable } from "./device-cpu-table.js";

it("hands core a process table on every platform but win32", () => {
  const runner = new ScriptedProcessRunner([]);
  expect(deviceCpuTable("win32", runner)).toBeUndefined();
  expect(deviceCpuTable("darwin", runner)).toBeInstanceOf(NodeProcessTable);
  expect(deviceCpuTable("linux", runner)).toBeInstanceOf(NodeProcessTable);
});
