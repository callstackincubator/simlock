import { describe, expect, it } from "vitest";

import * as processIndex from "./index.js";
import * as processTesting from "./testing.js";

describe("the process family's testing entry", () => {
  it("holds ScriptedProcessRunner, which the process index no longer exports", () => {
    expect(Object.keys(processTesting)).toContain("ScriptedProcessRunner");
    expect(Object.keys(processIndex)).not.toContain("ScriptedProcessRunner");
    expect(Object.keys(processIndex)).toContain("NodeProcessRunner");
  });
});
