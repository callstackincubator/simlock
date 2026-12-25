type Environment = Readonly<Record<string, string | undefined>>;

function without(env: Environment, name: string): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== name));
}

/** why: ADR 0147 §5: `npm run` hands its settings over under names of its own, and the library and Node read others. As in npm, a setting wins over the variable of the environment, and `https-proxy` over `proxy`. npm sets an empty one for a setting nobody made. */
export function checkEnvironment(given: Environment): Record<string, string | undefined> {
  const setting = (name: string): string | undefined => given[`npm_config_${name}`] || undefined;
  const renamed: readonly (readonly [string, string | undefined])[] = [
    ["https_proxy", setting("https_proxy") ?? setting("proxy")],
    // why: npm joins the entries of a `noproxy[]` list with blank lines, and the library splits at commas only.
    [
      "no_proxy",
      setting("noproxy")
        ?.split(/[\s,]+/)
        .filter(Boolean)
        .join(","),
    ],
    ["NODE_EXTRA_CA_CERTS", setting("cafile")],
  ];
  let env: Record<string, string | undefined> = { ...given };
  for (const [name, value] of renamed) {
    // why: the library reads these names in any case and takes the last one it meets.
    if (value !== undefined) env = { ...without(env, name.toLowerCase()), [name]: value };
  }
  return env;
}
