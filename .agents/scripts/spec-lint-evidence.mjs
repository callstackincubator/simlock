// The evidence checks of `spec-lint.mjs --feature`: what the feature template asks a writer to
// show in the body, so a checker need not find it missing. The header of spec-lint.mjs lists
// them. `evidenceFindings(parsed)` answers `{ level, section, text }` per finding.
//
// They run only on a body written from the template that asks for the evidence: one whose
// Behaviours header has the `Seam (reached: n/n)` cell, or whose Stored state header has one of
// the two upgrade columns. Any other feature body gets one note and none of these lines, so a
// feature planned from the older template is not sent back.
import { bullets, designRows, prose, section, tables } from "./spec-body.mjs";
import { isNone } from "./spec-lint-text.mjs";

const UPGRADE_COLUMNS = [
  "Written by the old version, or under the old default",
  "Absent or pruned",
];
const REACHED = /\breached:\s*(\d+)\s*\/\s*(\d+)/;
const SEARCH = /^(.+)\s(?:→|->)\s*(\d+) hits?(?::\s*(\d+) rows?,\s*(\d+) unaffected)?$/;
// why: "emulator" is also the device, so it counts as the tool only inside a code span.
const TOOL = /\b(simctl|adb|avdmanager|docker|devicectl|xcrun)\b|`[^`]*\b(emulator)\b[^`]*`/;
const PREDATES =
  "written from the feature template before its evidence checks (reached counts, row ids under Completion conditions, searches that account for their hits, the two upgrade columns of Stored state); none of them ran";

function idTable(parsed, name) {
  const s = section(parsed, name, 2);
  const table = s === undefined ? undefined : tables(s.lines).find((t) => t.header[0] === "Id");
  if (table === undefined) return null;
  const at = (start) => table.header.findIndex((h) => h.startsWith(start));
  return { ...table, at };
}

function asksForEvidence(parsed) {
  const seam = idTable(parsed, "Behaviours")?.header.find((h) => h.startsWith("Seam")) ?? "";
  const stored = idTable(parsed, "Stored state")?.header ?? [];
  return /reached/i.test(seam) || UPGRADE_COLUMNS.some((c) => stored.includes(c));
}

function reached(parsed) {
  const table = idTable(parsed, "Behaviours");
  if (table === null) return [];
  const out = [];
  for (const row of table.rows) {
    const m = REACHED.exec(row[table.at("Seam")] ?? "");
    if (m === null) {
      out.push(
        `${row[0]}'s Seam holds no \`reached: <n>/<n>\`; run a throwaway test that brings the system to each case's starting state, and write how many it reached`,
      );
    } else if (m[1] !== m[2] || m[2] === "0") {
      out.push(
        `${row[0]}'s Seam says \`reached: ${m[1]}/${m[2]}\`; reach the other cases, give the row another seam, or make the helper a row`,
      );
    }
    if (!/\btoday:\s*\S/.test(row[table.at("Cases")] ?? "")) {
      out.push(
        `${row[0]}'s Cases hold no \`today: <result>\`; write what today's code answers for each case`,
      );
    }
  }
  return out.map((text) => ({ level: "B", section: "Behaviours", text }));
}

function conditions(parsed) {
  const s = section(parsed, "Completion conditions", 2);
  if (s === undefined) return [];
  const known = new Set(designRows(parsed).map((r) => r.id));
  const out = [];
  for (const line of bullets(s.lines).filter((b) => b !== "...")) {
    const ids = line.match(/\b[BSIX]\d+\b/g) ?? [];
    const unknown = ids.find((id) => !known.has(id));
    if (ids.length === 0) {
      out.push(
        `"${line}" names no design row; add the id of each row that delivers it, as in \`(B3, S1)\``,
      );
    } else if (unknown !== undefined) {
      out.push(`"${line}" names ${unknown}, which is no row of the design; fix the id`);
    }
  }
  return out.map((text) => ({ level: "B", section: "Completion conditions", text }));
}

function splitOutsideCode(line) {
  return line.split(/(`[^`]*`)/).reduce(
    (parts, piece) => {
      if (piece.startsWith("`")) parts[parts.length - 1] += piece;
      else {
        const [head, ...rest] = piece.split(";");
        parts[parts.length - 1] += head;
        parts.push(...rest);
      }
      return parts;
    },
    [""],
  );
}

// why: a search sits on the `Searches:` line, several split by `;`, or in a bullet below it.
function searches(s) {
  const lines = prose(s.lines);
  const at = lines.findIndex((l) => l.trim().startsWith("Searches:"));
  if (at === -1) return null;
  let inline = lines[at].trim().replace(/^Searches:\s*/, "");
  let next = at + 1;
  while (next < lines.length && lines[next].trim() !== "" && !/^\s*([-*] |\|)/.test(lines[next])) {
    inline += ` ${lines[next].trim()}`;
    next += 1;
  }
  const table = lines.findIndex((l, i) => i >= next && /^\s*\|/.test(l));
  const below = bullets(lines.slice(next, table === -1 ? lines.length : table));
  return [...splitOutsideCode(inline), ...below]
    .map((entry) => entry.trim().replace(/[.;]$/, ""))
    .filter((entry) => entry !== "");
}

function searchFault(entry) {
  const m = SEARCH.exec(entry);
  const short = entry.length > 60 ? `${entry.slice(0, 60)}…` : entry;
  if (m === null || (m[3] === undefined && m[2] !== "0")) {
    return `the search "${short}" is not written \`<pattern> → <n> hits: <k> rows, <m> unaffected\`; account for every hit`;
  }
  if (m[3] !== undefined && Number(m[3]) + Number(m[4]) !== Number(m[2])) {
    return `the search "${m[1].trim()}" has ${m[2]} hits but ${m[3]} rows and ${m[4]} unaffected; account for every hit`;
  }
  return null;
}

function accounted(parsed) {
  const s = section(parsed, "Existing code", 2);
  const entries = s === undefined ? null : searches(s);
  if (entries === null) return [];
  const faults =
    entries.length === 0
      ? [
          "the `Searches:` line names no search; write each as `<pattern> → <n> hits: <k> rows, <m> unaffected`",
        ]
      : entries.map(searchFault).filter((f) => f !== null);
  return faults.map((text) => ({ level: "B", section: "Existing code", text }));
}

function upgrades(parsed) {
  const s = section(parsed, "Stored state", 2);
  const table = idTable(parsed, "Stored state");
  if (s === undefined || table === null || isNone(s)) return [];
  const out = [];
  for (const column of UPGRADE_COLUMNS) {
    const at = table.header.indexOf(column);
    if (at === -1) {
      out.push(`no \`${column}\` column; add it from the feature template`);
      continue;
    }
    for (const row of table.rows.filter((r) => /^(\.\.\.)?$/.test(r[at] ?? ""))) {
      out.push(
        `${row[0]}'s "${column}" cell is empty; say what the feature does with it, or write \`—\``,
      );
    }
  }
  return out.map((text) => ({ level: "B", section: "Stored state", text }));
}

function toolRuns(parsed) {
  const out = [];
  for (const name of ["Behaviours", "Interfaces"]) {
    for (const row of idTable(parsed, name)?.rows ?? []) {
      const cells = row.join(" | ");
      const m = TOOL.exec(cells);
      if (m === null || /\bran:/.test(cells)) continue;
      out.push({
        level: "N",
        section: name,
        text: `${row[0]} names \`${m[1] ?? m[2]}\` and cites no run; when the row prints or parses its output, add \`ran: <command> → <the line it printed>\``,
      });
    }
  }
  return out;
}

export function evidenceFindings(parsed) {
  if (!asksForEvidence(parsed)) return [{ level: "N", section: "body", text: PREDATES }];
  return [reached, conditions, accounted, upgrades, toolRuns].flatMap((check) => check(parsed));
}
