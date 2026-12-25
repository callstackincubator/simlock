import { describe, expect, it } from "vitest";
import { doctorReportSchema } from "../contract/index.js";
import { securityFindings } from "./index.js";

type Input = Parameters<typeof securityFindings>[0];
type Token = Awaited<ReturnType<NonNullable<Input["tokens"]>["list"]>>[number];

const DESTINATION_SECRET = "hook-path-secret";

function check(
  role: Input["role"],
  setup: {
    readonly http?: Partial<Input["config"]["http"]>;
    readonly url?: string;
    readonly alerts?: readonly string[];
    readonly tokens?: readonly Partial<Token>[];
    readonly node?: string;
    readonly verify?: boolean;
  } = {},
  sessionRole: "admin" | "agent" | "viewer" = "admin",
) {
  const tokens = (setup.tokens ?? []).map((token): Token => ({
    createdAt: 1,
    hash: "the-hash",
    id: "tok_1",
    role: "operator",
    ...token,
  }));
  return securityFindings(
    {
      config: {
        gateway: {
          alerts: {
            destinations: (setup.alerts ?? []).map((url, index) => ({
              name: `ops-${String(index)}`,
              url,
            })),
          },
          url: setup.url,
        },
        http: { enabled: true, host: "127.0.0.1", ...setup.http },
        update: { verify: setup.verify ?? true },
      },
      nodeVersion: setup.node ?? "99.0.0",
      role,
      tokens: { list: async () => tokens },
    },
    { role: sessionRole },
  );
}

const kinds = async (...input: Parameters<typeof check>) =>
  (await check(...input)).map(({ kind }) => kind);

// why: pure logic with many cases: which addresses each finding counts, on which role.
describe("securityFindings", () => {
  it("uplink-unencrypted is a worker's finding for a ws:// gateway.url that leaves the machine", async () => {
    for (const url of ["ws://gw.example.com:4700", "ws://10.0.0.5", "ws://[fd00::1]:4700"]) {
      expect(await kinds("worker", { url }), url).toEqual(["uplink-unencrypted"]);
      expect(await kinds("gateway", { url }), url).toEqual([]);
    }
    for (const url of [
      "wss://gw.example.com",
      "ws://127.0.0.1:4700",
      "ws://[::1]:4700",
      "ws://localhost:4700",
    ]) {
      expect(await kinds("worker", { url }), url).toEqual([]);
    }
  });

  it("http-exposed is both roles' finding for every http.host but a loopback address, and none with HTTP off", async () => {
    const exposed = [
      "0.0.0.0",
      "::",
      "[::]",
      "",
      "192.168.1.20",
      "fe80::1%en0",
      "::ffff:10.0.0.1",
      "mac-mini.example.com",
      "localhost.example.com",
    ];
    const loopback = [
      "127.0.0.1",
      "127.8.9.10",
      "localhost",
      "LOCALHOST",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
    ];
    for (const role of ["worker", "gateway"] as const) {
      for (const host of exposed) {
        expect(await kinds(role, { http: { host } }), host).toEqual(["http-exposed"]);
        expect(await kinds(role, { http: { enabled: false, host } }), host).toEqual([]);
      }
      for (const host of loopback) {
        expect(await kinds(role, { http: { host } }), host).toEqual([]);
      }
    }
  });

  it("operator-token-never-expires names each operator token without an expiry in one finding, and at most ten", async () => {
    const [one, ...others] = await check("worker", {
      tokens: [
        { id: "tok_laptop", label: "alex-laptop" },
        { id: "tok_agent", role: "agent" },
        { id: "tok_viewer", role: "viewer" },
        { id: "tok_join", role: "worker" },
        { expiresAt: 5, id: "tok_expired_or_not" },
      ],
    });
    expect(others).toEqual([]);
    expect(one).toMatchObject({
      kind: "operator-token-never-expires",
      message: "Operator token tok_laptop (alex-laptop) never expires.",
    });
    expect(one?.remedy).toContain("`simlock token revoke tok_laptop`");
    expect(JSON.stringify(one)).not.toContain("the-hash");

    const label = "x".repeat(5_000);
    const many = await check("gateway", {
      tokens: Array.from({ length: 12 }, (_, index) => ({ id: `tok_${String(index)}`, label })),
    });
    expect(many).toHaveLength(1);
    expect(many[0]?.message).toMatch(/tok_9 \(x+\), 2 more\.$/);
    expect(many[0]?.remedy).toContain("`simlock --gateway token revoke <token-id>` for each");
    expect(doctorReportSchema.safeParse({ findings: many, sources: [] }).success).toBe(true);

    expect(await kinds("gateway", { tokens: [{ expiresAt: 5 }] })).toEqual([]);
  });

  it("proxy-signs-in-operators is both roles' finding while http.proxyAuth is set and HTTP is on", async () => {
    for (const role of ["worker", "gateway"] as const) {
      expect(await kinds(role, { http: { proxyAuth: {} } })).toEqual(["proxy-signs-in-operators"]);
      expect(await kinds(role, { http: { enabled: false, proxyAuth: {} } })).toEqual([]);
    }
  });

  it("alert-destination-private is a gateway's finding for each destination whose URL holds a local or private address, and never prints the URL", async () => {
    const local = ["http://localhost:9000", "http://127.0.0.1", "https://[::1]", "https://0.0.0.0"];
    const network = [
      "https://10.1.2.3",
      "https://172.16.0.1",
      "https://172.31.255.1",
      "https://192.168.0.9",
      "https://169.254.1.1",
      "https://[fd12:3456::1]",
      "https://[fe80::1]",
      "https://[::ffff:192.168.0.9]",
    ];
    const elsewhere = [
      "https://hooks.example.com",
      "https://10.example.com",
      "https://172.32.0.1",
      "https://11.0.0.1",
      "https://[2001:db8::1]",
      "https://[::ffff:8.8.8.8]",
    ];
    for (const [urls, where] of [
      [local, "the gateway's own machine"],
      [network, "a private network address"],
    ] as const) {
      for (const base of urls) {
        const alerts = [`${base}/${DESTINATION_SECRET}?key=${DESTINATION_SECRET}`];
        const findings = await check("gateway", { alerts });
        expect(findings, base).toMatchObject([
          {
            kind: "alert-destination-private",
            message: `Alert destination ops-0 sends to ${where}.`,
          },
        ]);
        expect(JSON.stringify(findings)).not.toContain(DESTINATION_SECRET);
        expect(await kinds("worker", { alerts }), base).toEqual([]);
      }
    }
    expect(await kinds("gateway", { alerts: elsewhere })).toEqual([]);
    expect(await check("gateway", { alerts: [...elsewhere, ...local] })).toHaveLength(4);
  });

  it("update-unverified is both roles' finding while update.verify is false, for an operator alone, with the role's own commands", async () => {
    for (const [role, program] of [
      ["worker", "simlock"],
      ["gateway", "simlock --gateway"],
    ] as const) {
      expect(await kinds(role, { verify: true })).toEqual([]);
      expect(await kinds(role, { verify: false }, "agent")).toEqual([]);
      const [finding, ...more] = await check(role, { verify: false });
      expect(more).toEqual([]);
      expect(finding).toMatchObject({
        kind: "update-unverified",
        message:
          "update.verify is false, so an update installs a release without checking who built it.",
        remedy: expect.stringContaining(
          `on the ${role}'s machine run \`${program} config set update.verify true\` and \`${program} daemon restart\``,
        ),
      });
    }
  });

  it("node-lacks-security-fixes is both roles' finding for a listed line below its fixed version and for a line Node no longer supports, and names the version to move to and the role's own service and plain commands", async () => {
    const lacks = "lacks security fixes";
    const ended = "no longer supports";
    const rows: readonly (readonly [string, string, string] | readonly [string])[] = [
      ["22.23.1", lacks, "22.24.0"],
      ["22.24.0"],
      ["22.24.1"],
      ["24.24.0"],
      ["26.15.0", lacks, "26.15.1"],
      ["26.15.1"],
      ["26.15.1-nightly20261216abcdef0123", lacks, "26.15.1"],
      ["26.16.0-nightly20261220abcdef0123"],
      ["18.20.8", ended, "26.15.1"],
      ["23.11.0", ended, "26.15.1"],
      ["25.9.0", ended, "26.15.1"],
      ["27.0.0"],
      ["27.0.0-alpha.0.5.0"],
      ["not-a-version"],
    ];
    for (const [role, program] of [
      ["worker", "simlock"],
      ["gateway", "simlock --gateway"],
    ] as const) {
      for (const [node, message, version] of rows) {
        const findings = await check(role, { node });
        const label = `${role} on ${node}`;
        if (message === undefined) {
          expect(findings, label).toEqual([]);
          continue;
        }
        expect(findings, label).toHaveLength(1);
        const [finding] = findings;
        expect(finding?.kind, label).toBe("node-lacks-security-fixes");
        expect(finding?.message, label).toContain(`Node ${node}`);
        expect(finding?.message, label).toContain(message);
        expect(finding?.remedy, label).toContain(
          `On the ${role}'s machine install Node ${version} `,
        );
        expect(finding?.remedy.match(/`[^`]+`/g), label).toEqual([
          `\`${program} daemon install\``,
          `\`${program} daemon stop\``,
          `\`${program} daemon start\``,
        ]);
      }
    }
  });

  it("only an admin session gets the findings", async () => {
    const setup = {
      http: { host: "0.0.0.0", proxyAuth: {} },
      node: "26.15.0",
      tokens: [{}],
      url: "ws://gw.example.com",
    };
    expect(await kinds("worker", setup)).toHaveLength(5);
    expect(await kinds("worker", setup, "agent")).toEqual([]);
    expect(await kinds("worker", setup, "viewer")).toEqual([]);
  });
});
