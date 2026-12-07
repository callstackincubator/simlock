import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { LeaseInspection, LeaseRowView } from "../../state/leases";
import { leaseRows } from "../../state/leases";
import type { Paging } from "../../ds";
import { inConsole } from "../../state/test-support";
import { LeaseEventList, LeaseFacts } from "./inspector";
import { LeaseTable } from "./index";

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function row(overrides: Partial<LeaseRowView> = {}): LeaseRowView {
  return {
    endsFirst: "ttl",
    expiring: false,
    holder: "ci-runner-3",
    holderDisplay: "ci-runner-3",
    holderKind: "unknown",
    holderTitle: "tok_1",
    id: "lse_1",
    key: " lse_1",
    model: "iPhone 16",
    percent: 50,
    remaining: "02:05",
    remainingMs: 125_000,
    held: "1 min",
    heldMs: 60_000,
    renewedAgo: "30 s ago",
    runtime: "iOS 18.4",
    worker: "mac-mini-1",
    listSub: "iPhone 16 · mac-mini-1",
    sub: "iPhone 16 · mac-mini-1",
    to: "/leases/lse_1/",
    ...overrides,
  };
}

function inspection(overrides: Partial<LeaseInspection> = {}): LeaseInspection {
  return {
    device: {
      deviceId: "dev_1",
      imageTag: "base",
      kind: "Virtual",
      mode: "slim",
      udid: "ABCD-1234",
    },
    endsFirst: "ttl",
    expiring: false,
    granted: "11:58",
    heldFor: "1 min 30 s",
    holder: { id: "tok_1", label: "ci-runner-3" },
    id: "lse_1",
    model: "iPhone 16",
    percent: 50,
    remaining: "02:05",
    renewed: "30 s ago",
    kind: "unknown",
    requestId: "req_7d1a",
    runtime: "18.4",
    title: "ci-runner-3",
    worker: { name: "mac-mini-1", to: "/fleet/wrk_host" },
    ...overrides,
  };
}

const PAGING: Paging = {
  go: () => undefined,
  last: 1,
  page: 1,
  range: "1–1 of 1",
  resize: () => undefined,
  size: 25,
  sizes: [25, 50, 100],
  total: 1,
};

function table(rows: readonly LeaseRowView[], narrowed = false): string {
  return inConsole(<LeaseTable rows={rows} narrowed={narrowed} paging={PAGING} />);
}

describe("the lease list", () => {
  it("shows each lease's holder, time left, device and worker, and links to it", () => {
    const html = table([row()]);

    expect(text(html)).toBe(
      "Held by Device Worker Expires in ci-runner-3 iPhone 16 iOS 18.4 mac-mini-1 02:05 1–1 of 1",
    );
    expect(html).not.toContain("Granted");
    expect(html).toContain('href="/leases/lse_1/"');
  });

  it("shows the complete requester identity in the title and a tool chip only for a known prefix", () => {
    const cases = [
      { id: "", display: "", kind: "unknown" },
      {
        id: "claude-code:3f2a9c8b7d6e5f4a3b2c1d",
        display: "claude-code:3f2a9c8b7d6e5f4a3b2c1d",
        kind: "claude-code",
      },
      {
        id: "claude-code:3f2a9c8b7d6e5f4a3b2c1d0",
        display: "claude-code:3f2a9c8b7d6e5…b2c1d0",
        kind: "claude-code",
      },
      { id: "codex:session-1", display: "codex:session-1", kind: "codex" },
      { id: "cursor:session-1", display: "cursor:session-1", kind: "cursor" },
      { id: "pi:session-1", display: "pi:session-1", kind: "pi" },
      { id: "mcp:48213", display: "mcp:48213", kind: "unknown" },
      { id: "codex/free-label", display: "codex/free-label", kind: "unknown" },
      { id: `${"f".repeat(250)}z2y8x7`, display: `${"f".repeat(25)}…z2y8x7`, kind: "unknown" },
      {
        id: "tok_1",
        label: "codex:long-token-label-01234567890123456789",
        display: "codex:long-token-label-01…456789",
        kind: "unknown",
      },
    ];
    for (const { id, label, display, kind } of cases) {
      const rows = leaseRows({
        leases: [
          {
            deviceId: "dev_1",
            grantedAt: 0,
            id: "lse_1",
            idChosenByRequester: false,
            lastRenewedAt: 0,
            ownerId: id,
            requesterId: id,
            ttlDeadline: 125_000,
            ttlMs: 250_000,
          },
        ],
        now: 0,
        tokens: label === undefined ? [] : [{ createdAt: 0, id, label, role: "agent" }],
        workers: [],
      });
      const html = table(rows);

      expect(rows[0]?.holder, id).toBe(label ?? id);
      expect(html, id).toContain(`title="${id}"`);
      expect(html, id).toContain(`chip-agent-${kind}`);
      expect(html, id).toContain(`>${display}</a>`);
      expect(html, id).toContain('href="/leases/lse_1/"');
    }
  });

  it("says in words that a lease is expiring, not only in colour", () => {
    const expiring = text(table([row({ expiring: true, remaining: "04:00" })]));
    const fine = text(table([row()]));

    expect(expiring).toContain("expiring, 04:00");
    expect(fine).not.toContain("expiring");
  });

  it("says there are no leases, or none matching the filter or search", () => {
    expect(text(table([]))).toBe("No leases.");
    expect(text(table([], true))).toBe("No leases match this filter or search.");
  });
});

describe("a lease's inspector", () => {
  it("lists the device with its runtime, the worker, when it was granted and the ids", () => {
    const html = text(inConsole(<LeaseFacts lease={inspection()} />));

    expect(html).toContain("Device iPhone 16 · 18.4");
    expect(html).toContain("Worker mac-mini-1");
    expect(html).toContain("Granted 1 min 30 s ago · 11:58");
    expect(html).toContain("Holder tok_1");
    expect(html).toContain("Lease id lse_1");
    expect(html).toContain("Device id dev_1");
  });

  it("shows a Baseline fact only when the lease was made from a baseline", () => {
    const withBaseline = inspection({
      device: { ...inspection().device, baseline: "e2e-login v1" },
    });

    expect(text(inConsole(<LeaseFacts lease={withBaseline} />))).toContain("Baseline e2e-login v1");
    expect(text(inConsole(<LeaseFacts lease={inspection()} />))).not.toContain("Baseline");
  });
});

describe("a lease's recent events", () => {
  it("says there are no events for the lease in the last hour, or lists them", () => {
    expect(text(renderToStaticMarkup(<LeaseEventList rows={[]} />))).toBe(
      "No events for this lease in the last hour.",
    );
    const listed = renderToStaticMarkup(
      <LeaseEventList
        rows={[
          {
            id: "e1",
            iso: "2026-10-02T12:00:00.000Z",
            name: "lease.granted",
            summary: "dev_1",
            time: "12:00:00",
            to: "/activity/e1",
          },
        ]}
      />,
    );
    expect(text(listed)).toBe("lease.granted · dev_1 12:00:00");
  });
});
