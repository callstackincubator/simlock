// Model names and provider options live in model-routing.json. A tier names a family: models in
// order of preference. A profile names the providers it may use. Resolving a role gives the
// family's candidates those providers allow; selecting picks the first one the catalog offers.
// Parent launches are not child delegations.
//
// A machine changes its choice without a commit in `.agents/model-routing.local.json`, which git
// ignores. It is read from this checkout, else from the main checkout of the clone, so every
// worktree on the machine shares it. `SIMLOCK_MODEL_LOCAL` names another file ("" for none).
//   profile   the default profile for new runs (after --route and SIMLOCK_MODEL_PROFILE)
//   routes   named single-provider profiles with an exact T3 instance and optional fallback
//   prefer    providers in the order to try them, ahead of the family's order
//   exclude   model keys or providers never to pick
//   approve   providers outside the profile the maintainer allows; tried after the profile's
//   models    entries added to or replacing the policy's models
//   families  family lists replacing the policy's
// `SIMLOCK_MODEL_POLICY` names another policy file (the tests' fixture).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const LOCAL = ".agents/model-routing.local.json";
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function localPath() {
  const named = process.env.SIMLOCK_MODEL_LOCAL;
  if (named !== undefined) return named === "" ? null : named;
  const root = fileURLToPath(new URL("../../", import.meta.url));
  if (existsSync(join(root, LOCAL))) return join(root, LOCAL);
  try {
    const common = execFileSync(
      "git",
      ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return join(dirname(common), LOCAL);
  } catch {
    return null;
  }
}

const list = (value, what) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new Error(`${LOCAL}: ${what} must be a list of names`);
  return value;
};

function pinnedProfiles(base, routes) {
  const profiles = { ...base.profiles };
  for (const [name, route] of Object.entries(routes)) {
    const source = base.profiles[route?.profile];
    if (
      !/^[a-z][a-z0-9-]*$/.test(name) ||
      Object.hasOwn(profiles, name) ||
      Object.hasOwn(base.aliases, name)
    )
      throw new Error("use a unique route name for " + name);
    if (
      source?.providers?.length !== 1 ||
      typeof route.instance !== "string" ||
      !route.instance.trim()
    )
      throw new Error("use a single-provider profile and exact instance for " + name);
    profiles[name] = { ...source, instance: route.instance, fallback: fallbackFor(name, routes) };
  }
  return profiles;
}

function fallbackFor(name, routes) {
  const { fallback } = routes[name];
  if (fallback !== undefined && (fallback === name || !Object.hasOwn(routes, fallback)))
    throw new Error("name another pinned route for fallback from " + name);
  return fallback;
}

function overlay(base, path) {
  if (!path || !existsSync(path)) return { ...base, local: null };
  const local = read(path);
  const known = ["profile", "prefer", "exclude", "approve", "models", "families", "routes"];
  const unknown = Object.keys(local).filter((key) => !known.includes(key));
  if (unknown.length)
    throw new Error(`${LOCAL}: unknown key ${unknown[0]}; use ${known.join(", ")}`);
  for (const key of ["prefer", "exclude", "approve"]) list(local[key], key);
  const profiles = pinnedProfiles(base, local.routes ?? {});
  return {
    ...base,
    profiles,
    models: { ...base.models, ...local.models },
    families: { ...base.families, ...local.families },
    local,
  };
}

export const policy = overlay(
  read(process.env.SIMLOCK_MODEL_POLICY ?? new URL("../model-routing.json", import.meta.url)),
  localPath(),
);
export const defaultProfile = () =>
  process.env.SIMLOCK_MODEL_PROFILE ?? policy.local?.profile ?? policy.defaultProfile;

// why: a short catalog can omit even the parent. An exact lookup supplements only the
// models of the same instance; the last response owns availability and constraints.
export function catalog(file) {
  const raw = read(file);
  if (!Array.isArray(raw)) return raw;
  const latest = raw.at(-1);
  if (
    !latest ||
    raw.some(
      (c) =>
        c.environmentId !== latest.environmentId ||
        c.parentThreadId !== latest.parentThreadId ||
        c.inheritedProviderInstanceId !== latest.inheritedProviderInstanceId,
    )
  )
    throw new Error("use catalogs from one thread and environment");
  const providers = latest.providers.map((p) => {
    const models = new Map();
    for (const result of raw) {
      const instance = result.providers.find(
        (other) =>
          other.driverKind === p.driverKind && other.providerInstanceId === p.providerInstanceId,
      );
      for (const entry of instance?.models ?? []) models.set(entry.id, entry);
    }
    return { ...p, models: [...models.values()] };
  });
  return { ...latest, providers };
}

export function profileOf(name) {
  const key = Object.hasOwn(policy.aliases, name) ? policy.aliases[name] : name;
  if (!Object.hasOwn(policy.profiles, key))
    throw new Error(`unknown profile ${name}; choose ${Object.keys(policy.profiles).join(", ")}`);
  return policy.profiles[key];
}

// why: a model that runs at fewer efforts takes the nearest one, the higher on a tie.
function fit(efforts, wanted) {
  if (!efforts?.length || efforts.includes(wanted)) return wanted;
  const at = EFFORTS.indexOf(wanted);
  return [...efforts].sort(
    (a, b) =>
      Math.abs(EFFORTS.indexOf(a) - at) - Math.abs(EFFORTS.indexOf(b) - at) ||
      EFFORTS.indexOf(b) - EFFORTS.indexOf(a),
  )[0];
}

function candidatesFor(table, tierName, effort) {
  const tier = policy.tiers[tierName];
  const local = policy.local ?? {};
  const allowed = table.tiers?.[tierName] ?? table.providers;
  const approved = table.instance
    ? []
    : list(local.approve, "approve").filter((p) => !allowed.includes(p));
  const order = [...list(local.prefer, "prefer"), ...allowed];
  const exclude = list(local.exclude, "exclude");
  const family = policy.families[tier.family];
  if (!family) throw new Error(`tier ${tierName} names no family ${tier.family}`);
  const rank = (driverKind) => {
    const i = order.indexOf(driverKind);
    return i === -1 ? order.length : i;
  };
  const all = family.map((key, index) => {
    const model = policy.models[key];
    if (!model) throw new Error(`family ${tier.family} names no model ${key}`);
    return {
      key,
      index,
      driverKind: model.adapter,
      model: model.id,
      localModel: model.local ?? model.id,
      effort: fit(model.efforts, effort),
    };
  });
  const usable = all.filter((c) => !exclude.includes(c.key) && !exclude.includes(c.driverKind));
  const byPreference = (a, b) =>
    (local.prefer ? rank(a.driverKind) - rank(b.driverKind) : 0) || a.index - b.index;
  const own = usable.filter((c) => allowed.includes(c.driverKind)).sort(byPreference);
  const extra = usable
    .filter((c) => approved.includes(c.driverKind))
    .map((c) => ({ ...c, approved: true }));
  return {
    candidates: [...own, ...extra],
    outside: all.filter((c) => !allowed.includes(c.driverKind)),
  };
}

export function resolveRole(profile, role, tierOverride) {
  const table = profileOf(profile);
  const tier = tierOverride ?? (Object.hasOwn(policy.roles, role) ? policy.roles[role] : role);
  if (!Object.hasOwn(policy.tiers, tier)) throw new Error(`no ${profile} route for ${role}`);
  const effort = tierOverride
    ? policy.tiers[tier].effort
    : (policy.efforts[role] ?? policy.tiers[tier].effort);
  let { candidates, outside } = candidatesFor(table, tier, effort);
  const distinct = policy.tiers[tier].distinctFrom;
  if (distinct) {
    // why: independent checks run on another provider than the work when the profile has one.
    const other = candidatesFor(table, distinct, effort).candidates[0]?.driverKind;
    candidates = [
      ...candidates.filter((c) => c.driverKind !== other),
      ...candidates.filter((c) => c.driverKind === other),
    ];
  }
  if (!candidates.length) throw new Error(`no ${profile} route for ${role}${hint(outside)}`);
  const [first] = candidates;
  return {
    profile,
    tier,
    instance: table.instance,
    ...strip(first),
    candidates: candidates.map(strip),
    outside,
  };
}

const strip = ({ driverKind, model, localModel, effort, approved }) => ({
  driverKind,
  model,
  localModel,
  effort,
  ...(approved && { approved }),
});

function offers(provider, candidate, caps, parent) {
  const id = policy.adapters[candidate.driverKind].effortOption;
  if (provider.driverKind !== candidate.driverKind || provider.constraints.length) return false;
  const cross = provider.providerInstanceId !== caps.inheritedProviderInstanceId;
  if (!parent && (!provider.canRunChildTask || (cross && !provider.canRunCrossProviderChildTask)))
    return false;
  const entry = provider.models.find((item) => item.id === candidate.model);
  return entry?.options?.some((o) => o.id === id && o.values.includes(candidate.effort)) ?? false;
}

export function select(route, caps, parent = false) {
  for (const candidate of route.candidates ?? [route]) {
    const choices = caps.providers.filter(
      (p) =>
        (!route.instance || p.providerInstanceId === route.instance) &&
        offers(p, candidate, caps, parent),
    );
    const selected =
      choices.find((p) => p.providerInstanceId === caps.inheritedProviderInstanceId) ??
      (choices.length === 1 ? choices[0] : null);
    if (!selected) continue;
    const { driverKind, model, effort } = candidate;
    return {
      driverKind,
      providerInstanceId: selected.providerInstanceId,
      model,
      options: { [policy.adapters[driverKind].effortOption]: effort },
    };
  }
  if (route.instance)
    throw new Error("required provider instance unavailable or incompatible: " + route.instance);
  unavailable(route, caps, parent);
}

export function matchesExecutedModel(target, executedModel) {
  const adapter = policy.adapters[target.driverKind];
  if (executedModel == null) return adapter?.executionIdentityOptional === true;
  if (executedModel === target.model) return true;
  if (adapter?.executedModelIncludesEffort !== true) return false;
  const effort = target.options?.[adapter.effortOption];
  return (
    typeof effort === "string" && effort.length > 0 && executedModel === `${target.model}-${effort}`
  );
}

const hint = (outside) => {
  const providers = [...new Set(outside.map((c) => c.driverKind))];
  return providers.length
    ? `; with the maintainer's approval add "approve": ["${providers[0]}"] to ${LOCAL}`
    : "";
};

function unavailable(route, caps, parent) {
  const candidates = route.candidates ?? [route];
  const short = candidates.find((c) =>
    caps.providers.some(
      (p) =>
        p.driverKind === c.driverKind &&
        p.omittedModels > 0 &&
        !p.models.some((m) => m.id === c.model),
    ),
  );
  if (short)
    throw new Error(
      `short catalog: retry once with orchestrator_capabilities search=${short.model} on the same host`,
    );
  const names = candidates.map((c) => `${c.model} at ${c.effort}`).join(", ");
  const offered = (route.outside ?? []).filter((c) =>
    caps.providers.some((p) => offers(p, c, caps, parent)),
  );
  throw new Error(
    `check provider, constraints and catalog for ${names} before continuing${hint(offered)}`,
  );
}
