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
  updateStatus: true,
  pauseUpdates: true,
  resumeUpdates: true,
  updateNow: true,
  drainWorker: true,
  undrainWorker: true,
  removeWorker: true,
  updateWorker: true,
  testAlertDestination: true,
  installComponent: true,
  makeSeed: true,
  installComponentOnWorkers: true,
  listAvailableComponents: true,
  removeComponent: true,
  saveBaseline: true,
  listBaselines: true,
  removeBaseline: true,
  addDevice: true,
  listAttachedPhones: true,
  removeDevice: true,
  tagDevice: true,
};

describe("the website's Node client reference (#2535)", () => {
  it("names every member of SimlockClient and every member SimlockAdminClient adds as a code name, and every value export of simlock/client and simlock/admin", () => {
    const page = readFileSync(PAGE, "utf8");
    const valueExports = [...new Set([...Object.keys(client), ...Object.keys(admin)])].sort();

    expect(valueExports).toEqual([
      "SimlockError",
      "connectSimlock",
      "connectSimlockAdmin",
      "isSimlockError",
    ]);
    const named = (name: string): boolean => page.includes(`\`${name}\``);
    expect({
      agentMissing: Object.keys(AGENT_MEMBERS).filter((name) => !named(name)),
      adminMissing: Object.keys(ADMIN_MEMBERS).filter((name) => !named(name)),
      valuesMissing: valueExports.filter((name) => !named(name)),
    }).toEqual({ agentMissing: [], adminMissing: [], valuesMissing: [] });
  });
});
