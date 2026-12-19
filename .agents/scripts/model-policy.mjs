// Model names and provider options live in model-routing.json. Resolve a logical role
// before selecting an available instance. Parent launches are not child delegations.
import { readFileSync } from "node:fs";

export const policy = JSON.parse(
  readFileSync(new URL("../model-routing.json", import.meta.url), "utf8"),
);
export const defaultProfile = () => process.env.SIMLOCK_MODEL_PROFILE ?? policy.defaultProfile;

// why: a short catalog can omit even the parent. An exact lookup supplements only the
// models of the same instance; the last response owns availability and constraints.
export function catalog(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(raw)) return raw;
  const latest = raw.at(-1);
  if (
    !latest ||
    raw.some(
      (c) =>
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

export function resolveRole(profile, role, tierOverride) {
  const table = profileOf(profile);
  const tier = tierOverride ?? (Object.hasOwn(policy.roles, role) ? policy.roles[role] : role);
  if (!Object.hasOwn(policy.tiers, tier) || !Object.hasOwn(table, tier))
    throw new Error(`no ${profile} route for ${role}`);
  const modelKey = table[tier];
  const [driverKind, model, localModel = model] = policy.models[modelKey];
  const effort =
    (Object.hasOwn(policy.modelEfforts ?? {}, modelKey) ? policy.modelEfforts[modelKey] : null) ??
    (tierOverride ? policy.tiers[tier] : (policy.efforts[role] ?? policy.tiers[tier]));
  return { profile, tier, driverKind, model, localModel, effort };
}

export function select(route, caps, parent = false) {
  const { driverKind, model, effort } = route;
  const id = policy.adapters[driverKind].effortOption;
  const choices = caps.providers.filter((provider) => {
    if (provider.driverKind !== driverKind || provider.constraints.length) return false;
    const cross = provider.providerInstanceId !== caps.inheritedProviderInstanceId;
    if (!parent && (!provider.canRunChildTask || (cross && !provider.canRunCrossProviderChildTask)))
      return false;
    const entry = provider.models.find((item) => item.id === model);
    return entry?.options?.some((o) => o.id === id && o.values.includes(effort));
  });
  const selected =
    choices.find((p) => p.providerInstanceId === caps.inheritedProviderInstanceId) ??
    (choices.length === 1 ? choices[0] : null);
  if (!selected) unavailable(route, caps);
  return {
    driverKind,
    providerInstanceId: selected.providerInstanceId,
    model,
    options: { [id]: effort },
  };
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

function unavailable({ driverKind, model, effort }, caps) {
  const omitted = caps.providers.some(
    (p) =>
      p.driverKind === driverKind && p.omittedModels > 0 && !p.models.some((m) => m.id === model),
  );
  if (omitted)
    throw new Error(
      `short catalog: retry once with orchestrator_capabilities search=${model} on the same host`,
    );
  throw new Error(
    `check provider, constraints and catalog for ${model} at ${effort} before continuing`,
  );
}
