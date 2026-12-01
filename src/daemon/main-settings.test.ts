import { afterEach, describe, expect, it } from "vitest";
import { MemoryFilesystem } from "../ports/index.js";
import { start, stopDaemons } from "./test-main.js";

afterEach(stopDaemons);

const operator = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "test-operator",
  role: "admin",
} as const;

interface Row {
  readonly key: string;
  readonly [field: string]: unknown;
}

// why: a real worker over a memory file system holding `config.json`, with HTTP on, read through the route an operator's token calls.
async function worker(file: unknown) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/cfg");
  await filesystem.writeFileAtomic("/cfg/config.json", JSON.stringify(file));
  const started = await start({ configPath: "/cfg/config.json", filesystem, withHttp: true });
  const { secret } = await started.daemon.dispatch(
    "token.create",
    { label: "operator", role: "operator" },
    operator,
  );
  const get = async () => {
    const response = await fetch(`http://127.0.0.1:${String(started.port)}/v1/settings`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({ rows: [] }))) as { rows: Row[] },
    };
  };
  return { ...started, get };
}

describe("settings.get on a worker", () => {
  it("an admin reads GET /v1/settings on a worker and gets one row per setting with its kind, running, saved and default values and how it applies", async () => {
    const { get } = await worker({ idle: { shutdownAfterMs: 300_000 } });

    const { status, body } = await get();

    expect(status).toBe(200);
    const byKey = new Map(body.rows.map((row) => [row.key, row]));
    expect(byKey.get("idle.shutdownAfterMs")).toEqual({
      key: "idle.shutdownAfterMs",
      kind: "number",
      running: 300_000,
      saved: 300_000,
      default: 600_000,
      inFile: true,
      apply: "live",
      secret: false,
      machineOnly: false,
      pending: false,
    });
    expect(byKey.get("lease.defaultTtlMs")).toMatchObject({
      kind: "number",
      inFile: false,
      apply: "restart",
      pending: false,
    });
  });
});
