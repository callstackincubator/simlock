// why: an `npx simlock` on the Mac of `test-setup.ts`: the copy in npm's cache runs first, and the
// global one is a second run of the CLI on the same machine, as the new process is.
import { dirname, join } from "node:path";

import type { FakeTerminal } from "../ports/host/index.js";
import type { NpmOutcome } from "../ports/service/index.js";
import { TestMac, type Visit } from "./test-setup.js";
import type { CopyAccess } from "./types.js";

export const GLOBAL = "/opt/node/lib/node_modules/simlock";
const CACHED = "/Users/me/.npm/_npx/3f9c/node_modules/simlock";
const MAIN = `${GLOBAL}/dist/cli/main.js`;
const VERSION = "1.2.3";

export interface NpxOptions {
  /** why: the version of the global copy there is. */
  readonly installed?: string;
  readonly viaNpx?: boolean;
  /** why: the folder of the copy that npx runs. */
  readonly from?: string;
}

export class NpxMac {
  /** why: npm's own answer to an install, in place of one that works. */
  installFails: string | undefined;
  failsWithPart = false;
  /** why: npm's own setting `bin-links`. */
  binLinks = true;
  /** why: the version `simlock update` leaves, and its exit code. */
  update = { code: 0, to: VERSION };
  /** why: runs while npm installs. */
  onInstall: () => void = () => undefined;
  /** why: what an npm that is stopped leaves; `all` is one that was done before. */
  stopLeaves: "all" | "nothing" | "part" = "all";
  /** why: runs while `simlock update` does. */
  onUpdate: () => void = () => undefined;
  readonly npmRuns: string[] = [];
  /** why: each run of the global copy, as its command line. */
  readonly runs: string[] = [];
  /** why: what the setup in the global copy printed. */
  installed: Visit | undefined;
  #terminal: FakeTerminal | undefined;

  private constructor(readonly mac: TestMac) {}

  static async create({
    from = CACHED,
    installed,
    viaNpx = true,
  }: NpxOptions = {}): Promise<NpxMac> {
    const mac = await TestMac.create({ launcher: false, fromNpx: from.includes("_npx") });
    const npx = new NpxMac(mac);
    await mac.put(
      join(from, "package.json"),
      JSON.stringify({ name: "simlock", version: VERSION }),
    );
    await mac.put("/opt/node/bin/npm");
    if (installed !== undefined) await npx.#put(installed);
    mac.main = join(from, "dist/daemon/main.js");
    mac.shell = { PATH: "/opt/node/bin:/usr/bin" };
    mac.copy = npx.#access(from, { viaNpx, continued: undefined });
    return npx;
  }

  /** why: a copy that pnpm, yarn or another Node put on PATH before npm's. */
  async putOther(): Promise<string> {
    const other = "/Users/me/Library/pnpm/simlock";
    await this.mac.put(other);
    this.mac.shell = { PATH: `/Users/me/Library/pnpm:${this.mac.shell.PATH ?? ""}` };
    if (this.mac.copy !== undefined) {
      this.mac.copy = { ...this.mac.copy, path: this.mac.shell.PATH ?? "" };
    }
    return other;
  }

  /** why: the version of the global copy now. */
  async version(): Promise<string | undefined> {
    const file = join(GLOBAL, "package.json");
    if (!(await this.mac.filesystem.exists(file))) return undefined;
    return (JSON.parse(await this.mac.filesystem.readFile(file)) as { version: string }).version;
  }

  async #put(version: string): Promise<void> {
    await this.mac.put(join(GLOBAL, "package.json"), JSON.stringify({ name: "simlock", version }));
    await this.mac.put(join(GLOBAL, "dist/daemon/main.js"));
    await this.mac.put(join(GLOBAL, "dist/cli/main.js"));
    await this.mac.filesystem.mkdirp("/opt/node/bin");
    await this.mac.filesystem.rm("/opt/node/bin/simlock");
    if (this.binLinks) await this.mac.filesystem.symlink(MAIN, "/opt/node/bin/simlock");
  }

  #access(root: string, state: Pick<CopyAccess, "continued" | "viaNpx">): CopyAccess {
    return {
      ...state,
      packageRoot: root,
      version: async () => VERSION,
      path: this.mac.shell.PATH ?? "",
      npm: async () => ({
        view: async () => ({ ok: false, message: "no registry" }),
        globalRoot: async () => ({ ok: true, output: dirname(GLOBAL) }),
        install: async (spec, { stop } = {}): Promise<NpmOutcome> => {
          this.npmRuns.push(`i -g ${spec}`);
          this.onInstall();
          if (stop?.aborted === true && this.stopLeaves !== "all") {
            if (this.stopLeaves === "part") await this.mac.put(join(GLOBAL, "dist/cli/main.js"));
            return { ok: false, message: "npm was ended" };
          }
          if (this.failsWithPart) await this.mac.put(MAIN);
          if (this.installFails !== undefined) return { ok: false, message: this.installFails };
          await this.#put(spec.replace("simlock@", ""));
          return { ok: true, output: "" };
        },
      }),
      run: async (packageRoot, args, options) => {
        this.runs.push([...args, ...(options?.stdout ? [`> ${options.stdout}`] : [])].join(" "));
        if (packageRoot !== GLOBAL) throw new Error(`${packageRoot} is no installed copy`);
        if (args.includes("update")) {
          this.onUpdate();
          await this.#put(this.update.to);
          return this.update.code;
        }
        // why: two programs that read one terminal take each other's keys.
        if (this.#terminal?.raw) throw new Error("The terminal is still read");
        const { mac } = this;
        mac.fromNpx = false;
        mac.main = join(GLOBAL, "dist/daemon/main.js");
        mac.copy = this.#access(GLOBAL, { viaNpx: false, continued: options?.continued });
        this.installed = await mac.run(args, this.#terminal);
        return this.installed.code;
      },
    };
  }

  /** why: the installed copy, started by hand after the setup that npx began. */
  newShell(): void {
    this.mac.copy = this.#access(GLOBAL, { viaNpx: false, continued: undefined });
  }

  /** why: `npx simlock` with these arguments. */
  run(argv: readonly string[], terminal?: FakeTerminal): Promise<Visit> {
    this.#terminal = terminal;
    return this.mac.run(argv, terminal);
  }
}
