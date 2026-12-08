import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TASK_H2 = ["Scope", "Technical spec", "Done when", "Out of scope", "Depends on"];
export const TASK_H3 = [
  "Rows",
  "Facts",
  "Modules touched",
  "Rules in play",
  "Retired words",
  "Tests",
];
export const OPTIONAL = new Set(["Retired words"]);
const BUSINESS_H2 = [
  "Problem",
  "Who it is for",
  "Outcome",
  "How it works for the user",
  "Examples",
  "What could go wrong",
  "Words used",
  "Non-goals",
  "Completion conditions",
  "Open questions",
  "Decisions",
];
export const DESIGN = [
  ["Behaviours", "B"],
  ["Stored state", "S"],
  ["Interfaces", "I"],
  ["Existing code", "X"],
];
export const FEATURE_H2 = [...BUSINESS_H2, ...DESIGN.map(([name]) => name), "Tasks"];
export const SCHEMA_STEP = /^([\w-]+) \+(\d+)$/;
export const REFACTOR_H2 = ["Why", "Target shape", "Out of bounds", "Done when"];
export const CANNOT_SPLIT =
  /\b(cannot|can't|can not|does not|doesn't|won't) split\b|\bone task, not\b|\bkept? (it )?whole\b/i;
export const HARDWARE = /slow lane|real (simulator|emulator|device|iPhone|phone)|on a Mac with/i;
export const SLOW_TEST = /e2e\/slow-[\w-]+\.test\.ts/g;
const EXTENSIONS =
  "ts|tsx|js|mjs|cjs|json|jsonc|md|mdx|yml|yaml|sh|swift|kt|kts|java|toml|txt|html|css|plist|py|xml|gradle";
export const PATH_LINE = new RegExp(
  `^(v\\d[\\w.-]*:)?([\\w@./-]*[\\w@-]\\.(?:${EXTENSIONS})):(\\d+)(?:-(\\d+))?$`,
);
export const PLAIN_PATH_LINE = new RegExp(
  `(?<![\\w/.@-])((?:[\\w@.-]+/)+[\\w@.-]+\\.(?:${EXTENSIONS})):(\\d+)(?:-(\\d+))?`,
  "g",
);
export const DOC_PATH = /\.(md|mdx)\b/;
export const CODE_PATH = new RegExp(`\\.(?!md\\b|mdx\\b)(?:${EXTENSIONS})\\b`);
// why: every task adds a line to these, so sharing one orders nothing (ADR-free registries and
// the module manuals).
export const REGISTRY =
  /(^|\/)(src\/contract\/protocol(?:\/protocol)?\.ts|windows-skipped\.ts|index\.ts|AGENTS\.md)$/;
export const BUMP = /bumps the protocol by one/i;
export const BECAUSE = /\bbecause:\s*\S/;
