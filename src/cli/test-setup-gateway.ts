// why: the second daemon of a `TestMac`: a gateway with its own folder, service, settings and tokens. It
// ties a join token to the first worker that uses it, and a worker to one live token, as the real one does.
import { join } from "node:path";

import type { SimlockAdminClient, StatusGetOutput } from "../admin/index.js";
import { consoleUrlField } from "../contract/grammar/index.js";
import { FakeHttpJsonClient } from "../ports/http/index.js";
import { IpcError } from "../ports/link/index.js";
import { FakeTcpListenerFactory } from "../ports/tcp/index.js";
import { LaunchdServiceManager, serviceDefinition } from "../ports/service/index.js";
import { FakeLaunchd, SkippingClock } from "../ports/service/testing.js";
import type { CliEnvironment } from "./index.js";
import { EMPTY_STATUS, fakeClient } from "./test-index.js";
import { HOME, MAIN, NODE, type SecondDaemon, type TestMac, WORKER_ID } from "./test-setup.js";

const ROOT = join(HOME, ".simlock");
const FOLDER = join(ROOT, "gateway");
export const GATEWAY_CONFIG = join(FOLDER, "config.json");
export const GATEWAY_PLIST = join(
  HOME,
  "Library",
  "LaunchAgents",
  "com.callstack.simlock.gateway.plist",
);

interface Token {
  readonly id: string;
  readonly role: "operator" | "worker" | "agent" | "viewer";
  readonly label: string | undefined;
  readonly secret: string;
  workerId?: string;
}

export class TestOwnGateway implements SecondDaemon {
  readonly launchd: FakeLaunchd;
  readonly tokens: Token[] = [];
  /** why: every token there ever was, since a revoked one is out of `tokens`. */
  readonly made: Token[] = [];
  readonly calls: string[] = [];
  readonly http = new FakeHttpJsonClient();
  readonly #manager: LaunchdServiceManager;
  #spawned = false;
  #up = false;
  /** why: the address of the gateway that runs, which its settings file may no longer name. */
  #port = 0;
  #host = "";
  starts = 0;
  /** why: as `hangsFrom` and `dials` of the worker. */
  hangsFrom: number | undefined;
  dials = 0;
  /** why: whether the worker's last dial ended at this gateway, whatever address it used. */
  #reached = false;
  /** why: false is a gateway that turns this machine's worker away whatever its token. */
  takes = true;
  startFails: Error | undefined;
  refuses: Error | undefined;
  /** why: false is a gateway that does not list a worker it has yet. */
  lists: () => boolean = () => true;
  /** why: when this gateway last had the worker that it does not have now. Absent for a gateway that started since, which has no record of it. */
  lastSeenAt: number | undefined;
  /** why: runs when a token was made, before the command has the answer. */
  onToken: (token: Token) => void | Promise<void> = () => undefined;
  onWorker: () => void = () => undefined;
  /** why: runs when a token is about to be revoked. */
  onRevoke: () => void = () => undefined;
  /** why: the ports of this machine, some held by other programs. */
  readonly ports = new FakeTcpListenerFactory();

  constructor(private readonly mac: TestMac) {
    this.launchd = new FakeLaunchd(mac.filesystem);
    this.launchd.onStart = () => this.#started();
    this.#manager = new LaunchdServiceManager({
      runner: this.launchd,
      filesystem: mac.filesystem,
      uid: 501,
      clock: new SkippingClock(),
    });
    mac.second = this;
  }

  get url(): string {
    return `http://127.0.0.1:${String(this.#port)}`;
  }

  answers(
    url: string,
    answer: { status: number; body: unknown } = { status: 200, body: { ok: true } },
  ): void {
    this.http.answers.set(url, answer);
  }

  present(): Promise<boolean> {
    return this.mac.filesystem.exists(join(FOLDER, "instance.json"));
  }

  async running(): Promise<boolean> {
    return this.#spawned || (await this.mac.filesystem.exists(join(FOLDER, "daemon.sock")));
  }

  async stop(): Promise<void> {
    this.#spawned = false;
    this.#up = false;
    await this.launchd.stopJob("gui/501/com.callstack.simlock.gateway");
  }

  addToken(token: Omit<Token, "id">): Token {
    const made = { ...token, id: `tok_${String(this.made.length + 1)}` };
    this.tokens.push(made);
    this.made.push(made);
    return made;
  }

  async #http(): Promise<{ readonly host: string; readonly port: number }> {
    const usual = { host: "127.0.0.1", port: 4700 };
    if (!(await this.mac.filesystem.exists(GATEWAY_CONFIG))) return usual;
    const file = JSON.parse(await this.mac.filesystem.readFile(GATEWAY_CONFIG)) as {
      http?: { host?: string; port?: number };
    };
    return { ...usual, ...file.http };
  }

  async #started(): Promise<void> {
    this.starts += 1;
    this.#up = true;
    ({ host: this.#host, port: this.#port } = await this.#http());
    this.answers(`${this.url}/v1/healthz`);
    const { url } = this;
    this.mac.gateways.set(url.replace("http", "ws"), (secret) => {
      this.onWorker();
      // why: a gateway that stopped or moved does not answer at its old address any more.
      if (!this.#up || url !== this.url) return { state: "unreachable", reason: "ECONNREFUSED" };
      return this.#uplink(secret);
    });
    await this.mac.put(join(FOLDER, "instance.json"), "{}");
  }

  #uplink(secret: string): { readonly state: "connected" | "refused"; readonly reason?: string } {
    const token = this.tokens.find((known) => known.secret === secret);
    if (token === undefined) return { state: "refused", reason: "it does not know this token" };
    const other = this.tokens.some(({ id, workerId }) => workerId === WORKER_ID && id !== token.id);
    if (!this.takes || other)
      return { state: "refused", reason: "it has another token (HTTP 403)" };
    token.workerId = WORKER_ID;
    this.#reached = true;
    return { state: "connected" };
  }

  #hangs(): boolean {
    this.dials += 1;
    return this.hangsFrom !== undefined && this.dials >= this.hangsFrom;
  }

  #client(): SimlockAdminClient {
    const answer =
      <In extends unknown[], Out>(name: string, call: (...input: In) => Promise<Out>) =>
      async (...input: In): Promise<Out> => {
        if (this.refuses !== undefined) throw this.refuses;
        this.calls.push(name);
        return call(...input);
      };
    const view = ({ secret: _secret, ...token }: Token) => ({ ...token, createdAt: 0 });
    return fakeClient({
      getStatus: answer("status", async () => {
        const daemon = { ...EMPTY_STATUS.daemon, mode: "gateway", consoleUrl: `${this.url}/` };
        return { ...EMPTY_STATUS, daemon } as unknown as StatusGetOutput;
      }),
      getSettings: answer("settings", async () => ({
        rows: [
          { key: "http.host", running: this.#host, saved: (await this.#http()).host },
        ] as never,
        consoleUrl: null,
        ...consoleUrlField({ enabled: true, ...(await this.#http()) }),
      })),
      listTokens: answer("tokens", async () => ({ tokens: this.tokens.map(view) }) as never),
      createToken: answer("create", async ({ label, role }) => {
        const token = this.addToken({
          role,
          label,
          secret: `slk_secret-${String(this.made.length + 1)}`,
        });
        await this.onToken(token);
        return { secret: token.secret, token: view(token) } as never;
      }),
      revokeToken: answer("revoke", async ({ id }) => {
        this.onRevoke();
        const index = this.tokens.findIndex((token) => token.id === id);
        if (index >= 0) this.tokens.splice(index, 1);
        return { revoked: index >= 0 };
      }),
      listWorkers: answer("workers", async () => {
        this.#reached = false;
        this.mac.gatewayNow();
        const connected = (await this.mac.running()) && this.#reached;
        const [connection, lastSeenAt] =
          connected && this.lists()
            ? ["connected", this.mac.clock.now()]
            : ["disconnected", this.lastSeenAt];
        return {
          workers: lastSeenAt === undefined ? [] : [{ id: WORKER_ID, connection, lastSeenAt }],
        } as never;
      }),
      updateDaemon: async () => ({ update: null }) as never,
      stopDaemon: async () => {
        this.calls.push("stop");
        await this.stop();
        return { stopping: true };
      },
    });
  }

  /** why: a gateway answers a worker's token with 403 and one it does not know with 401. */
  worker(base: CliEnvironment): CliEnvironment {
    const known = (token: string | undefined) => this.tokens.some(({ secret }) => secret === token);
    return {
      ...base,
      tcpListeners: this.ports,
      httpJson: {
        get: async (url, token) => {
          if (url !== `${this.url}/v1/identity`) return this.http.get(url, token);
          this.http.requests.push({ url, token });
          return { status: known(token) ? 403 : 401, body: {} };
        },
      },
    };
  }

  environment(base: CliEnvironment): CliEnvironment {
    const { filesystem } = this.mac;
    const definition = () =>
      serviceDefinition({
        manager: "launchd",
        role: "gateway",
        root: ROOT,
        dataDirectory: FOLDER,
        home: HOME,
        nodePath: NODE,
        mainPath: MAIN,
        env: this.mac.shell,
      });
    const { service } = base;
    if (service === undefined) throw new Error("No service of the worker to start from");
    return {
      ...this.worker(base),
      configPath: GATEWAY_CONFIG,
      readConfigFile: async () => ({}),
      daemonHome: { ...base.daemonHome, role: "gateway", dataDirectory: FOLDER },
      connectExistingAdmin: async (resolveCredential, { signal } = {}) => {
        await resolveCredential();
        if (signal?.aborted === true) throw new Error("Aborted");
        if (!(await this.running()))
          throw new IpcError("endpoint-not-found", "No daemon", undefined);
        if (this.#hangs()) return this.mac.silence(signal);
        return this.#client();
      },
      connectAdmin: async (resolveCredential, { signal } = {}) => {
        await resolveCredential();
        if (signal?.aborted === true) throw new Error("Aborted");
        if (this.#hangs()) return this.mac.silence(signal);
        if (this.startFails !== undefined) throw this.startFails;
        if (!(await this.running())) {
          if ((await this.#manager.state(definition())).state === "installed") {
            await this.#manager.start(definition());
          } else {
            this.#spawned = true;
            await this.#started();
          }
        }
        return this.#client();
      },
      daemonEndpointPresent: async () => this.running(),
      service: {
        ...service,
        manager: this.#manager,
        definition: async () => definition(),
        updater: async () => undefined,
        restart: async () => undefined,
      },
      filesystem,
    };
  }
}
