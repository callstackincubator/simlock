import { dirname } from "node:path";

import type { Filesystem } from "../ports/filesystem/index.js";

/**
 * why: launchd_sim reads a simulator's `disabled.plist` at boot, a flat XML property list mapping a
 * launchd label to `<true/>` (off) or `<false/>` (on). It is tiny and flat, so it is read and
 * written here rather than through a plist library.
 */
const ENTRY_PATTERN = /<key>([^<]*)<\/key>\s*<(true|false)\s*\/>/g;
const DICT_PATTERN = /<plist[^>]*>\s*<dict\s*(?:\/>|>([\s\S]*)<\/dict>)\s*<\/plist>/;

/** why: ADR 0133 §5: the entries simslim does not manage are Simlock's to set: off for a name in `off`, and back on for any other that is off; iOS's own "on" entries stay. */
export async function setUnmanagedServices(
  filesystem: Filesystem,
  file: string,
  off: readonly string[],
  managed: ReadonlySet<string>,
): Promise<void> {
  const before = await readEntries(filesystem, file);
  const after = new Map(before);
  for (const [label, disabled] of before) {
    if (disabled && !managed.has(label)) after.set(label, false);
  }
  for (const label of off) after.set(label, true);
  if (sameEntries(before, after)) return;
  await filesystem.mkdirp(dirname(file), { mode: 0o700 });
  await filesystem.writeFileAtomic(file, renderSettings(after), { mode: 0o644 });
}

async function readEntries(
  filesystem: Filesystem,
  file: string,
): Promise<ReadonlyMap<string, boolean>> {
  if (!(await filesystem.exists(file))) return new Map();
  const entries = parseSettings(await filesystem.readFile(file));
  if (entries === undefined) throw new Error("the existing file is not a property list dictionary");
  return entries;
}

export function parseSettings(text: string): Map<string, boolean> | undefined {
  const body = DICT_PATTERN.exec(text);
  if (body === null) return undefined;
  const inner = body[1] ?? "";
  if (inner.replace(ENTRY_PATTERN, "").trim() !== "") return undefined;
  const entries = new Map<string, boolean>();
  for (const match of inner.matchAll(ENTRY_PATTERN)) {
    entries.set(unescapeXml(match[1] ?? ""), match[2] === "true");
  }
  return entries;
}

export function renderSettings(entries: ReadonlyMap<string, boolean>): string {
  const lines = [...entries].map(
    ([label, disabled]) => `\t<key>${escapeXml(label)}</key>\n\t<${String(disabled)}/>`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    ...lines,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function sameEntries(a: ReadonlyMap<string, boolean>, b: ReadonlyMap<string, boolean>): boolean {
  return a.size === b.size && [...a].every(([label, disabled]) => b.get(label) === disabled);
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unescapeXml(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
