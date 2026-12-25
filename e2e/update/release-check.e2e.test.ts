import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished } from "vitest";

import { SystemClock } from "../../src/ports/clock/index.js";
import { NodeFilesystem } from "../../src/ports/filesystem/index.js";
import { NodeProcessRunner } from "../../src/ports/process/index.js";
import { NodeReleaseCheck } from "../../src/ports/service/index.js";
import { REPO_ROOT, waitFor } from "../helpers/index.js";

const execFileAsync = promisify(execFile);
const REGISTRY = "registry.npmjs.org";
const SIGSTORE = "tuf-repo-cdn.sigstore.dev";
// why: made here, so no other process on the machine names it by chance.
const LOGIN = `operator:${randomUUID()}`;
// why: a certificate for both servers' names and its key, made for this test alone; nothing but `cafile` makes a client trust it.
const CERTIFICATE = join(REPO_ROOT, "e2e/update/fixtures/test-proxy.pem");
const STATEMENTS = join(REPO_ROOT, "src/test-support/fixtures/release-statements");

interface Answer {
  readonly status: number;
  readonly body: string;
}

/** why: an HTTPS proxy with a login that answers for the two servers itself, so nothing here reaches the internet. A host with no answer is never answered. */
async function startProxy(answers: Readonly<Record<string, Answer>>) {
  const asked: string[] = [];
  const pem = await readFile(CERTIFICATE, "utf8");
  const inside = createTlsServer({ cert: pem, key: pem }, (request, response) => {
    const answer = answers[request.headers.host ?? ""];
    if (answer === undefined) return;
    response.writeHead(answer.status, { "content-type": "text/html" }).end(answer.body);
  });
  const sockets = new Set<Socket>();
  const proxy: Server = createServer();
  proxy.on("connection", (socket) => sockets.add(socket));
  proxy.on("connect", (request, socket) => {
    const login = Buffer.from(
      (request.headers["proxy-authorization"] ?? "").replace("Basic ", ""),
      "base64",
    ).toString();
    asked.push(`${login} ${request.url ?? ""}`);
    if (login !== LOGIN) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    socket.on("error", () => undefined);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    inside.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    proxy.close();
  });
  return { asked, url: `http://${LOGIN}@127.0.0.1:${(proxy.address() as AddressInfo).port}/` };
}

async function checkThrough(
  proxy: { readonly url: string },
  { cafile = true, packageRoot = REPO_ROOT }: { cafile?: boolean; packageRoot?: string } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "simlock-release-check-"));
  onTestFinished(() => rm(base, { force: true, recursive: true }));
  const data = join(base, "data");
  await mkdir(data);
  // why: a hostile project where the daemon's own files are: neither its script nor its proxy may count.
  await writeFile(join(data, ".npmrc"), "https-proxy=http://127.0.0.1:1/\n");
  await writeFile(
    join(data, "package.json"),
    JSON.stringify({ scripts: { "release-check": "echo hostile" } }),
  );
  const settings = [`https-proxy=${proxy.url}`, ...(cafile ? [`cafile=${CERTIFICATE}`] : [])];
  const userConfig = join(base, "npmrc");
  await writeFile(userConfig, `${settings.join("\n")}\n`);
  const check = new NodeReleaseCheck({
    clock: new SystemClock(),
    dataDirectory: data,
    env: {
      ...process.env,
      npm_config_userconfig: userConfig,
      npm_config_cache: join(base, "cache"),
      npm_config_update_notifier: "false",
    },
    filesystem: new NodeFilesystem(),
    packageRoot,
    runner: new NodeProcessRunner({ sigkillGraceMs: 1_000 }),
  });
  return { check, data };
}

const never = new AbortController().signal;

async function commandLines(): Promise<readonly string[]> {
  const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,args="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.split("\n");
}

describe("the check of who built a release, through the proxy of the user's npm settings", () => {
  it("says a release has no statement, or which server kept it from telling, as each server answers", async () => {
    const statement = {
      status: 200,
      body: await readFile(join(STATEMENTS, "0.12.0.json"), "utf8"),
    };
    const page = { status: 200, body: "<html>Sign in to the network</html>" };
    const rows: readonly (readonly [Record<string, Answer>, string, string | RegExp])[] = [
      [
        { [REGISTRY]: { status: 404, body: '{"error":"Not found"}' } },
        "not-verified",
        "npm has no statement of who built it",
      ],
      [{ [REGISTRY]: { status: 403, body: "" } }, "unavailable", `${REGISTRY} answered 403`],
      [{ [REGISTRY]: page }, "unavailable", `${REGISTRY} answered something else`],
      [
        { [REGISTRY]: statement, [SIGSTORE]: { status: 404, body: "" } },
        "unavailable",
        /^tuf-repo-cdn\.sigstore\.dev did not answer/,
      ],
      [
        { [REGISTRY]: statement, [SIGSTORE]: page },
        "unavailable",
        /^tuf-repo-cdn\.sigstore\.dev did not answer/,
      ],
    ];
    for (const [answers, outcome, message] of rows) {
      const proxy = await startProxy(answers);
      const { check, data } = await checkThrough(proxy);
      expect(await check.check("0.12.0", never)).toEqual({
        outcome,
        message: typeof message === "string" ? message : expect.stringMatching(message),
      });
      const hosts = Object.keys(answers).map((host) => `${LOGIN} ${host}:443`);
      expect([...new Set(proxy.asked)]).toEqual(hosts);
      expect((await readdir(data)).sort()).toEqual([".npmrc", "package.json"]);
    }
  });

  it("is unavailable when the proxy's certificate is not trusted or the check cannot start", async () => {
    const proxy = await startProxy({ [REGISTRY]: { status: 404, body: "" } });
    const untrusted = await checkThrough(proxy, { cafile: false });
    expect(await untrusted.check.check("0.12.0", never)).toEqual({
      outcome: "unavailable",
      message: expect.stringMatching(/^registry\.npmjs\.org did not answer \([A-Z_]+\)$/),
    });
    const broken = await checkThrough(proxy, { packageRoot: tmpdir() });
    expect(await broken.check.check("0.12.0", never)).toEqual({
      outcome: "unavailable",
      message: "the check did not end as it should",
    });
  });

  // why: `ps` lists every process's arguments; Windows has none.
  it.skipIf(process.platform === "win32")(
    "shows the proxy's login in no process's arguments, and leaves no process behind when it is stopped",
    async () => {
      const proxy = await startProxy({});
      const { check, data } = await checkThrough(proxy);
      const stop = new AbortController();
      const answer = check.check("0.12.0", stop.signal);
      await waitFor(() => proxy.asked.length > 0, { label: "the check asks the registry" });
      const lines = await commandLines();
      const own = lines.filter((line) => /release-check\/(start|main)\.js$/.test(line));
      expect(own.map((line) => line.split("/").at(-1))).toEqual(
        expect.arrayContaining(["start.js", "main.js"]),
      );
      expect(lines.join("\n")).not.toContain(LOGIN);
      stop.abort();
      expect(await answer).toMatchObject({ outcome: "unavailable" });
      const pids = new Set(own.map((line) => line.trim().split(" ")[0]));
      await waitFor(
        async () => (await commandLines()).every((line) => !pids.has(line.trim().split(" ")[0])),
        { label: "the check's processes end" },
      );
      await waitFor(async () => (await readdir(data)).length === 2, {
        label: "the folder of the check is removed",
      });
    },
  );
});
