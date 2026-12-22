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
  availability?: string;
  deliveryLimit?: number;
  hostProbe?: { environmentId: string; projectId: string; checkedAt: number; eligible: boolean };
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
  it("fills each agreed limit and only replaces a released slot on its machine", () => {
    const lab = machine("lab", { deliveryLimit: 3, deliveries: 2 });
    const daily = machine("daily", { deliveryLimit: 1, deliveries: 1 });
    const pool = [daily, lab];
    expect(pick(pool, 3).lines.slice(0, 2)).toEqual([
      "pick-machine: 1 of 3 can start",
      "start 1: lab env-lab project-lab",
    ]);
    lab.deliveries++;
    expect(pick(pool, 1).lines[0]).toBe("pick-machine: 0 of 1 can start");
    daily.deliveries--;
    expect(pick(pool, 1).lines[1]).toBe("start 1: daily env-daily project-daily");
    daily.deliveryLimit = 0;
    expect(pick(pool, 1).lines[0]).toBe("pick-machine: 0 of 1 can start");
    daily.deliveryLimit = 1.5;
    expect(pick(pool, 1).status).toBe(2);
  });

  it("keeps draining and reserved machines out of new assignments", () => {
    const pool = ["reserved", "draining", "available"].map((availability) =>
      machine(availability, { availability }),
    );
    expect(pick(pool, 1).lines).toContain("start 1: available env-available project-available");
    expect(pick(pool.slice(0, 2), 1).lines[0]).toBe("pick-machine: 0 of 1 can start");
  });
});
