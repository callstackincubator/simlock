import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as client from "../client/index.js";
import type { SimlockClient } from "../client/index.js";
import * as admin from "./index.js";
import type { SimlockAdminClient } from "./index.js";

const PAGE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "website/src/content/docs/docs/reference/node-client.mdx",
);

// why: an interface has no keys at run time. Each object below is typed as exactly the keys of
// its interface, so a member added to or removed from `SimlockClient` or `SimlockAdminClient`
// fails `pnpm typecheck` here until the list follows, and this test then reads the page for it.
const AGENT_MEMBERS: Record<keyof SimlockClient, true> = {
  principal: true,
  role: true,
  daemonVersion: true,
  getCatalog: true,
  getStatus: true,
  identity: true,
  listComponents: true,
  requestLease: true,
  cancelLease: true,
  renewLease: true,
  handoverLease: true,
  releaseLease: true,
  releaseRunLeases: true,
  listLeases: true,
  runDoctor: true,
  resolvePassthrough: true,
  exec: true,
  rotate: true,
  onLeaseLost: true,
  onDeviceUnhealthy: true,
  onDeviceRecovered: true,
  onConnectionLost: true,
  close: true,
};

const ADMIN_MEMBERS: Record<Exclude<keyof SimlockAdminClient, keyof SimlockClient>, true> = {
  releaseAllLeases: true,
  list: true,
  runCleanup: true,
  runNuke: true,
  forgetWarmKind: true,
  getConfig: true,
  getSettings: true,
  setSettings: true,
  stopDaemon: true,
  restartDaemon: true,
  updateDaemon: true,
  replayEvents: true,
  usage: true,
  subscribeEvents: true,
  createToken: true,
  listTokens: true,
  revokeToken: true,
  listWorkers: true,
  drainWorker: true,
  undrainWorker: true,
  removeWorker: true,
  updateWorker: true,
  testAlertDestination: true,
  installComponent: true,
  makeSeed: true,
  installComponentOnWorkers: true,
  removeComponent: true,
  saveBaseline: true,
  listBaselines: true,
  removeBaseline: true,
  addDevice: true,
  listAttachedPhones: true,
  removeDevice: true,
  tagDevice: true,
};

function section(page: string, heading: string): string {
  return page.split(/^## /m).find((part) => part.startsWith(`${heading}\n`)) ?? "";
}

// why: a row's first cell names its call, `name(...)`, or a property, `name`; the other cells
// mention calls only as cross-references ("As `updateDaemon()`"), which are no row of their own.
function rowNames(text: string, shape: RegExp): string[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .flatMap((line) => [...(line.split(" | ")[0] ?? "").matchAll(shape)].map((m) => m[1] ?? ""));
}

const CALL = /`([A-Za-z]+)\(/g;
const PROPERTY = /`([A-Za-z]+)`/g;

describe("the website's Node client reference (#2535)", () => {
  it("has a row for every member of SimlockClient under its agent calls, pushes or connection properties, for every member SimlockAdminClient adds under its admin calls, names every value export of simlock/client and simlock/admin, and has no row for a call neither interface has", () => {
    const page = readFileSync(PAGE, "utf8");
    const agentRows = new Set([
      ...rowNames(section(page, "Agent calls"), CALL),
      ...rowNames(section(page, "The connection"), PROPERTY),
    ]);
    const adminRows = new Set(rowNames(section(page, "Admin calls"), CALL));
    const agentMembers = Object.keys(AGENT_MEMBERS);
    const adminMembers = Object.keys(ADMIN_MEMBERS);
    const valueExports = [...new Set([...Object.keys(client), ...Object.keys(admin)])].sort();

    expect(valueExports).toEqual([
      "SimlockError",
      "connectSimlock",
      "connectSimlockAdmin",
      "isSimlockError",
    ]);
    expect({
      agentMissing: agentMembers.filter((name) => !agentRows.has(name)),
      adminMissing: adminMembers.filter((name) => !adminRows.has(name)),
      valuesMissing: valueExports.filter((name) => !page.includes(`\`${name}`)),
      agentRowsNoMember: [...agentRows].filter((name) => !agentMembers.includes(name)),
      adminRowsNoMember: [...adminRows].filter((name) => !adminMembers.includes(name)),
    }).toEqual({
      agentMissing: [],
      adminMissing: [],
      valuesMissing: [],
      agentRowsNoMember: [],
      adminRowsNoMember: [],
    });
  });
});
