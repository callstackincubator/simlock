import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

  it("discovers the local or linked spare from its own opt-in, never an attended grant, copied result or stale designation", () => {
    const daily = machine("daily");
    const spare = machine("lab", {}, { cpuUsedPercent: 1 });
    const home = mkdtempSync(join(tmpdir(), "picker-"));
    const folder = join(home, ".config", "simlock");
    const marker = join(folder, "device-host");
    mkdirSync(folder, { recursive: true });
    const invoke = (args: string[], machines: Partial<Machine>[] = [], host = "") => {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], {
        input: JSON.stringify({ machines }),
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          SIMLOCK_DEVICE_HOST: host,
          SIMLOCK_ATTENDED_DEVICE_RUN: "1",
        },
      });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const local = ["--local", spare.environmentId];
    const choose = (probe: Machine["hostProbe"], changes: Partial<Machine> = {}) =>
      invoke(
        ["--hardware", "--local", daily.environmentId],
        [daily, { ...spare, ...(probe && { hostProbe: probe }), ...changes }],
      );
    try {
      writeFileSync(marker, "spare\n");
      expect(invoke(local, [daily, spare])).toContain("start 1: daily");
      expect(invoke([...local, "--hardware"], [daily, spare])).toContain("start 1: lab");
      const linked = spawnSync(
        process.execPath,
        ["--input-type=module", "-", spare.environmentId, spare.projectId!],
        {
          input: readFileSync(join(dirname(SCRIPT), "device-host.mjs")),
          encoding: "utf8",
          cwd: home,
          env: { ...process.env, HOME: home, SIMLOCK_DEVICE_HOST: "" },
        },
      );
      expect(linked.status, linked.stderr).toBe(0);
      const probe = JSON.parse(linked.stdout);
      expect(probe.eligible).toBe(true);
      expect(invoke([...local, "--hardware"], [spare], "daily")).toContain("0 of 1");
      rmSync(marker);
      expect(invoke(["--local", daily.environmentId], [daily, spare])).toContain("start 1: daily");
      expect(invoke([...local, "--hardware"], [{ ...spare, hostProbe: probe }])).toContain(
        "0 of 1",
      );
      expect(choose(undefined)).toContain("probe: env-lab project-lab");
      expect(choose(probe)).toContain("start 1: lab");
      const unavailable = {
        environmentId: "env-unknown",
        projectId: "p",
        reachable: true,
        deliveries: 0,
        label: "unknown",
      };
      expect(
        invoke(
          ["--hardware", "--local", daily.environmentId],
          [
            unavailable,
            daily,
            { ...spare, hostProbe: { ...probe, checkedAt: Date.now() + 30000 } },
          ],
        ),
      ).toContain("start 1: lab");
      expect(choose(probe, { reachable: false })).toContain("0 of 1");
      expect(choose(probe, { deliveries: 2 })).toContain("0 of 1");
      for (const bad of [
        { eligible: false },
        { environmentId: "env-other" },
        { projectId: "other" },
        { checkedAt: 0 },
      ])
        expect(choose({ ...probe, ...bad })).toContain("0 of 1");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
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
