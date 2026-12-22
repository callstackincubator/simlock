// The paths a change may not touch without a person reading it: the surface files
// docs-surface-check.mjs lists (the command tree, the config, the error table, the MCP tools, the
// HTTP sources, the client exports, the event map), the wire protocol's version and the ADRs. The
// fast track holds a PR that touches the protocol version or an ADR (delivery rule 17), and a
// refactor that touches any of them is not a refactor (delivery rule 18). `surfaceHits(paths)` is
// one `{ what, path }` per kind hit.
export const SURFACE_PATHS = [
  [
    "a surface file",
    /^(?:src\/(?:cli\/tree|core\/config\/config(?:-(?:types|defaults|validators|role-checks|helpers|alerts))?|contract\/errors\/errors|mcp\/(?:server|contracts)|(?:client|admin)\/index|bus\/index)|packages\/e2e\/src\/index)\.ts$/,
  ],
  ["a surface file", /^src\/http\/(?!.*\.test\.ts$)[^/]+\.ts$/],
  ["the protocol version", /^src\/contract\/protocol(?:\/protocol)?\.ts$/],
  ["an ADR", /^docs\/internal\/adr\//],
];

export function surfaceHits(paths) {
  const hits = [];
  for (const [what, pattern] of SURFACE_PATHS) {
    const path = paths.find((p) => pattern.test(p));
    if (path !== undefined) hits.push({ what, path });
  }
  return hits;
}

// why: a test proves the code it sits beside or drives, and a doc describes it; a fix that
// changes them in another component still changes one component's behaviour.
const NOT_SOURCE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.mdx?$|^(?:docs|e2e)\//;
const NESTED = new Set(["src", "packages", "vendor"]);

function componentOf(path) {
  const parts = path.split("/");
  if (parts.length === 1) return "the root";
  return NESTED.has(parts[0]) && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

export function sourceComponents(files) {
  return [...new Set(files.filter((f) => !NOT_SOURCE.test(f)).map(componentOf))].sort();
}

export function documentationPage(path) {
  return (
    /^(?:docs\/|website\/src\/content\/docs\/).+\.mdx?$/.test(path) &&
    !/^(?:docs\/internal\/(?:adr|agent-rules|templates)\/)|(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(
      path,
    )
  );
}
