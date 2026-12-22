import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(readFileSync(join(ROOT, ".agents/model-routing.json"), "utf8")) as {
  adapters: Record<string, unknown>;
  models: Record<string, { adapter: string; id: string }>;
  families: Record<string, string[]>;
  tiers: Record<string, { family: string; distinctFrom?: string }>;
  profiles: Record<string, { providers: string[]; tiers?: Record<string, string[]> }>;
  roles: Record<string, string>;
};

// why: the unit lane routes on a fixture (src/test-support/model-policy-env.ts), so this is the
// one check of the live file: a model swap that leaves a profile without a candidate fails here.
describe(".agents/model-routing.json", () => {
  it("names a known adapter for every model and a known model in every family", () => {
    for (const [key, model] of Object.entries(policy.models))
      expect(Object.keys(policy.adapters), key).toContain(model.adapter);
    for (const [name, family] of Object.entries(policy.families))
      for (const key of family) expect(Object.keys(policy.models), name).toContain(key);
    for (const [name, tier] of Object.entries(policy.tiers)) {
      expect(Object.keys(policy.families), name).toContain(tier.family);
      if (tier.distinctFrom) expect(Object.keys(policy.tiers), name).toContain(tier.distinctFrom);
    }
    for (const tier of Object.values(policy.roles))
      expect(Object.keys(policy.tiers)).toContain(tier);
  });

  it("reserves advanced spec checks for explicit escalation", () => {
    const run = (scope: string, ...flags: string[]) => {
      const result = spawnSync(
        process.execPath,
        [".agents/scripts/assignment.mjs", "spec-checker", "--route", "balanced", ...flags],
        {
          cwd: ROOT,
          input: `issue: 7\nscope: ${scope}\n`,
          encoding: "utf8",
          env: { ...process.env, SIMLOCK_MODEL_POLICY: join(ROOT, ".agents/model-routing.json") },
        },
      );
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout).tier;
    };
    for (const scope of ["design all", "tasks", "recheck"]) expect(run(scope)).toBe("standard");
    expect(run("design all", "--high")).toBe("advanced");
  });

  it("resolves every role of every profile to a model of the profile's providers", () => {
    const { SIMLOCK_MODEL_POLICY: _, ...env } = process.env;
    const script = `
      import { policy, resolveRole } from "./.agents/scripts/model-policy.mjs";
      const out = {};
      for (const profile of Object.keys(policy.profiles))
        for (const role of Object.keys(policy.roles))
          out[profile + " " + role] = resolveRole(profile, role).driverKind;
      console.log(JSON.stringify(out));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...env, SIMLOCK_MODEL_LOCAL: "" },
    });
    expect(run.stderr).toBe("");
    for (const [key, driverKind] of Object.entries(
      JSON.parse(run.stdout) as Record<string, string>,
    )) {
      const profile = policy.profiles[key.split(" ")[0]!]!;
      expect(profile.providers, key).toContain(driverKind);
    }
  });
});
