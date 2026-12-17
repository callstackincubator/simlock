import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "pick-machine.mjs",
);

type Machine = {
  deviceHost?: string;
  label: string;
  environmentId: string;
  projectId: string | null;
  reachable: boolean;
  deliveries: number;
  machine: {
    pressure: Record<string, string>;
    cpuUsedPercent: number;
    memoryAvailableGb: number;
    diskFreeGb: number;
  };
};

function machine(
  label: string,
  over: Partial<Machine> = {},
  load: Partial<Machine["machine"]> = {},
): Machine {
  return {
    label,
    environmentId: `env-${label}`,
    projectId: `project-${label}`,
    reachable: true,
    deliveries: 0,
    ...over,
    machine: {
      pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
      cpuUsedPercent: 10,
      memoryAvailableGb: 16,
      diskFreeGb: 60,
      ...load,
    },
  };
}

function pick(
  machines: Machine[],
  starts: number,
  ...options: string[]
): { status: number | null; lines: string[] } {
  const out = spawnSync("node", [SCRIPT, "--starts", String(starts), ...options], {
    input: JSON.stringify({ machines }),
    encoding: "utf8",
  });
  return { status: out.status, lines: out.stdout.trim().split("\n") };
}

describe("pick-machine.mjs", () => {
  it("keeps the spare for hardware and never falls back to the daily driver", () => {
    const daily = machine("daily");
    const spare = machine("lab", { deviceHost: "spare" }, { cpuUsedPercent: 1 });
    expect(pick([daily, spare], 1).lines[1]).toContain("env-daily");
    expect(pick([daily, spare], 1, "--hardware").lines[1]).toContain("env-lab");
    expect(pick([daily, { ...spare, reachable: false }], 1, "--hardware").lines[0]).toContain(
      "0 of 1",
    );
  });
  it("gives each start to the machine with the fewest deliveries, then the least busy processor, counting the starts it has just given", () => {
    const busy = machine("busy", { deliveries: 1 }, { cpuUsedPercent: 5 });
    const calm = machine("calm", {}, { cpuUsedPercent: 20 });
    const loud = machine("loud", {}, { cpuUsedPercent: 60 });

    expect(pick([busy, loud, calm], 4).lines).toEqual([
      "pick-machine: 4 of 4 can start",
      "start 1: calm env-calm project-calm",
      "start 2: loud env-loud project-loud",
      "start 3: busy env-busy project-busy",
      "start 4: calm env-calm project-calm",
    ]);
  });

  it.each([
    ["is not reachable", { reachable: false }, {}, "not reachable"],
    [
      "has no project for this repository",
      { projectId: null },
      {},
      "no project for this repository",
    ],
    ["runs two deliveries", { deliveries: 2 }, {}, "runs 2 deliveries"],
    ["has under 15 GiB of disk free", {}, { diskFreeGb: 14.9 }, "14.9 GiB of disk free"],
    [
      "is under memory pressure",
      {},
      { pressure: { memory: "warning", cpu: "none", io: "none", disk: "none" } },
      "under memory pressure (warning)",
    ],
  ])("starts nothing on a machine that %s, and says why", (_name, over, load, why) => {
    const fine = machine("fine");
    expect(pick([fine], 1).lines).toEqual([
      "pick-machine: 1 of 1 can start",
      "start 1: fine env-fine project-fine",
    ]);

    const held = pick([machine("held", over, load)], 1);
    expect(held.status).toBe(0);
    expect(held.lines).toEqual(["pick-machine: 0 of 1 can start", `none: held — ${why}`]);
  });
});
