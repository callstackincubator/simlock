import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeStdinLine } from "../ports/host/index.js";
import { runCli } from "./index.js";
import { EMPTY_STATUS, fakeClient, outputCapture } from "./test-index.js";
import { FakeFarm } from "./test-remote.js";

const FARM = "https://farm.example.com";
const SECRET = "slk_from_the_source";

interface Setup {
  readonly files?: Readonly<Record<string, string>>;
  readonly stdin?: FakeStdinLine;
}

async function session({ files = { "/work/project/token": SECRET }, stdin }: Setup = {}) {
  const filesystem = new MemoryFilesystem();
  for (const directory of ["/work/project/folder", "/home/operator"]) {
    await filesystem.mkdirp(directory);
  }
  for (const [path, contents] of Object.entries(files)) {
    await filesystem.writeFileAtomic(path, contents, { mode: 0o600 });
  }
  const clock = new FakeClock(0);
  const farm = new FakeFarm({ "status.get": () => EMPTY_STATUS });
  const output = outputCapture();
  const local: (string | undefined)[] = [];
  const passed: string[][] = [];
  const mcp = vi.fn(async (_options: { readonly remote?: { readonly token: string } }) => {});
  const connectAdmin = async (resolveCredential: () => Promise<string | undefined>) => {
    local.push(await resolveCredential());
    return fakeClient({
      getStatus: async () => EMPTY_STATUS,
      resolvePassthrough: async ({ args }: { args: string[] }) => {
        passed.push(args);
        return { args, command: "adb", env: {} };
      },
    } as never);
  };
  const environment = output.environmentWith({
    adminTokenFromEnv: "admin-from-environment",
    clock,
    connectAdmin,
    connectExistingAdmin: connectAdmin,
    filesystem,
    runMcpStdio: mcp,
    runPassthrough: async () => 0,
    stdinLine: stdin ?? new FakeStdinLine(`${SECRET}\nthe tool's own input`),
    tunnelToken: "farm-from-environment",
    webSocket: farm,
  });
  return {
    clock,
    farm,
    filesystem,
    local,
    mcp,
    output,
    passed,
    run: (argv: readonly string[]) => runCli(argv, environment),
    sent: () => farm.connections.map(({ options }) => options.headers),
  };
}

describe("CLI: a token from a file or from stdin", () => {
  it("sends the token --token-file or --token - names, over both environment variables, to this machine's daemon, to a farm, from a tunnel and from the MCP server", async () => {
    const forms = [
      ["--token-file", "token"],
      ["--token-file=token"],
      ["--token", "-"],
      ["--token=-"],
    ];
    for (const form of forms) {
      const local = await session();
      expect(await local.run([...form, "status", "--json"]), form.join(" ")).toBe(0);
      expect(local.local).toEqual([SECRET]);
      expect(local.output.stderr).toBe("");

      const remote = await session();
      expect(await remote.run(["status", "--json", "--url", FARM, ...form])).toBe(0);
      expect(remote.sent()).toEqual([{ authorization: `Bearer ${SECRET}` }]);
      expect(remote.local).toEqual([]);

      const tunnel = await session();
      void tunnel.run(["tunnel", "reverse", "5173", "--lease", "L1", "--url", FARM, ...form]);
      await vi.waitFor(() =>
        expect(tunnel.sent()).toEqual([
          expect.objectContaining({ authorization: `Bearer ${SECRET}` }),
        ]),
      );
    }

    const server = await session();
    expect(await server.run(["mcp", "--url", FARM, "--token-file", "token"])).toBe(0);
    expect(server.mcp.mock.calls[0]?.[0].remote?.token).toBe(SECRET);
  });

  it("finds a relative path, an absolute one and one under ~, and takes the token without its line ending, byte order mark or surrounding blanks", async () => {
    for (const path of ["token", "./token", "/work/project/token"]) {
      const { local, run } = await session();
      expect(await run(["status", "--json", "--token-file", path]), path).toBe(0);
      expect(local).toEqual([SECRET]);
    }
    const home = await session({ files: { "/home/operator/token": SECRET } });
    expect(await home.run(["status", "--json", "--token-file=~/token"])).toBe(0);
    expect(home.local).toEqual([SECRET]);

    const longest = "t".repeat(4096);
    for (const [contents, token] of [
      [`${SECRET}\n`, SECRET],
      [`${SECRET}\r\n`, SECRET],
      [`\uFEFF  ${SECRET} \n\n`, SECRET],
      [longest, longest],
    ] as const) {
      const file = await session({ files: { "/work/project/token": contents } });
      expect(await file.run(["status", "--json", "--token-file", "token"])).toBe(0);
      expect(file.local, JSON.stringify(contents.slice(0, 40))).toEqual([token]);
    }
    const piped = await session({ stdin: new FakeStdinLine(`${SECRET}\r\nmore`) });
    expect(await piped.run(["status", "--json", "--token", "-"])).toBe(0);
    expect(piped.local).toEqual([SECRET]);
  });

  it("refuses with one USAGE line that names neither the token nor the path, before any connection, whatever holds no single token", async () => {
    const accepted = await session();
    expect(await accepted.run(["status", "--json", "--token-file", "token"])).toBe(0);

    const file = (contents: string): Setup => ({ files: { "/work/project/token": contents } });
    const failing = (code: string): Setup => ({
      stdin: new FakeStdinLine(Object.assign(new Error(`${code}: ${SECRET}`), { code })),
    });
    const stdin = (contents: string, terminal = false): Setup => ({
      stdin: new FakeStdinLine(contents, terminal),
    });
    const cases: readonly (readonly [readonly string[], Setup, string])[] = [
      [["--token-file", SECRET], {}, "cannot be read: no such file"],
      [["--token-file", "folder"], {}, "cannot be read: it is a directory"],
      [["--token-file="], {}, "--token-file requires a value"],
      [["--token-file"], {}, "--token-file requires a value"],
      [["--token-file", "token"], file(""), "is empty"],
      [["--token-file", "token"], file(" \r\n\n"), "is empty"],
      [["--token-file", "token"], file(SECRET.padEnd(4097, "x")), "is over 4 KiB"],
      [["--token-file", "token"], file(`${SECRET}\nslk_other`), "on one line"],
      [["--token-file", "token"], file(`token: ${SECRET}`), "with no spaces"],
      [["--token-file", "token"], file(`${SECRET}é`), "as plain text"],
      [["--token-file", "token", "--token", SECRET], {}, "cannot be used together"],
      [["--token-file", "token", "--token", "-"], {}, "cannot be used together"],
      [["--token", "-"], stdin(""), "is empty"],
      [["--token", "-"], stdin(`\n${SECRET}`), "is empty"],
      [["--token", "-"], stdin(SECRET.padEnd(4097, "x")), "is over 4 KiB"],
      [["--token", "-"], failing("EISDIR"), "from stdin: it is a directory"],
      [["--token", "-"], failing("EIO"), "from stdin: EIO"],
      [["--token-file", "/dev/stdin"], failing("EISDIR"), "from stdin: it is a directory"],
      [["--token", "-"], stdin(SECRET, true), "stdin is a terminal"],
      [["--token-file", "/dev/stdin"], stdin(SECRET, true), "stdin is a terminal"],
    ];
    for (const [flags, setup, message] of cases) {
      const { farm, local, output, run } = await session(setup);
      const name = `${flags.join(" ").slice(0, 40)}: ${message}`;
      expect(await run(["status", "--url", FARM, ...flags]), name).toBe(2);
      expect(output.stderr.trim().split("\n"), name).toHaveLength(1);
      expect(JSON.parse(output.stderr), name).toEqual({
        error: { code: "USAGE", message: expect.stringContaining(message) },
      });
      expect(output.stderr, name).not.toContain(SECRET);
      expect([...local, ...farm.connections], name).toEqual([]);
    }

    const locked = await session();
    locked.filesystem.defineFailure("/work/project/token", "EACCES");
    expect(await locked.run(["status", "--token-file", "token"])).toBe(2);
    expect(locked.output.stderr).toContain("cannot be read: permission denied");
  });

  it("refuses the token on stdin for a command that reads stdin itself, takes it from a file there, and gives a passthrough without --stdin its own arguments", async () => {
    const readers: [string[], string][] = [
      [["adb", "--stdin", "shell", "cat"], "simlock adb --stdin"],
      [["simctl", "--lease", "L1", "--stdin", "list"], "simlock simctl --stdin"],
      [["mcp"], "simlock mcp"],
    ];
    for (const [argv, name] of readers) {
      for (const form of [
        ["--token", "-"],
        ["--token-file", "/dev/stdin"],
      ]) {
        const refused = await session();
        expect(await refused.run([...argv, ...form]), name).toBe(2);
        expect(refused.output.stderr).toContain(`\`${name}\` reads stdin itself`);
        expect(refused.local).toEqual([]);
        expect(refused.mcp).not.toHaveBeenCalled();
      }
      const fromFile = await session();
      expect(await fromFile.run([...argv, "--token-file", "token"]), name).toBe(0);
    }

    const tool = await session();
    expect(await tool.run(["--token", "-", "adb", "shell", "read", "--stdin", "-h"])).toBe(0);
    expect(tool.passed).toEqual([["shell", "read", "--stdin", "-h"]]);
    expect(tool.local).toEqual([SECRET]);
  });

  it("writes one notice for a file other users can read, through a link too, and one after 5 s of waiting for a token nobody sends; a request for help waits for none", async () => {
    for (const mode of [0o644, 0o640, 0o604]) {
      const open = await session();
      open.filesystem.defineAttributes("/work/project/token", { mode });
      open.filesystem.defineSymlink("/work/project/link", "/work/project/token");
      expect(await open.run(["status", "--json", "--token-file", "link"])).toBe(0);
      expect(open.local).toEqual([SECRET]);
      expect(JSON.parse(open.output.stderr)).toEqual({
        notice: `the mode of the file --token-file names (${mode.toString(8)}) lets other users read the token; \`chmod 600\` it`,
      });
    }

    const silent = new FakeStdinLine(undefined);
    const read = vi.spyOn(silent, "read");
    const waiting = await session({ stdin: silent });
    void waiting.run(["status", "--token", "-"]);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    waiting.clock.advance(4999);
    expect(waiting.output.stderr).toBe("");
    waiting.clock.advance(1);
    expect(JSON.parse(waiting.output.stderr)).toEqual({
      notice: "waiting for the token from stdin",
    });

    const help = await session({ stdin: new FakeStdinLine(undefined) });
    expect(await help.run(["whoami", "--help", "--token", "-"])).toBe(0);
    expect(help.output.stdout).toContain("Usage: simlock whoami");
  });
});
