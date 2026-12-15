import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, expect } from "vitest";

import { cli, cliBackground, type CliBackgroundHandle } from "./cli.js";
import type { SharedTestEnv } from "./env.js";
import { REPO_ROOT } from "./repo-root.js";
import { waitFor } from "./wait.js";

export interface AgentDeviceResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly json: unknown;
  readonly data: unknown;
  readonly error: { code: string; message: string; details?: Record<string, unknown> } | undefined;
}

export interface AgentDeviceRunOptions {
  readonly timeout?: number;
  // why: agent-device flags appended after the command's args, for a limit only a flag raises (--timeout).
  readonly flags?: readonly string[];
}

export interface Agent {
  readonly name: string;
  readonly home: string;
  readonly token: string;
  readonly tokenId: string;
  run(args: readonly string[], options?: AgentDeviceRunOptions): Promise<AgentDeviceResult>;
  start(args: readonly string[]): CliBackgroundHandle;
}

interface MadeAgent {
  readonly env: SharedTestEnv;
  readonly agent: Agent;
  readonly background: Set<CliBackgroundHandle>;
  // why: the profile token belongs to the worker, not to the agent, so cleanup leaves it.
  readonly keepToken?: boolean;
}

const made: MadeAgent[] = [];

function agentDeviceEntry(): string {
  const entry = process.env.SIMLOCK_E2E_AGENT_DEVICE;
  if (entry === undefined || entry === "") {
    throw new Error(
      "SIMLOCK_E2E_AGENT_DEVICE is not set: run the test through scripts/slow-e2e.sh, which installs agent-device and sets it",
    );
  }
  return entry;
}

// why: the slow lane must run the agent-device release whose proxy simlock bundles, so the version package.json pins for @agent-device/proxy is the one it accepts.
export async function assertPinnedAgentDevice(
  platform: "ios" | "android" = "ios",
): Promise<string> {
  const entry = agentDeviceEntry();
  if (!isAbsolute(entry) || !existsSync(entry)) {
    throw new Error(
      `SIMLOCK_E2E_AGENT_DEVICE ${entry} is not an absolute path to an existing file`,
    );
  }
  const manifest = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const pinned = manifest.dependencies?.["@agent-device/proxy"];
  if (pinned === undefined || !/^\d+\.\d+\.\d+$/.test(pinned))
    throw new Error("package.json does not pin @agent-device/proxy");
  const actual = execFileSync(process.execPath, [entry, "--version"], {
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  if (actual !== pinned) {
    throw new Error(
      `SIMLOCK_E2E_AGENT_DEVICE ${entry} is version ${actual}, package.json pins ${pinned}`,
    );
  }
  if (platform === "android") {
    // why: an Android snapshot needs the helper APK the npm package ships and a checkout builds with `pnpm build:android`; without it every snapshot fails mid-test.
    const manifest = join(
      dirname(entry),
      "..",
      "android",
      "snapshot-helper",
      "dist",
      `agent-device-android-snapshot-helper-${actual}.manifest.json`,
    );
    if (!existsSync(manifest)) {
      throw new Error(
        `the Android snapshot helper is missing (${manifest}); install agent-device ${actual} from npm, or run \`pnpm build:android\` with ANDROID_HOME set in the agent-device checkout`,
      );
    }
  }
  return entry;
}

function proxyUrl(env: SharedTestEnv): string {
  return `http://127.0.0.1:${env.httpPort}/v1/agent-device`;
}

export async function newAgentToken(env: SharedTestEnv): Promise<{ secret: string; id: string }> {
  const created = await env.cli(["token", "create", "--role", "agent"], { timeout: 60_000 });
  if (created.code !== 0) throw new Error(`simlock token create failed: ${created.stderr}`);
  const body = created.json as { token: { id: string }; secret: string };
  return { secret: body.secret, id: body.token.id };
}

// why: an owner leases a device with the CLI and hands it over, so the agent holds only the secret, which is what a handed-over lease's agent-device tests start from.
export async function handOverLease(
  env: SharedTestEnv,
  platform: "ios" | "android",
): Promise<{ readonly leaseId: string; readonly secret: string }> {
  const leased = await env.cli(["lease", "--platform", platform, "--detach"], { timeout: 330_000 });
  if (leased.code !== 0) throw new Error(`simlock lease failed: ${leased.stderr}`);
  const listed = await env.cli(["list", "--leases"], { timeout: 60_000 });
  const [lease] = listed.json as { id: string }[];
  if (lease === undefined) throw new Error(`simlock lease made no lease: ${leased.stdout}`);
  const handed = await env.cli(["lease", "handover", lease.id], { timeout: 60_000 });
  if (handed.code !== 0) throw new Error(`simlock lease handover failed: ${handed.stderr}`);
  return { leaseId: lease.id, secret: (handed.json as { secret: string }).secret };
}

function parseResult(code: number | null, stdout: string, stderr: string): AgentDeviceResult {
  let json: unknown;
  try {
    json = JSON.parse(stdout.trim());
  } catch {
    json = undefined;
  }
  const envelope = json as
    | { data?: unknown; error?: AgentDeviceResult["error"] }
    | null
    | undefined;
  const record = typeof envelope === "object" && envelope !== null ? envelope : undefined;
  return { code, stdout, stderr, json, data: record?.data, error: record?.error };
}

export interface MakeAgentOptions {
  // why: a test that needs several agents on one token passes it; the default is a fresh token per agent.
  readonly token?: { secret: string; id: string };
  // why: a runner such as budgie names the lease on every command rather than saving a connection; with this the agent has the daemon's address in its environment and runs no `connect`.
  readonly direct?: true;
}

export async function makeAgent(
  env: SharedTestEnv,
  name: string,
  options: MakeAgentOptions = {},
): Promise<Agent> {
  const token = options.token ?? (await newAgentToken(env));
  const home = await mkdtemp(join(tmpdir(), `simlock-ad-${name}-`));
  const entry = agentDeviceEntry();
  // why: a developer's own AGENT_DEVICE_* settings must never point an agent at their own daemon.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_DEVICE_")),
  );
  const childEnv: NodeJS.ProcessEnv = {
    ...inherited,
    HOME: home,
    AGENT_DEVICE_STATE_DIR: home,
    AGENT_DEVICE_DAEMON_AUTH_TOKEN: token.secret,
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
    // why: the pinned agent-device refuses a leased remote connection without a named session (REMOTE_SESSION_REQUIRED).
    AGENT_DEVICE_SESSION: name,
    ...(options.direct ? { AGENT_DEVICE_DAEMON_BASE_URL: proxyUrl(env) } : {}),
  };
  const background = new Set<CliBackgroundHandle>();
  const agent: Agent = {
    name,
    home,
    token: token.secret,
    tokenId: token.id,
    async run(args, options = {}) {
      const result = await cli(["--json", ...args, ...(options.flags ?? [])], childEnv, {
        entry,
        timeout: options.timeout ?? 60_000,
      });
      return parseResult(result.code, result.stdout, result.stderr);
    },
    start(args) {
      const handle = cliBackground(["--json", ...args], childEnv, { entry });
      background.add(handle);
      return handle;
    },
  };
  made.push({ env, agent, background });
  if (options.direct) return agent;
  const connected = await agent.run(["connect", "proxy", "--daemon-base-url", proxyUrl(env)]);
  if (connected.code !== 0) {
    throw new Error(`agent-device connect proxy failed: ${connected.stdout}\n${connected.stderr}`);
  }
  return agent;
}

export interface ClientLease {
  readonly leaseId: string;
  readonly runId: string;
  readonly retainOnClose?: true;
}

export interface LeaseClient {
  allocate(options: {
    // why: agent-device's client sends no lease id of its own, and simlock refuses an allocate without one as "too old".
    readonly leaseId: string;
    readonly runId: string;
    readonly leaseBackend: "ios-instance";
    readonly platform: "ios";
    readonly retainOnClose: boolean;
  }): Promise<ClientLease>;
  release(lease: { readonly runId: string; readonly leaseId: string }): Promise<unknown>;
}

// why: agent-device's CLI has no flag that sends `retainOnClose`; its client library does, and a runner such as budgie allocates that way, so a test that proves a runner's flow loads the same library from the pinned install.
export async function loadAgentDeviceClient(): Promise<
  (config: Record<string, unknown>) => unknown
> {
  const entry = realpathSync(agentDeviceEntry());
  const library = (await import(
    pathToFileURL(join(dirname(entry), "..", "dist", "src", "index.js")).href
  )) as { createAgentDeviceClient: (config: Record<string, unknown>) => unknown };
  return library.createAgentDeviceClient;
}

export async function leaseClient(env: SharedTestEnv, secret: string): Promise<LeaseClient> {
  const createClient = await loadAgentDeviceClient();
  return (
    createClient({
      daemonAuthToken: secret,
      daemonBaseUrl: proxyUrl(env),
    }) as { leases: LeaseClient }
  ).leases;
}

const PROFILE_TOKEN_LABEL = "agent-device on this Mac";

// why: the agent a local user is, per ADR 0046: no token in its environment, the worker's profile file named once at connect, and its own --session on every command.
export async function makeProfileAgent(env: SharedTestEnv, name: string): Promise<Agent> {
  const profilePath = join(env.dataDirectory, "agent-device-profile.json");
  const secret = (JSON.parse(await readFile(profilePath, "utf8")) as { daemonAuthToken: string })
    .daemonAuthToken;
  const listed = await env.cli(["token", "list"], { timeout: 60_000 });
  const labelled = (
    listed.json as { tokens: readonly { id: string; label?: string }[] }
  ).tokens.filter((token) => token.label === PROFILE_TOKEN_LABEL);
  const tokenId = labelled[0]?.id;
  if (labelled.length !== 1 || tokenId === undefined) {
    throw new Error(
      `expected one "${PROFILE_TOKEN_LABEL}" token, found ${String(labelled.length)}`,
    );
  }
  const home = await mkdtemp(join(tmpdir(), `simlock-ad-${name}-`));
  const entry = agentDeviceEntry();
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_DEVICE_")),
  );
  const childEnv: NodeJS.ProcessEnv = {
    ...inherited,
    HOME: home,
    AGENT_DEVICE_STATE_DIR: home,
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
  };
  const background = new Set<CliBackgroundHandle>();
  const agent: Agent = {
    name,
    home,
    token: secret,
    tokenId,
    async run(args, options = {}) {
      const result = await cli(
        ["--json", ...args, ...(options.flags ?? []), "--session", name],
        childEnv,
        {
          entry,
          timeout: options.timeout ?? 60_000,
        },
      );
      return parseResult(result.code, result.stdout, result.stderr);
    },
    start(args) {
      const handle = cliBackground(["--json", ...args, "--session", name], childEnv, { entry });
      background.add(handle);
      return handle;
    },
  };
  made.push({ env, agent, background, keepToken: true });
  const connected = await agent.run(["connect", "--remote-config", profilePath]);
  if (connected.code !== 0) {
    throw new Error(`agent-device connect failed: ${connected.stdout}\n${connected.stderr}`);
  }
  return agent;
}

export async function cleanupAgents(): Promise<void> {
  const agents = made.splice(0);
  await Promise.allSettled(
    agents.map(async ({ env, agent, background, keepToken }) => {
      for (const handle of background) handle.kill("SIGKILL");
      await Promise.all(
        [...background].map((handle) => handle.waitForExit(10_000).catch(() => undefined)),
      );
      await agent.run(["disconnect"], { timeout: 60_000 }).catch(() => undefined);
      if (keepToken !== true) {
        await env
          .cli(["token", "revoke", agent.tokenId], { timeout: 30_000 })
          .catch(() => undefined);
      }
      await rm(agent.home, { force: true, recursive: true });
    }),
  );
}

// why: vitest resolves hooks from the call stack active during collection, so this is registered
// once at module scope; a test that times out never reaches its own cleanup.
afterEach(async () => {
  await cleanupAgents();
}, 120_000);

export async function waitForAgentDevice(env: SharedTestEnv, token: string): Promise<void> {
  let last = "no answer";
  await waitFor(
    async () => {
      try {
        const response = await fetch(`${proxyUrl(env)}/health`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const text = await response.text();
        if (response.status < 200 || response.status > 299) {
          last = `HTTP ${response.status}: ${text}`;
          return false;
        }
        return (JSON.parse(text) as { ok?: unknown }).ok === true;
      } catch {
        return false;
      }
    },
    {
      timeout: 60_000,
      interval: 500,
      label: () => `the agent-device daemon answers /health (last reply: ${last})`,
    },
  );
}

const RUNNER_BUILT = [
  "agent-device: built the iOS runner in ",
  "agent-device: the iOS runner is already built",
];

/** why: a runner that was built again differs in its products folder or in the digest. */
export interface BuiltRunner {
  readonly xctestrunDigest?: string;
  readonly xctestrunPath?: string;
}

interface RunnerCache {
  readonly artifacts?: BuiltRunner;
  readonly packageVersion?: string;
  readonly xcodeVersion?: string;
}

/** why: the build at start (#2268) is background work with no reply to wait on, so it is read from the worker's log, from the runner cache agent-device keeps in the user's home, and from the build folder, which must hold no simulator set. */
export async function assertRunnerPrebuilt(
  env: Pick<SharedTestEnv, "home" | "logPath">,
  entry: string,
): Promise<readonly BuiltRunner[]> {
  await waitFor(
    async () => {
      const log = await readFile(env.logPath, "utf8");
      return RUNNER_BUILT.some((line) => log.includes(line));
    },
    { interval: 2_000, label: "the worker's log says the iOS runner is built", timeout: 600_000 },
  );
  const folder = await readdir(join(env.home, "agent-device-runner-build"));
  expect(folder.sort(), "the build folder holds no simulator set").toEqual([
    "config.json",
    "state",
  ]);
  return builtRunners(entry);
}

/** why: the runners cached for this agent-device and the selected Xcode, of which an `open` uses one; an `open` that builds changes this list. */
export async function builtRunners(entry: string): Promise<readonly BuiltRunner[]> {
  const agentDevice = execFileSync(process.execPath, [entry, "--version"], {
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  const xcode = /^Xcode (\S+)/.exec(
    execFileSync("xcodebuild", ["-version"], { encoding: "utf8", timeout: 60_000 }),
  )?.[1];
  const derived = join(homedir(), ".agent-device", "apple-runner", "derived", "ios-simulator");
  const caches: readonly RunnerCache[] = await Promise.all(
    (await readdir(derived)).map(async (name) => {
      try {
        return JSON.parse(
          await readFile(join(derived, name, ".agent-device-runner-cache.json"), "utf8"),
        ) as RunnerCache;
      } catch {
        return {};
      }
    }),
  );
  const found = caches.flatMap(({ artifacts, packageVersion, xcodeVersion }) =>
    artifacts !== undefined && packageVersion === agentDevice && xcodeVersion === xcode
      ? [artifacts]
      : [],
  );
  expect(
    found,
    `a runner cache for agent-device ${agentDevice} and Xcode ${String(xcode)}`,
  ).not.toEqual([]);
  return found;
}
