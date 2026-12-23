import { type SlimCategory, SIMSLIM_VERSION, type SlimFeature } from "./answers.js";

export interface SimslimSettings {
  readonly except?: readonly string[] | undefined;
  readonly keep?: readonly string[] | undefined;
  readonly exclude?: readonly string[] | undefined;
}

export interface SimslimWarning {
  readonly code: "simslim-unavailable" | "slim-exclude-overruled" | "slim-except-unknown";
  readonly message: string;
}

export interface SlimPlan {
  /** why: `--except` and `--keep`, the same for `on` and `verify`; an empty list is left out. */
  readonly args: readonly string[];
  /** why: the names of `ios.slim.exclude` Simlock itself turns off, those simslim does not manage. */
  readonly exclude: readonly string[];
  /** why: the services the lease asked to keep on, by `--except` or `--needs`. */
  readonly askedFor: ReadonlySet<string>;
  /** why: whether the lease asked for a service this worker turns off, so its boot fails when that is not proven on. */
  readonly strict: boolean;
  readonly turnsNothingOff: boolean;
  /** why: said in the log when the worker's own settings leave nothing to turn off, not when one lease does. */
  readonly nothingOffDetail: string | undefined;
}

/** why: simslim's lists against the worker's `ios.slim`: a category left on wins over a slimmed one that shares a service, as in simslim itself. */
export class SlimLists {
  readonly #except: readonly string[];
  readonly #exclude: readonly string[];
  readonly #features: ReadonlyMap<string, readonly string[]>;
  readonly #keep: readonly string[];
  /** why: no feature of `--needs` has a service simslim does not manage, so a need never meets one of these. */
  readonly #ownExclude: readonly string[];
  readonly #unknownExcept: readonly string[];
  readonly managed: ReadonlySet<string>;

  constructor(
    readonly categories: readonly SlimCategory[],
    features: readonly SlimFeature[],
    settings: SimslimSettings,
  ) {
    const known = new Set(categories.map((category) => category.name));
    const except = [...new Set(settings.except ?? [])];
    this.#except = except.filter((name) => known.has(name));
    this.#unknownExcept = except.filter((name) => !known.has(name));
    this.#exclude = [...new Set(settings.exclude ?? [])];
    this.#features = new Map(features.map((feature) => [feature.name, feature.labels]));
    this.#keep = settings.keep ?? [];
    this.managed = new Set(
      categories.flatMap((category) => [...category.labels, ...category.alwaysOn]),
    );
    this.#ownExclude = this.#exclude.filter((name) => !this.managed.has(name));
  }

  slimCategories(except: readonly string[]): readonly string[] {
    return this.categories
      .map((category) => category.name)
      .filter((name) => !this.#except.includes(name) && !except.includes(name));
  }

  turnsOff(needs: readonly string[]): boolean {
    const off = this.#off([], []);
    return this.#labelsOf(needs).some((label) => off.has(label));
  }

  planFor(except: readonly string[], needs: readonly string[]): SlimPlan {
    const needed = this.#labelsOf(needs);
    const left = [...new Set([...this.#except, ...except])];
    const keep = [...new Set([...this.#keep, ...needed])].sort();
    return {
      args: [
        ...(left.length === 0 ? [] : ["--except", left.join(",")]),
        ...(keep.length === 0 ? [] : ["--keep", keep.join(",")]),
      ],
      askedFor: new Set([
        ...needed,
        ...this.categories
          .filter((category) => except.includes(category.name))
          .flatMap((category) => [...category.labels, ...category.alwaysOn]),
      ]),
      exclude: this.#ownExclude,
      nothingOffDetail:
        this.slimCategories([]).length === 0
          ? "ios.slim.except leaves every slim category on"
          : undefined,
      strict: except.length > 0 || this.turnsOff(needs),
      turnsNothingOff: this.#off(except, needed).size === 0,
    };
  }

  warnings(): readonly SimslimWarning[] {
    const off = this.#off([], []);
    const overruled = this.#exclude.filter((name) => !off.has(name));
    return [
      ...(overruled.length === 0
        ? []
        : [
            {
              code: "slim-exclude-overruled" as const,
              message:
                `ios.slim.exclude does not turn off ${overruled.join(", ")}: simslim ${SIMSLIM_VERSION} keeps ` +
                `${overruled.length === 1 ? "it" : "them"} on. Take ${overruled.length === 1 ? "it" : "them"} out of ios.slim.exclude.`,
            },
          ]),
      ...(this.#unknownExcept.length === 0
        ? []
        : [
            {
              code: "slim-except-unknown" as const,
              message:
                `ios.slim.except names ${this.#unknownExcept.join(", ")}, which simslim ${SIMSLIM_VERSION} does not know, ` +
                `so ${this.#unknownExcept.length === 1 ? "it is" : "they are"} ignored. ` +
                `Its categories are ${this.categories.map((category) => category.name).join(", ")}.`,
            },
          ]),
    ];
  }

  /** why: every service off after the boot. */
  #off(except: readonly string[], needed: readonly string[]): ReadonlySet<string> {
    const slimmed = this.slimCategories(except);
    const on = new Set([
      ...this.categories
        .filter((category) => !slimmed.includes(category.name))
        .flatMap((category) => category.labels),
      ...this.#keep,
      ...needed,
    ]);
    return new Set([
      ...this.categories.flatMap((category) => category.labels).filter((label) => !on.has(label)),
      ...this.#ownExclude,
    ]);
  }

  #labelsOf(needs: readonly string[]): readonly string[] {
    return [...new Set(needs.flatMap((name) => this.#features.get(name) ?? []))];
  }
}
