import { findCatalogModel } from "../../contract/catalog/index.js";
import { buildHttpSession } from "../../http/dispatcher-session.js";
import type { Identity } from "../../auth/index.js";
import { failure, refusal, type FrontReply } from "../shared/replies.js";
import { validDeviceKey } from "../shared/release-scope.js";
import { isKnownRpcMethod } from "../shared/routes.js";
import { commandLeaseId, methodName, type RpcRead } from "../shared/rpc.js";
import {
  addressField,
  asRecord,
  commandName,
  deviceList,
  malformedField,
  normalizeDeviceName,
  present,
  type Fields,
} from "../shared/selectors.js";
import type { FrontContext } from "./context.js";
import { LeaseCheckFailed, namedTokenDevices, type TokenDevice } from "./token-devices.js";

type RpcRequest = Extract<RpcRead, { kind: "request" }>;

type RulesOutcome =
  | { readonly kind: "accepted"; readonly read: RpcRequest }
  | { readonly kind: "refused"; readonly reply: FrontReply };

const SIMLOCK_PICKS = "refused: simlock picks the device";
const ONLY_IOS_AND_ANDROID = "refused: only iOS and Android";
const UPLOAD_ONLY = "refused: send the app from your machine as an upload";
const NO_DEVICE_LEASED = "refused: no device leased; run open first";
const NAME_THE_DEVICE = "refused: name the device with --udid <id>; run devices to see yours";
const PLATFORMS = ["ios", "android"];

class Refused extends Error {
  constructor(readonly reply: FrontReply) {
    super(reply.message);
  }
}

const refuse = (message: string): Refused => new Refused(refusal(message));

interface Unit {
  readonly kind: "command" | "allocate";
  readonly owner: Fields;
  readonly command: string;
  readonly isStep: boolean;
}

interface Check {
  readonly context: FrontContext;
  readonly identity: Identity;
  readonly platforms: readonly string[];
  readonly leaseId: string | undefined;
  readonly leased: TokenDevice | undefined;
  readonly meta: Fields;
  tokenDevices(): Promise<readonly TokenDevice[]>;
  changed: boolean;
}

const isFlat = (unit: Unit): boolean => unit.kind !== "command";

function places(unit: Unit, withRuntime = false): Fields[] {
  if (isFlat(unit)) return [unit.owner];
  const keys = withRuntime ? ["flags", "input", "runtime"] : ["flags", "input"];
  return keys.map((key) => asRecord(unit.owner[key])).filter((place) => place !== undefined);
}

function flagsOf(unit: Unit): Fields {
  if (isFlat(unit)) return unit.owner;
  const existing = asRecord(unit.owner["flags"]);
  if (existing !== undefined) return existing;
  const created: Fields = {};
  unit.owner["flags"] = created;
  return created;
}

function firstString(sources: readonly Fields[], field: string): string | undefined {
  for (const source of sources) {
    const value = source[field];
    if (typeof value === "string") return value;
  }
  return undefined;
}

const MAX_BATCH_DEPTH = 8;
const MAX_BATCH_STEPS = 1000;

function stepsOf(unit: Unit): Unit[] {
  const out: Unit[] = [];
  collectSteps(unit, 1, out);
  return out;
}

function batchStep(step: unknown): Unit {
  const owner = asRecord(step);
  if (owner === undefined) throw refuse("refused: malformed batchSteps");
  if (present(owner["command"]) && typeof owner["command"] !== "string") {
    throw refuse("refused: malformed command");
  }
  return { command: commandName(owner["command"]), isStep: true, kind: "command", owner };
}

// why: one pass into one list, with the depth and step caps checked before a step is added, so the work follows the step count and a request cannot make the loop copy every descendant once per level.
function collectSteps(unit: Unit, depth: number, out: Unit[]): void {
  if (unit.command !== "batch") return;
  const steps = asRecord(unit.owner["flags"])?.["batchSteps"];
  if (!present(steps)) return;
  if (!Array.isArray(steps)) throw refuse("refused: malformed batchSteps");
  if (depth > MAX_BATCH_DEPTH) {
    throw refuse(`refused: a batch nests more than ${String(MAX_BATCH_DEPTH)} levels deep`);
  }
  if (out.length + steps.length > MAX_BATCH_STEPS) {
    throw refuse(`refused: a batch has more than ${String(MAX_BATCH_STEPS)} steps`);
  }
  for (const step of steps as unknown[]) {
    const inner = batchStep(step);
    out.push(inner);
    collectSteps(inner, depth + 1, out);
  }
}

function checkTypes(unit: Unit): void {
  if (!isFlat(unit)) {
    for (const key of ["flags", "input", "runtime"]) {
      if (present(unit.owner[key]) && asRecord(unit.owner[key]) === undefined) {
        throw refuse(`refused: malformed ${key}`);
      }
    }
  }
  for (const place of places(unit, true)) {
    const field = malformedField(place);
    if (field !== undefined) throw refuse(`refused: malformed ${field}`);
  }
}

// why: the daemon behind the front does not know these keys, so a request that is not the flat allocate form must not carry them; the flat allocate is exempt because simlock reads them from it.
function ruleLeaseKeys(check: Check, unit: Unit): void {
  if (isFlat(unit)) return;
  for (const place of places(unit)) {
    for (const key of ["osVersion", "imageTag", "deviceBaseline", "deviceMode", "deviceExcept"]) {
      if (!(key in place)) continue;
      delete place[key];
      check.changed = true;
    }
  }
}

function rulePlatform(check: Check, unit: Unit): void {
  // why: a handover identity's open is held to its lease's device by `attach`, which refuses another platform as I8's "device already chosen".
  if (isAttaching(check, unit)) return;
  for (const place of places(unit, true)) {
    const platform = place["platform"];
    if (!present(platform)) continue;
    if (typeof platform !== "string" || !PLATFORMS.includes(platform)) {
      throw refuse(ONLY_IOS_AND_ANDROID);
    }
    if (!check.platforms.includes(platform)) {
      throw refuse(`refused: ${platform} is not available on this simlock`);
    }
  }
}

function ruleDeviceSet(unit: Unit): void {
  for (const place of places(unit)) {
    if (present(place["iosSimulatorDeviceSet"])) {
      throw refuse(
        "refused: simlock chooses the device set; run disconnect, then connect proxy without --ios-simulator-device-set",
      );
    }
    if (present(place["androidDeviceAllowlist"])) {
      throw refuse(
        "refused: simlock chooses the devices; run disconnect, then connect proxy without --android-device-allowlist",
      );
    }
  }
}

async function namesLeasedModel(check: Check, leased: TokenDevice, name: string): Promise<boolean> {
  if (leased.platform === undefined || leased.model === undefined) return false;
  // why: an enrolled phone's model need not be in the virtual catalog, and the lease already fixes the device, so its own model names it.
  if (name.toLowerCase() === leased.model.toLowerCase()) return true;
  try {
    const { platforms } = await check.context.dispatch(
      "catalog.get",
      { platform: leased.platform },
      buildHttpSession(check.identity),
    );
    const entry = platforms.find((candidate) => candidate.platform === leased.platform);
    const listed = entry === undefined ? undefined : findCatalogModel(entry, name);
    return listed !== undefined && listed.toLowerCase() === leased.model.toLowerCase();
  } catch {
    return false;
  }
}

const namesDevice = (device: TokenDevice, entry: string): boolean =>
  entry === device.address ||
  (device.name !== undefined && normalizeDeviceName(entry) === normalizeDeviceName(device.name));

async function ruleShardList(check: Check, unit: Unit): Promise<void> {
  const entries = places(unit).flatMap((place) => deviceList(place["device"]));
  if (entries.length === 0) return;
  const devices = await check.tokenDevices();
  for (const entry of entries) {
    if (!devices.some((device) => namesDevice(device, entry))) throw refuse(SIMLOCK_PICKS);
  }
}

// why: agent-device's allocate reply names no device, so a name the command carries is checked against the name read from its device list, once per lease.
async function withName(check: Check, leased: TokenDevice): Promise<TokenDevice> {
  if (leased.name !== undefined || leased.named === true) return leased;
  const read = (await check.tokenDevices()).find((device) => device.leaseId === leased.leaseId);
  return read ?? leased;
}

async function ruleDevice(check: Check, place: Fields): Promise<boolean> {
  const device = place["device"];
  if (!present(device)) return false;
  if (check.leased === undefined) throw refuse(SIMLOCK_PICKS);
  const name = device as string;
  const leased = await withName(check, check.leased);
  if (namesDevice(leased, name)) return false;
  if (!(await namesLeasedModel(check, leased, name))) throw refuse(SIMLOCK_PICKS);
  delete place["device"];
  check.changed = true;
  return true;
}

// why: an adopted entry has no key, so the first call that names a valid one sets it and later calls must match it.
function wrongAdoptedKey(check: Check, leaseId: string, key: unknown): boolean {
  const current = check.context.map.get(leaseId)?.deviceKey;
  if (current !== undefined) return key !== current;
  if (!validDeviceKey(key)) return true;
  check.context.map.setDeviceKey(leaseId, key);
  return false;
}

function wrongDeviceKey(check: Check, source: Fields): boolean {
  if (check.leaseId === undefined || !present(source["deviceKey"])) return false;
  if (check.leased?.adopted === true)
    return wrongAdoptedKey(check, check.leaseId, source["deviceKey"]);
  return check.leased?.deviceKey === undefined || source["deviceKey"] !== check.leased.deviceKey;
}

// why: a handover identity's open names the handed-over lease's own address after `devices` (X34), which `attach` compares with the link's, so another address is I8's refusal there, not "simlock picks".
const isAttaching = (check: Check, unit: Unit): boolean =>
  unit.kind === "allocate" && check.identity.scope !== undefined;

function wrongAddress(place: Fields, leased: TokenDevice | undefined): boolean {
  return ["udid", "serial"].some(
    (field) => present(place[field]) && place[field] !== leased?.address,
  );
}

function ruleAddresses(check: Check, unit: Unit): void {
  for (const place of places(unit)) {
    if (!isAttaching(check, unit) && wrongAddress(place, check.leased)) {
      throw refuse(SIMLOCK_PICKS);
    }
    if (wrongDeviceKey(check, place)) throw refuse(SIMLOCK_PICKS);
  }
  if (!unit.isStep && wrongDeviceKey(check, check.meta)) throw refuse(SIMLOCK_PICKS);
}

async function ruleSelectors(check: Check, unit: Unit): Promise<void> {
  ruleAddresses(check, unit);
  if (unit.kind === "allocate") return;
  if (unit.command === "test") return ruleShardList(check, unit);
  let rewritten = false;
  for (const place of places(unit)) {
    if (await ruleDevice(check, place)) rewritten = true;
  }
  if (rewritten && check.leased !== undefined) {
    flagsOf(unit)[addressField(check.leased.platform)] = check.leased.address;
  }
}

async function ruleSharding(check: Check, unit: Unit): Promise<void> {
  if (unit.kind !== "command" || unit.command !== "test") return;
  const found = places(unit);
  if (!found.some((place) => present(place["shardAll"]) || present(place["shardSplit"]))) return;
  if (found.some((place) => deviceList(place["device"]).length > 0)) return;
  const platform = firstString(places(unit, true), "platform");
  const target = firstString(found, "target");
  const matching = (await check.tokenDevices()).filter(
    (device) =>
      (platform === undefined || device.platform === platform) &&
      (target === undefined || (device.target ?? "mobile") === target),
  );
  if (matching.length === 0) throw refuse(NO_DEVICE_LEASED);
  for (const place of found) delete place["device"];
  // why: agent-device holds `--device` against the open session by device name, and an id there is a conflict; its shard lookup takes a name too. A name with a comma would split, so that device goes by its id.
  flagsOf(unit)["device"] = matching
    .map((device) =>
      device.name === undefined || device.name.includes(",") ? device.address : device.name,
    )
    .join(",");
  check.changed = true;
}

function ruleInstall(check: Check, unit: Unit): void {
  if (unit.kind !== "command" || (unit.command !== "install" && unit.command !== "reinstall")) {
    return;
  }
  const upload = check.meta["uploadedArtifactId"];
  if (unit.isStep || typeof upload !== "string" || upload.trim() === "") {
    throw refuse(UPLOAD_ONLY);
  }
}

async function ruleLeaseFree(check: Check, unit: Unit): Promise<void> {
  if (unit.kind !== "command" || (unit.command !== "capabilities" && unit.command !== "doctor")) {
    return;
  }
  const found = places(unit);
  if (found.some((place) => ["udid", "serial", "device"].some((key) => present(place[key])))) {
    return;
  }
  let device = check.leased;
  if (device === undefined) {
    const platform = firstString(places(unit, true), "platform");
    const own = (await check.tokenDevices()).filter(
      (candidate) => platform === undefined || candidate.platform === platform,
    );
    if (own.length !== 1) throw refuse(NAME_THE_DEVICE);
    device = own[0];
  }
  if (device === undefined) throw refuse(NAME_THE_DEVICE);
  flagsOf(unit)[addressField(device.platform)] = device.address;
  check.changed = true;
}

async function applyRules(check: Check, unit: Unit): Promise<void> {
  if (unit.isStep) {
    const named = asRecord(unit.owner["flags"])?.["leaseId"];
    if (present(named) && named !== check.leaseId) {
      throw refuse("refused: a batch step cannot name another lease");
    }
  }
  rulePlatform(check, unit);
  ruleLeaseKeys(check, unit);
  ruleDeviceSet(unit);
  await ruleSelectors(check, unit);
  await ruleSharding(check, unit);
  ruleInstall(check, unit);
  if (unit.isStep && unit.command === "devices") throw refuse("refused: run devices on its own");
  await ruleLeaseFree(check, unit);
}

function unitFor(name: string, params: Fields): Unit | undefined {
  if (name === "command") {
    return {
      command: commandName(params["command"]),
      isStep: false,
      kind: "command",
      owner: params,
    };
  }
  if (name === "lease.allocate") {
    return { command: "", isStep: false, kind: "allocate", owner: params };
  }
  return undefined;
}

function buildCheck(
  context: FrontContext,
  identity: Identity,
  platforms: readonly string[],
  params: Fields,
  kind: Unit["kind"],
  request: Request,
): Check {
  const leaseId =
    kind === "command" ? (commandLeaseId(params) ?? context.scoped?.agentDeviceLeaseId) : undefined;
  const held = leaseId === undefined ? undefined : context.map.get(leaseId);
  let devices: Promise<readonly TokenDevice[]> | undefined;
  const meta = asRecord(params["meta"]) ?? {};
  return {
    changed: false,
    context,
    identity,
    leaseId,
    leased:
      leaseId !== undefined && held?.identity.principal === identity.principal
        ? { ...held, leaseId }
        : undefined,
    meta,
    platforms,
    tokenDevices: () => (devices ??= namedTokenDevices(context, identity, request)),
  };
}

export async function checkRequest(
  context: FrontContext,
  identity: Identity,
  read: RpcRequest,
  platforms: readonly string[],
  request: Request,
): Promise<RulesOutcome> {
  try {
    return await run(context, identity, read, platforms, request);
  } catch (error) {
    if (error instanceof Refused) return { kind: "refused", reply: error.reply };
    if (error instanceof LeaseCheckFailed) {
      return { kind: "refused", reply: failure(error.message, 502, true) };
    }
    throw error;
  }
}

function checkMeta(check: Check): void {
  const key = check.meta["deviceKey"];
  if (present(key) && typeof key !== "string") throw refuse("refused: malformed deviceKey");
}

async function run(
  context: FrontContext,
  identity: Identity,
  read: RpcRequest,
  platforms: readonly string[],
  request: Request,
): Promise<RulesOutcome> {
  if (!isKnownRpcMethod(read.method)) throw refuse(`refused: unknown method ${read.method}`);
  const body = structuredClone(read.body);
  const params = asRecord(body["params"]) ?? {};
  body["params"] = params;
  const main = unitFor(methodName(read.method) ?? "", params);
  if (main === undefined) return { kind: "accepted", read };
  const units = [main, ...stepsOf(main)];
  const check = buildCheck(context, identity, platforms, params, main.kind, request);
  checkMeta(check);
  for (const unit of units) checkTypes(unit);
  for (const unit of units) await applyRules(check, unit);
  ruleDevicesAnswer(check, main);
  return accepted(read, check, body);
}

function ruleDevicesAnswer(check: Check, main: Unit): void {
  if (main.command === "devices" && present(check.meta["requestProgress"])) {
    delete check.meta["requestProgress"];
    check.changed = true;
  }
}

function accepted(read: RpcRequest, check: Check, body: Fields): RulesOutcome {
  if (!check.changed) return { kind: "accepted", read };
  const params = asRecord(body["params"]) ?? {};
  return { kind: "accepted", read: { ...read, body, params, text: JSON.stringify(body) } };
}
