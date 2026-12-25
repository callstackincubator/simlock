// why: ADR 0037 §3. One action list per kind of item, read by every surface that offers it; the
// wording of each dialog and toast is fixed here, so no surface words it differently.
import {
  describeRequestedDevice,
  platformName,
  workerOfLease,
} from "../../../src/contract/inbox/index";
import type { EnrolledPhone, PhonePlatform } from "./attached";
import type { InboxItem } from "./inbox";
import { workerNameOfLease } from "./leases";
import { devicePath } from "./paths";
import { isBehind, type UpdateFacts, updateFactsFrom } from "./versions";
import { type WorkerDevice, type WorkerView, workerName } from "./workers";

export type DaemonModeName = "gateway" | "worker";

export interface ActionConfirm {
  readonly title: string;
  readonly body: string;
  readonly confirm: string;
  readonly busy: string;
  readonly typeToConfirm?: string;
}

export interface ActionToast {
  readonly title: string;
  readonly description?: string;
  readonly view?: { readonly label: string; readonly to: `/${string}` };
}

export interface ItemAction {
  readonly id:
    | "release-lease"
    | "cancel-request"
    | "drain"
    | "undrain"
    | "remove-worker"
    | "update-worker"
    | "resume-update"
    | "force-update"
    | "remove-phone"
    | "enrol-phone"
    | "save-setting"
    | "restart-daemon";
  readonly itemKey: string;
  readonly label: string;
  readonly danger: boolean;
  readonly method: "DELETE" | "PATCH" | "POST";
  readonly path: `/v1/${string}`;
  readonly confirm?: ActionConfirm;
  // why: an action that asks for more than a yes opens a form; its write is sent by the form's own
  // submit, from the input typed there.
  readonly form?: "enrol-phone" | "setting";
  // why: what the setting dialog shows and checks, for the action whose form is `setting`.
  readonly edit?: SettingEditSpec;
  // why: the route whose cached answer this write's own answer replaces, so the page shows the
  // answer's rows without a second read.
  readonly shows?: `/v1/${string}`;
  readonly success: ActionToast;
  // why: an action that sends a JSON body, `{}` for an update to the latest version.
  readonly body?: Readonly<Record<string, unknown>>;
  // why: the daemon's answer to the request, when the toast it earns depends on what it says.
  readonly outcome?: (answer: unknown) => ActionToast;
  readonly timeoutMs?: number;
  // why: the title of the error toast when the daemon refuses, word for word from the spec.
  readonly failure: string;
  // why: an action that asks nothing can be undone from its toast, by running this one.
  readonly undo?: ItemAction;
}

// why: the words and the check of the setting dialog, built in `settings-rows.ts` and shown by `ds`.
export interface SettingEditSpec {
  readonly key: string;
  readonly title: string;
  readonly applies: string;
  readonly kind: "boolean" | "number" | "string" | "enum" | "json";
  readonly values: readonly string[];
  // why: a row the file holds can go back to the default; any other already is.
  readonly canDefault: boolean;
  // why: a secret is never shown, so its field starts empty and an empty one is not a value to send.
  readonly secret: boolean;
  readonly initial: string;
  // why: a change that can cut the console off asks first; what it asks depends on what is sent.
  readonly confirmFor: (input: SettingInput) => ActionConfirm | undefined;
  readonly check: (typed: string) => { readonly value: unknown } | { readonly error: string };
}

export interface LeaseActionInput {
  readonly key: string;
  readonly id: string;
  readonly holder: string;
  readonly model: string;
  readonly worker?: string;
  readonly deviceTo?: `/${string}`;
}

export function leaseActions(lease: LeaseActionInput): readonly ItemAction[] {
  const device = lease.worker === undefined ? lease.model : `${lease.model} on ${lease.worker}`;
  return [
    {
      confirm: {
        body: `${device} goes back to the pool now, and ${lease.holder}'s next command on it fails.`,
        busy: "Releasing…",
        confirm: "Release lease",
        title: `Release ${lease.holder}'s lease?`,
      },
      danger: true,
      id: "release-lease",
      itemKey: lease.key,
      label: "Release lease",
      method: "DELETE",
      path: `/v1/leases/${encodeURIComponent(lease.id)}`,
      failure: `Couldn't release ${lease.holder}'s lease`,
      success: {
        description: `${device} goes back to the pool.`,
        title: `Released ${lease.holder}'s lease`,
        ...(lease.deviceTo === undefined
          ? {}
          : { view: { label: "View device", to: lease.deviceTo } }),
      },
    },
  ];
}

export interface RequestActionInput {
  readonly key: string;
  readonly id: string;
  readonly requester: string;
  readonly device: string;
}

export function requestActions(request: RequestActionInput): readonly ItemAction[] {
  return [
    {
      confirm: {
        body: `${request.requester} stops waiting for ${request.device} and gets an error.`,
        busy: "Cancelling…",
        confirm: "Cancel request",
        title: `Cancel ${request.requester}'s request?`,
      },
      danger: true,
      id: "cancel-request",
      itemKey: request.key,
      label: "Cancel request",
      method: "DELETE",
      path: `/v1/lease-requests/${encodeURIComponent(request.id)}`,
      failure: `Couldn't cancel ${request.requester}'s request`,
      success: { title: `Cancelled ${request.requester}'s request` },
    },
  ];
}

export interface WorkerActionInput {
  readonly id: string;
  readonly name: string;
  readonly connection: WorkerView["connection"];
  readonly drained: boolean;
  readonly updateFacts?: UpdateFacts;
}

// why: the daemon's answer to an update request: `daemon.update`'s answer with the worker's id.
interface UpdateAnswer {
  readonly started?: boolean;
  readonly upToDate?: boolean;
  readonly version?: string;
  readonly update?: { readonly to?: string } | null;
}

function updateToast(name: string): (answer: unknown) => ActionToast {
  return (raw) => {
    // why: the answer is the daemon's JSON, or nothing when it sent no body; either words a toast.
    const answer = (typeof raw === "object" && raw !== null ? raw : {}) as UpdateAnswer;
    const to = answer.update?.to ?? "the latest version";
    if (answer.upToDate === true) return { title: `${name} already runs ${answer.version ?? ""}` };
    return {
      title:
        answer.started === false
          ? `${name} is already updating to ${to}`
          : `Updating ${name} to ${to}`,
    };
  };
}

// why: above the gateway's 90 s uplink limit, so the gateway's answer arrives before the console
// gives up.
const UPDATE_TIMEOUT_MS = 100_000;

// why: encodeURIComponent keeps "." and "..", and the browser resolves them (even as "%2E") away
// before sending, so ".." would turn /v1/workers/../update into /v1/update. A dot-only id is
// double-encoded instead: it reaches the gateway as a name no worker has (a 404), never a route.
function workerSegment(id: string): string {
  const segment = encodeURIComponent(id);
  return /^\.+$/.test(id) ? encodeURIComponent(segment.replace(/\./g, "%2E")) : segment;
}

function updateBase(worker: WorkerActionInput) {
  return {
    danger: false,
    failure: `Couldn't update ${worker.name}`,
    itemKey: `worker/${worker.id}`,
    method: "POST",
    path: `/v1/workers/${workerSegment(worker.id)}/update`,
    timeoutMs: UPDATE_TIMEOUT_MS,
  } as const;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function updateBody(worker: WorkerActionInput, facts: UpdateFacts): string {
  if (worker.connection === "incompatible") {
    return "The gateway can't talk to it until then. It finishes its leases first.";
  }
  return facts.leased > 0
    ? `It takes no new leases and waits for its ${plural(facts.leased, "lease")} to end. It restarts by itself.`
    : "It has no leases, so it installs at once. It restarts by itself.";
}

function updateAction(worker: WorkerActionInput, facts: UpdateFacts): ItemAction {
  const from = facts.version === undefined ? "" : ` from ${facts.version}`;
  return {
    ...updateBase(worker),
    body: {},
    confirm: {
      body: updateBody(worker, facts),
      busy: "Starting…",
      confirm: "Update",
      title: `Update ${worker.name}${from} to ${facts.latestVersion ?? "the latest version"}?`,
    },
    id: "update-worker",
    label: "Update…",
    outcome: updateToast(worker.name),
    success: { title: `Updating ${worker.name}` },
  };
}

function forceAction(
  worker: WorkerActionInput,
  update: { readonly to: string; readonly leases: number },
): ItemAction {
  const { leases, to } = update;
  return {
    ...updateBase(worker),
    body: { force: true },
    confirm: {
      body: `Its ${leases === 1 ? "lease keeps" : `${leases} leases keep`} running through the restart.`,
      busy: "Starting…",
      confirm: "Install now",
      title: `Install ${to} on ${worker.name} now?`,
    },
    id: "force-update",
    label: "Update now",
    // why: a worker that already runs the version answers upToDate, and the toast says so rather
    // than that something installs.
    outcome: (raw) =>
      (raw as UpdateAnswer | undefined)?.upToDate === true
        ? updateToast(worker.name)(raw)
        : { title: `${worker.name} installs ${to} now` },
    success: { title: `${worker.name} installs ${to} now` },
  };
}

// why: the table of #839: an update in flight offers only Update now, and only while it waits; a
// worker that shows `incompatible` is offered Update… whatever the latest version, since the
// gateway cannot compare versions with it; a connected one only when the latest is newer.
function updateEntry(worker: WorkerActionInput): ItemAction | undefined {
  const facts = worker.updateFacts;
  if (facts === undefined || worker.connection === "disconnected") return undefined;
  if (facts.update !== null) {
    return facts.update.stage === "waiting" ? forceAction(worker, facts.update) : undefined;
  }
  if (worker.connection === "incompatible" || isBehind(facts)) return updateAction(worker, facts);
  return undefined;
}

// why: ADR 0037 §4. On a single host the three worker routes answer 501, and when the mode is not
// known the console never guesses `gateway`, so neither offers a worker action.
export function workerActions(
  worker: WorkerActionInput,
  mode: DaemonModeName | undefined,
): readonly ItemAction[] {
  if (mode !== "gateway") return [];
  const itemKey = `worker/${worker.id}`;
  const path = `/v1/workers/${workerSegment(worker.id)}` as const;
  const undrain: ItemAction = {
    danger: false,
    id: "undrain",
    itemKey,
    label: "Undrain",
    method: "DELETE",
    path: `${path}/drain`,
    failure: `Couldn't undrain ${worker.name}`,
    success: { title: `${worker.name} takes leases again` },
  };
  const drain: ItemAction = {
    danger: false,
    id: "drain",
    itemKey,
    label: "Drain",
    method: "POST",
    path: `${path}/drain`,
    failure: `Couldn't drain ${worker.name}`,
    success: {
      description: "Its leases keep running. New leases go to other workers.",
      title: `${worker.name} drained`,
    },
    undo: undrain,
  };
  const actions: ItemAction[] = [worker.drained ? undrain : drain];
  const entry = updateEntry(worker);
  if (entry !== undefined) actions.push(entry);
  if (worker.connection === "disconnected") {
    actions.push({
      confirm: {
        body: "It leaves the fleet and its devices are forgotten. It can join again with a worker token.",
        busy: "Removing…",
        confirm: "Remove worker",
        title: `Remove ${worker.name}?`,
        typeToConfirm: worker.name,
      },
      danger: true,
      id: "remove-worker",
      itemKey,
      label: "Remove worker",
      method: "DELETE",
      path,
      failure: `Couldn't remove ${worker.name}`,
      success: { title: `${worker.name} removed` },
    });
  }
  return actions;
}

export interface DeviceActionInput {
  readonly key: string;
  readonly model: string;
  readonly physical: boolean;
  readonly state: WorkerDevice["state"];
  readonly udid: string | undefined;
}

// why: the states the daemon's `device remove` accepts (ADR 0022); in any other a phone is in use
// or already gone, and the daemon would refuse.
const REMOVABLE_STATES: readonly WorkerDevice["state"][] = ["ready", "absent", "quarantined"];

// why: ADR 0095 §2. Only an enrolled phone has a record to remove, `device remove` is for phones
// only (ADR 0050), and a gateway or an unknown mode never offers it.
export function deviceActions(
  device: DeviceActionInput,
  mode: DaemonModeName | undefined,
): readonly ItemAction[] {
  if (mode !== "worker" || !device.physical || device.udid === undefined) return [];
  if (!REMOVABLE_STATES.includes(device.state)) return [];
  return [
    {
      confirm: {
        body: "Simlock stops leasing it and forgets its app list. Nothing on the phone changes. To use it again, enrol it again; with auto-enroll on, unplug it and plug it back in.",
        busy: "Removing…",
        confirm: "Remove phone",
        title: `Remove ${device.model} (${device.udid})?`,
      },
      danger: true,
      failure: `Couldn't remove ${device.model}`,
      id: "remove-phone",
      itemKey: device.key,
      label: "Remove phone",
      method: "DELETE",
      path: `/v1/devices/${encodeURIComponent(device.udid)}`,
      success: { title: `Removed ${device.model}` },
    },
  ];
}

export interface EnrolActionInput {
  readonly id: string;
  readonly name: string;
}

// why: ADR 0095 §2. Enrol phone… acts on a phone plugged into the worker the console is served by,
// so it is offered in worker mode only, and never while the mode is unknown.
export function enrolActions(
  worker: EnrolActionInput,
  mode: DaemonModeName | undefined,
): readonly ItemAction[] {
  if (mode !== "worker") return [];
  return [
    {
      danger: false,
      failure: "Couldn't enrol a phone",
      form: "enrol-phone",
      id: "enrol-phone",
      itemKey: `enrol/${worker.id}`,
      label: "Enrol phone…",
      method: "POST",
      path: "/v1/devices",
      success: { title: "Enrolled a phone" },
    },
  ];
}

// why: the words of the Enrol dialog, fixed here so no surface words it differently.
export const ENROL_WORDS = {
  android: "Android",
  another: "Another id",
  body: "Pick a phone plugged into this worker, or type its id.",
  busy: "Enrolling…",
  cancel: "Cancel",
  empty: "No phone without a record is plugged in.",
  enrol: "Enrol",
  hint: "The UDID from xcrun devicectl list devices, the serial from adb devices -l, or a network phone's address.",
  ios: "iOS",
  loading: "Looking for phones…",
  phoneId: "Phone id",
  platform: "Platform",
  title: "Enrol a phone",
} as const;

export interface EnrolInput {
  readonly platform: PhonePlatform;
  readonly id: string;
}

// why: the console waits longer than for any other write: the daemon's inspection of a phone runs
// several reads of up to 30 s each.
const ENROL_TIMEOUT_MS = 120_000;

function enrolToast(answer: unknown): ActionToast {
  const phone = answer as EnrolledPhone;
  return {
    description: `${plural(phone.appCount, "user app")} recorded.`,
    title: `Enrolled ${phone.model} (${platformName(phone.platform)} ${phone.osVersion})${phone.reenrolled ? " again" : ""}`,
  };
}

// why: the write a submitted form sends: the form's action with the typed phone as its body.
export function enrolWrite(action: ItemAction, input: EnrolInput): ItemAction {
  const { form: _form, ...write } = action;
  return {
    ...write,
    body: { id: input.id, platform: input.platform },
    failure: `Couldn't enrol ${input.id}`,
    outcome: enrolToast,
    timeoutMs: ENROL_TIMEOUT_MS,
  };
}

// why: a halted rollout waits for a person; resuming clears the halt and the gateway goes on.
function resumeUpdateAction(itemKey: string): ItemAction {
  return {
    danger: false,
    failure: "Couldn't resume the update",
    id: "resume-update",
    itemKey,
    label: "Resume",
    method: "POST",
    path: "/v1/update/resume",
    success: { title: "Resumed the update" },
  };
}

const FIX_OF: Readonly<Partial<Record<InboxItem["condition"], ItemAction["id"]>>> = {
  drained: "undrain",
  "update failed": "update-worker",
};

export interface InboxActionContext {
  readonly mode: DaemonModeName | undefined;
  // why: an ending lease's Release names its worker and links its device, which the worker list knows.
  readonly workers: readonly WorkerView[];
}

// why: only a drained worker's item (its fix is Undrain) and a failed update's (its fix is Update…)
// have a fix button; every other action of an item is in its menu. Device conditions (a quarantined
// or stalled device) are about a device, so they offer no worker action.
export function inboxActions(
  item: InboxItem,
  context: InboxActionContext,
): { readonly fix?: ItemAction; readonly menu: readonly ItemAction[] } {
  switch (item.condition) {
    case "waiting":
      return {
        menu: requestActions({
          device: describeRequestedDevice(item.request.spec),
          id: item.request.id,
          key: `${item.request.workerId ?? ""}/${item.request.id}`,
          requester: item.request.requesterId,
        }),
      };
    case "ending": {
      const { lease } = item;
      const owner = workerOfLease(lease, context.workers);
      const worker = workerNameOfLease(lease, context.workers);
      return {
        menu: leaseActions({
          holder: lease.holder,
          id: lease.id,
          key: `${lease.workerId ?? ""} ${lease.id}`,
          model: lease.model,
          ...(worker === undefined ? {} : { worker }),
          ...(owner === undefined ? {} : { deviceTo: devicePath(owner.id, lease.deviceId) }),
        }),
      };
    }
    case "update halted":
      return { fix: resumeUpdateAction(item.key), menu: [] };
    case "quarantined":
    case "stalled":
    case "absent":
      return { menu: [] };
    case "disconnected":
    case "incompatible":
    case "drained":
    case "update failed":
    case "over RAM budget": {
      const menu = workerActions(
        {
          connection: item.worker.connection,
          drained: item.worker.drained,
          id: item.worker.id,
          name: workerName(item.worker),
          updateFacts: updateFactsFrom(item.worker, item.worker.leasedDevices),
        },
        context.mode,
      );
      const fixId = FIX_OF[item.condition];
      const fix = fixId === undefined ? undefined : menu.find((a) => a.id === fixId);
      return fix === undefined ? { menu } : { fix, menu };
    }
  }
}

export type SettingInput = { readonly value: unknown } | { readonly useDefault: true };

// why: the write a submitted setting dialog sends: PATCH with the one key and what was typed there.
export function settingWrite(
  action: ItemAction,
  edit: SettingEditSpec,
  input: SettingInput,
): ItemAction {
  const { edit: _edit, form: _form, ...write } = action;
  const confirm = edit.confirmFor(input);
  return {
    ...write,
    body: { [edit.key]: "useDefault" in input ? null : input.value },
    ...(confirm === undefined ? {} : { confirm }),
  };
}

// why: ADR 0099 §6: a restart keeps the leases and fails the requests still waiting, which the
// confirm says; the console reconnects by itself once the daemon is back.
export function restartAction(): ItemAction {
  return {
    confirm: {
      body: "Leases are kept. Lease requests still waiting fail and must be sent again.",
      busy: "Restarting…",
      confirm: "Restart daemon",
      title: "Restart the daemon?",
    },
    danger: false,
    failure: "Couldn't restart the daemon",
    id: "restart-daemon",
    itemKey: "daemon/restart",
    label: "Restart daemon",
    method: "POST",
    path: "/v1/restart",
    success: {
      description: "The console reconnects when it is back.",
      title: "Restarting the daemon",
    },
  };
}
