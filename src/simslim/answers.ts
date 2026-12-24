/** why: ADR 0133 §1: every answer of simslim is read here and nowhere else, and one of another shape reads as no answer, never as an empty list. */

/** why: the one version Simlock ships and was tested with (ADR 0133 §3); `scripts/check-packed-simslim.mjs` holds the packed program to it. */
export const SIMSLIM_VERSION = "0.18.0-simlock.1";

export interface SlimCategory {
  readonly name: string;
  readonly labels: readonly string[];
  /** why: the services of the category simslim manages and never turns off. */
  readonly alwaysOn: readonly string[];
}

export interface SlimFeature {
  readonly name: string;
  readonly labels: readonly string[];
}

export type VerifyAnswer =
  | { readonly kind: "matches" }
  | {
      readonly kind: "differs";
      /** why: services that should be off and run. */
      readonly stillOn: readonly string[];
      /** why: services that should run and are off. */
      readonly wronglyOff: readonly string[];
    };

export function readVersion(stdout: string): string | undefined {
  return /^simslim (\S+)$/.exec(stdout.trim())?.[1];
}

export function readCategories(stdout: string): readonly SlimCategory[] | undefined {
  return readList(stdout, (entry) => {
    const { alwaysEnabled = [], id, labels } = entry;
    if (!isName(id) || !isNames(labels) || !Array.isArray(alwaysEnabled)) return undefined;
    const alwaysOn = alwaysEnabled.map((service: unknown) =>
      isRecord(service) ? service["label"] : undefined,
    );
    return isNames(alwaysOn) ? { alwaysOn, labels, name: id } : undefined;
  });
}

export function readFeatures(stdout: string): readonly SlimFeature[] | undefined {
  return readList(stdout, ({ id, labels }) =>
    isName(id) && isNames(labels) ? { labels, name: id } : undefined,
  );
}

/** why: `verify` exits 1 both when the simulator differs and when it could not look, and only the first prints JSON, so the exit code decides nothing alone. */
export function readVerify(code: number | null, stdout: string): VerifyAnswer | undefined {
  const answer = parsed(stdout);
  if (!isRecord(answer)) return undefined;
  const { extra = [], missing = [], ok } = answer;
  if (!isNames(extra) || !isNames(missing)) return undefined;
  if (code === 0 && ok === true) return { kind: "matches" };
  return code === 1 && ok === false && extra.length + missing.length > 0
    ? { kind: "differs", stillOn: missing, wronglyOff: extra }
    : undefined;
}

function readList<Entry>(
  stdout: string,
  read: (entry: Readonly<Record<string, unknown>>) => Entry | undefined,
): readonly Entry[] | undefined {
  const list = parsed(stdout);
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const entries = list.map((entry: unknown) => (isRecord(entry) ? read(entry) : undefined));
  return entries.every((entry) => entry !== undefined) ? entries : undefined;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isNames(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isName);
}
