import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { SettingsRow } from "../../../../src/contract/index";
import { renderConsole, resizeWindow } from "../../test/console";
import { event, lease, NOW, settingsAnswer, settingsRow } from "../../test/fixtures";

afterEach(() => {
  resizeWindow(1280, 720);
  document.documentElement.removeAttribute("data-theme");
});

function choices(legend: string) {
  return within(screen.getByRole("group", { name: legend }));
}

describe("Settings", () => {
  it("on a phone shows the stored desktop sidebar choice and saves the one picked", async () => {
    resizeWindow(390, 800);
    window.localStorage.setItem("simlock.sidebar", "narrow");
    const { user } = renderConsole({ path: "/settings" });
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    expect(choices("Sidebar").getByRole("radio", { name: "Collapsed" })).toBeChecked();

    await user.click(choices("Sidebar").getByRole("radio", { name: "Expanded" }));
    expect(window.localStorage.getItem("simlock.sidebar")).toBe("wide");
    expect(choices("Sidebar").getByRole("radio", { name: "Expanded" })).toBeChecked();

    await user.click(choices("Sidebar").getByRole("radio", { name: "Collapsed" }));
    expect(window.localStorage.getItem("simlock.sidebar")).toBe("narrow");
  });
});

async function open(user: ReturnType<typeof renderConsole>["user"], page: string) {
  await user.click(
    within(screen.getByRole("navigation", { name: "Console" })).getByRole("link", { name: page }),
  );
  await screen.findByRole("heading", { level: 1, name: page });
}

async function choose(
  user: ReturnType<typeof renderConsole>["user"],
  legend: string,
  label: string,
) {
  await user.click(choices(legend).getByRole("radio", { name: label }));
}

const LONG_HOLDER = "claude-code:0123456789abcdef0123456789abcdef";

function leases(count: number) {
  return Array.from({ length: count }, (_, index) =>
    lease({
      deviceId: `dev_${index + 1}`,
      grantedAt: NOW - 3_600_000 + index * 1_000,
      id: `lse_${index + 1}`,
      requesterId: LONG_HOLDER,
    }),
  );
}

describe("a Settings choice, seen on the page it changes", () => {
  it("rows per page sets the first page of a list: 50 shows 1–50 of 60 on Leases, 25 shows 1–25", async () => {
    const { user } = renderConsole({
      path: "/settings",
      routes: { "/v1/leases": { body: { leases: leases(60) } } },
    });
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    await choose(user, "Rows per page", "50");
    await open(user, "Leases");
    const pages = await screen.findByRole("navigation", { name: "Leases pages" });
    expect(pages).toHaveTextContent("1–50 of 60");

    await open(user, "Settings");
    await choose(user, "Rows per page", "25");
    await open(user, "Leases");
    expect(await screen.findByRole("navigation", { name: "Leases pages" })).toHaveTextContent(
      "1–25 of 60",
    );
  });

  it("the default range is what Overview and Activity show with no ?range=, and picking 1 h then writes ?range=1h", async () => {
    const minutesAgo = (minutes: number) => ({ timestamp: NOW - minutes * 60_000 });
    const { callsTo, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/events": {
          body: {
            events: [
              event("lease.granted", {}, minutesAgo(1)),
              event("lease.renewed", {}, minutesAgo(180)),
            ],
          },
        },
      },
    });
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    await choose(user, "Default range for Overview and Activity", "24 h");
    await open(user, "Overview");
    expect(await screen.findByRole("radio", { name: "24 h" })).toBeChecked();
    expect(window.location.search).toBe("");
    await waitFor(() =>
      expect(
        callsTo("GET", "/v1/stats").map((call) => new URLSearchParams(call.search).get("since")),
      ).toContain("24h"),
    );
    expect(
      callsTo("GET", "/v1/stats").map((call) => new URLSearchParams(call.search).get("since")),
    ).not.toContain("1h");

    await user.click(screen.getByRole("radio", { name: "1 h" }));
    await waitFor(() => expect(window.location.search).toBe("?range=1h"));

    await open(user, "Activity");
    expect(await screen.findByRole("radio", { name: "24 h" })).toBeChecked();
    expect(window.location.search).toBe("");
    // why: the lease renewed three hours ago counts only in a range wider than the hour.
    const kinds = within(screen.getByRole("group", { name: "Kind" }));
    await waitFor(() =>
      expect(kinds.getByRole("checkbox", { name: /^Leases/ })).toHaveAccessibleName(/Leases\s*2/),
    );
  });

  it("the theme sets data-theme on the page: Dark and Light set it, System removes it", async () => {
    const { user } = renderConsole({ path: "/settings" });
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    const root = document.documentElement;

    await choose(user, "Theme", "Dark");
    expect(root).toHaveAttribute("data-theme", "dark");
    await choose(user, "Theme", "Light");
    expect(root).toHaveAttribute("data-theme", "light");
    await choose(user, "Theme", "System");
    expect(root).not.toHaveAttribute("data-theme");
  });

  it("holder ids Full shows a long holder whole on Leases, and Short cuts it in the middle", async () => {
    const { user } = renderConsole({
      path: "/settings",
      routes: { "/v1/leases": { body: { leases: leases(1) } } },
    });
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    const table = async () => within(await screen.findByRole("table"));

    await choose(user, "Holder ids", "Full");
    await open(user, "Leases");
    expect((await table()).getByText(LONG_HOLDER)).toBeVisible();

    await open(user, "Settings");
    await choose(user, "Holder ids", "Short");
    await open(user, "Leases");
    expect((await table()).getByText("claude-code:0123456789abc\u2026abcdef")).toBeVisible();
    expect((await table()).queryByText(LONG_HOLDER)).toBeNull();
  });
});

describe("the Daemon card", () => {
  it("shows viewers redacted running configuration without loading saved settings or offering edits or a restart", async () => {
    const view = renderConsole({
      path: "/settings",
      role: "viewer",
      routes: {
        "/v1/config": {
          body: { gateway: { token: "[redacted]" }, idle: { shutdownAfterMs: 1234 } },
        },
      },
    });

    const table = within(await screen.findByRole("table"));
    expect(table.getByText("idle.shutdownAfterMs")).toBeVisible();
    expect(table.getByText("1234")).toBeVisible();
    expect(table.getByText("[redacted]")).toBeVisible();
    expect(
      table.queryByRole("button", { name: "Copy the command to set gateway.token" }),
    ).toBeNull();
    expect(table.queryByRole("button", { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart daemon" })).toBeNull();
    expect(view.callsTo("GET", "/v1/settings")).toHaveLength(0);
  });

  it("refreshes the viewer's running configuration after a config.changed event", async () => {
    let shutdownAfterMs = 1234;
    const view = renderConsole({
      path: "/settings",
      role: "viewer",
      routes: { "/v1/config": () => ({ body: { idle: { shutdownAfterMs } } }) },
    });
    expect(await screen.findByText("1234")).toBeVisible();
    shutdownAfterMs = 4321;
    view.events.push("config.changed", event("config.changed", {}));
    expect(await screen.findByText("4321")).toBeVisible();
  });

  it.each([
    [403, "FORBIDDEN", "Your token cannot read this daemon's settings."],
    [404, "NOT_FOUND", "This daemon is too old to report its settings."],
  ])(
    "names why it shows no settings when GET /v1/settings answers %i",
    async (status, code, message) => {
      renderConsole({
        path: "/settings",
        routes: { "/v1/settings": { body: { error: { code, message: "Refused" } }, status } },
      });

      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole("table")).toBeNull();
    },
  );
});

type User = ReturnType<typeof renderConsole>["user"];

async function paste(user: User, field: HTMLElement, text: string) {
  await user.clear(field);
  await user.click(field);
  await user.paste(text);
}

interface Case {
  readonly change: (dialog: HTMLElement, user: User) => Promise<void>;
  readonly now: Partial<SettingsRow> & { readonly key: string; readonly saved: unknown };
  readonly sent: unknown;
}

const CASES: readonly Case[] = [
  {
    change: (dialog: HTMLElement, user: User) =>
      paste(user, within(dialog).getByRole("spinbutton"), "300000"),
    now: { key: "idle.shutdownAfterMs", kind: "number", saved: 1_800_000 },
    sent: 300_000,
  },
  {
    change: (dialog: HTMLElement, user: User) => user.click(within(dialog).getByRole("switch")),
    now: { apply: "restart", key: "metrics.enabled", kind: "boolean", saved: true },
    sent: false,
  },
  {
    change: (dialog: HTMLElement, user: User) =>
      paste(user, within(dialog).getByRole("textbox"), "mac-2"),
    now: { apply: "restart", key: "gateway.label", kind: "string", saved: "mac-1" },
    sent: "mac-2",
  },
  {
    change: (dialog: HTMLElement, user: User) =>
      user.selectOptions(within(dialog).getByRole("combobox"), "debug"),
    now: {
      apply: "restart",
      key: "log.level",
      kind: "enum",
      saved: "info",
      values: ["debug", "info", "warn"],
    },
    sent: "debug",
  },
  {
    change: (dialog: HTMLElement, user: User) =>
      paste(user, within(dialog).getByRole("textbox"), '["0.2.0"]'),
    now: { apply: "restart", key: "update.skipVersions", kind: "json", saved: ["0.1.0"] },
    sent: ["0.2.0"],
  },
];

describe("editing a Daemon setting", () => {
  it.each(CASES)(
    "an operator edits a row in a dialog and saves it: $now.kind",
    async ({ change, now, sent }) => {
      const row = settingsRow({ ...now, default: now.saved, running: now.saved });
      const saved = settingsRow({ ...row, running: sent, saved: sent });
      const { calls, user } = renderConsole({
        path: "/settings",
        routes: {
          "/v1/settings": { body: settingsAnswer([row]) },
          "PATCH /v1/settings": { body: { ...settingsAnswer([saved]), removed: [] } },
        },
      });

      await user.click(await screen.findByRole("button", { name: `Edit ${now.key}` }));
      const dialog = await screen.findByRole("dialog", { name: now.key });
      expect(dialog).toHaveTextContent(
        row.apply === "live" ? "Applies now." : "Applies when the daemon restarts.",
      );
      await change(dialog, user);
      await user.click(within(dialog).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: now.key })).toBeNull());
      expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
        { [now.key]: sent },
      ]);
      expect(await screen.findByText(`Saved ${now.key}`)).toBeVisible();
      expect(
        screen.getByText(
          row.apply === "live" ? "Applied now." : "Applies when the daemon restarts.",
        ),
      ).toBeVisible();
      expect(
        within(await screen.findByRole("table")).getByText(
          typeof sent === "string" ? sent : JSON.stringify(sent),
        ),
      ).toBeVisible();
    },
  );
});

describe("a saved Daemon setting, then the daemon's own answer", () => {
  it("a config.changed after a save shows what the daemon holds even when its tag is the one read before the save", async () => {
    const row = settingsRow({
      apply: "restart",
      default: "mac-1",
      key: "gateway.label",
      kind: "string",
      running: "mac-1",
      saved: "mac-1",
    });
    const saved = settingsRow({ ...row, running: "mac-2", saved: "mac-2" });
    const { events, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([row]), etag: '"settings-1"' },
        "PATCH /v1/settings": { body: { ...settingsAnswer([saved]), removed: [] } },
      },
    });

    await user.click(await screen.findByRole("button", { name: "Edit gateway.label" }));
    const dialog = await screen.findByRole("dialog", { name: "gateway.label" });
    await paste(user, within(dialog).getByRole("textbox"), "mac-2");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(await screen.findByRole("table")).findByText("mac-2")).toBeVisible();

    events.push("config.changed", event("config.changed", {}));

    await waitFor(() => expect(within(screen.getByRole("table")).queryByText("mac-2")).toBeNull());
    expect(within(screen.getByRole("table")).getAllByText("mac-1").length).toBeGreaterThan(0);
  });
});

describe("a Daemon setting the dialog refuses", () => {
  it.each([
    {
      error: "Not a number.",
      now: { key: "idle.shutdownAfterMs", kind: "number", saved: 1_800_000 },
      typed: "e",
    },
    {
      error: "Not valid JSON.",
      now: { apply: "restart", key: "update.skipVersions", kind: "json", saved: ["0.1.0"] },
      typed: '["0.2.0"',
    },
  ] as const)(
    "a $now.kind that does not parse is refused in the dialog and nothing is sent",
    async ({ error, now, typed }) => {
      const row = settingsRow({ ...now, default: now.saved, running: now.saved });
      const { calls, user } = renderConsole({
        path: "/settings",
        routes: { "/v1/settings": { body: settingsAnswer([row]) } },
      });

      await user.click(await screen.findByRole("button", { name: `Edit ${now.key}` }));
      const dialog = await screen.findByRole("dialog", { name: now.key });
      const field = within(dialog).getByRole(now.kind === "number" ? "spinbutton" : "textbox");
      await paste(user, field, typed);
      await user.click(within(dialog).getByRole("button", { name: "Save" }));

      expect(within(dialog).getByText(error)).toBeVisible();
      expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
    },
  );
});

describe("a Daemon setting the daemon does not save", () => {
  const refusal = (message: string) => ({
    body: { error: { code: "BAD_REQUEST", message } },
    status: 400,
  });
  const labelRow = settingsRow({
    apply: "restart",
    key: "gateway.label",
    kind: "string",
    running: "mac-1",
    saved: "mac-1",
  });

  it.each([
    {
      answer: () => refusal("Invalid config after setting log.level"),
      shown: "Invalid config after setting log.level",
    },
    {
      answer: () => {
        throw new TypeError("Failed to fetch");
      },
      shown: "The daemon did not answer.",
    },
  ])(
    "a failed save shows $shown under the field, raises no toast and keeps the typed value",
    async ({ answer, shown }) => {
      const { user } = renderConsole({
        path: "/settings",
        routes: {
          "/v1/settings": { body: settingsAnswer([labelRow]) },
          "PATCH /v1/settings": answer,
        },
      });

      await user.click(await screen.findByRole("button", { name: "Edit gateway.label" }));
      const dialog = await screen.findByRole("dialog", { name: "gateway.label" });
      await paste(user, within(dialog).getByRole("textbox"), "mac-2");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));

      expect(await within(dialog).findByText(shown)).toBeVisible();
      expect(screen.getAllByText(shown)).toHaveLength(1);
      expect(screen.queryByText("Couldn't save gateway.label")).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "Retry" })).toBeNull();
      expect(within(dialog).getByRole("textbox")).toHaveValue("mac-2");
      expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled();
    },
  );

  it("the error leaves with Cancel, and a later successful save shows no error", async () => {
    let refuse = true;
    const { calls, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([labelRow]) },
        "PATCH /v1/settings": () =>
          refuse ? refusal("locked") : { body: { ...settingsAnswer([labelRow]), removed: [] } },
      },
    });
    const edit = async () => {
      await user.click(await screen.findByRole("button", { name: "Edit gateway.label" }));
      const dialog = await screen.findByRole("dialog", { name: "gateway.label" });
      await paste(user, within(dialog).getByRole("textbox"), "mac-2");
      return dialog;
    };

    let dialog = await edit();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("locked")).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "gateway.label" })).toBeNull());
    expect(screen.queryByText("locked")).toBeNull();

    dialog = await edit();
    expect(within(dialog).queryByText("locked")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("locked")).toBeVisible();

    refuse = false;
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "gateway.label" })).toBeNull());
    expect((await screen.findAllByText("Saved gateway.label")).length).toBeGreaterThan(0);
    expect(screen.queryByText("locked")).toBeNull();
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(3);
  });

  it.each([
    { saved: "mac-2", field: "mac-2" },
    { saved: undefined, field: "" },
  ])(
    "a pending row opens with its saved value, or empty when the saved value was removed, and Cancel sends nothing ($saved)",
    async ({ saved, field }) => {
      const row = settingsRow({
        apply: "restart",
        key: "gateway.label",
        kind: "string",
        pending: true,
        running: "mac-1",
        saved,
      });
      const { calls, user } = renderConsole({
        path: "/settings",
        routes: { "/v1/settings": { body: settingsAnswer([row]) } },
      });

      await user.click(await screen.findByRole("button", { name: "Edit gateway.label" }));
      const dialog = await screen.findByRole("dialog", { name: "gateway.label" });
      expect(within(dialog).getByRole("textbox")).toHaveValue(field);
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "gateway.label" })).toBeNull(),
      );
      expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
    },
  );
});

describe("Use default", () => {
  it("on an inFile row sends null and closes the dialog, and is absent on another", async () => {
    const inFile = settingsRow({
      default: 1_800_000,
      inFile: true,
      running: 60_000,
      saved: 60_000,
    });
    const other = settingsRow({ key: "idle.deleteAfterMs", inFile: false });
    const { calls, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([inFile, other]) },
        "PATCH /v1/settings": {
          body: {
            ...settingsAnswer([{ ...inFile, inFile: false, running: 1_800_000 }, other]),
            removed: [],
          },
        },
      },
    });

    await user.click(await screen.findByRole("button", { name: "Edit idle.deleteAfterMs" }));
    const absent = await screen.findByRole("dialog", { name: "idle.deleteAfterMs" });
    expect(within(absent).queryByRole("button", { name: "Use default" })).toBeNull();
    await user.click(within(absent).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "idle.deleteAfterMs" })).toBeNull(),
    );

    await user.click(screen.getByRole("button", { name: "Edit idle.shutdownAfterMs" }));
    const dialog = await screen.findByRole("dialog", { name: "idle.shutdownAfterMs" });
    await user.click(within(dialog).getByRole("button", { name: "Use default" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "idle.shutdownAfterMs" })).toBeNull(),
    );
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
      { "idle.shutdownAfterMs": null },
    ]);
  });
});

describe("a secret Daemon setting", () => {
  it("its field starts empty and an empty one cannot be saved", async () => {
    const secret = settingsRow({
      apply: "restart",
      default: undefined,
      inFile: true,
      key: "gateway.alerts.destinations",
      kind: "json",
      running: undefined,
      saved: undefined,
      secret: true,
      set: true,
    });
    const { calls, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([secret]) },
        "PATCH /v1/settings": { body: { ...settingsAnswer([secret]), removed: [] } },
      },
    });

    await user.click(
      await screen.findByRole("button", { name: "Edit gateway.alerts.destinations" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "gateway.alerts.destinations" });
    expect(within(dialog).getByRole("textbox")).toHaveValue("");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();

    await paste(user, within(dialog).getByRole("textbox"), '["https://hooks.example/x"]');
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "gateway.alerts.destinations" })).toBeNull(),
    );
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
      { "gateway.alerts.destinations": ["https://hooks.example/x"] },
    ]);
  });
});

function line(key: string): HTMLElement {
  const cell = within(screen.getByRole("table")).getByText(key, { selector: "span" });
  const row = cell.closest("tr");
  if (row === null) throw new Error(`No row for ${key}`);
  return row;
}

describe("the Daemon card's rows", () => {
  it("an operator opens Settings and sees the rows grouped by section, each with its value, default, state and buttons", async () => {
    const rows = [
      settingsRow({
        default: 1_800_000,
        key: "idle.shutdownAfterMs",
        running: 600_000,
        saved: 600_000,
      }),
      settingsRow({
        apply: "restart",
        default: "info",
        key: "log.level",
        kind: "enum",
        pending: true,
        running: "info",
        saved: "debug",
        values: ["debug", "info"],
      }),
      settingsRow({
        apply: "restart",
        default: undefined,
        key: "gateway.label",
        kind: "string",
        pending: true,
        running: "mac-1",
        saved: undefined,
      }),
      settingsRow({
        apply: "restart",
        default: undefined,
        key: "gateway.alerts.destinations",
        kind: "json",
        pending: true,
        running: undefined,
        saved: undefined,
        secret: true,
        set: true,
      }),
      settingsRow({
        apply: "restart",
        default: undefined,
        key: "gateway.admission.command",
        kind: "string",
        machineOnly: true,
        running: "/usr/bin/admit",
        saved: "/usr/bin/admit",
      }),
      settingsRow({
        apply: "restart",
        default: undefined,
        key: "http.proxyAuth",
        kind: "json",
        running: undefined,
        saved: undefined,
        secret: true,
        set: false,
      }),
    ];
    renderConsole({
      path: "/settings",
      routes: { "/v1/settings": { body: settingsAnswer(rows) } },
    });
    await screen.findByRole("table");

    const table = within(screen.getByRole("table"));
    for (const section of ["idle", "log", "gateway", "http"]) {
      expect(table.getByText(section, { selector: "td" })).toBeVisible();
    }
    const idle = within(line("idle.shutdownAfterMs"));
    expect(idle.getByText("600000")).toBeVisible();
    expect(idle.getByText("default 1800000")).toBeVisible();
    expect(idle.getByText("Live")).toBeVisible();
    expect(idle.queryByText(/^Saved:/)).toBeNull();

    const level = within(line("log.level"));
    expect(level.getByText("Saved: debug")).toBeVisible();
    expect(level.getByText("Restart pending")).toBeVisible();

    const label = within(line("gateway.label"));
    expect(label.getByText("Saved: Not set")).toBeVisible();
    expect(label.getByText("default Not set")).toBeVisible();

    const secret = within(line("gateway.alerts.destinations"));
    expect(secret.getByText("Set")).toBeVisible();
    expect(secret.queryByText(/^Saved:/)).toBeNull();
    expect(secret.getByText("Restart pending")).toBeVisible();
    expect(within(line("http.proxyAuth")).getByText("Not set")).toBeVisible();

    const program = within(line("gateway.admission.command"));
    expect(
      program.getByRole("button", { name: "Copy the command to set gateway.admission.command" }),
    ).toBeVisible();
    expect(program.queryByRole("button", { name: /^Edit/ })).toBeNull();
    expect(idle.queryByRole("button", { name: /^Copy/ })).toBeNull();
  });
});

describe("the Daemon card of a worker joined to a fleet", () => {
  it("has no Edit on gateway.url, gateway.token, gateway.headers or gateway.localLeases, and has one on gateway.label", async () => {
    const keys = [
      ["gateway.url", "string"],
      ["gateway.token", "string"],
      ["gateway.headers", "json"],
      ["gateway.localLeases", "enum"],
      ["gateway.label", "string"],
    ] as const;
    const rows = keys.map(([key, kind]) =>
      settingsRow({
        apply: "restart",
        key,
        kind,
        secret: key === "gateway.token" || key === "gateway.headers",
      }),
    );
    renderConsole({
      mode: "worker",
      path: "/settings",
      routes: { "/v1/settings": { body: settingsAnswer(rows) } },
    });
    await screen.findByRole("table");

    for (const [key] of keys) {
      const edit = within(line(key)).queryByRole("button", { name: `Edit ${key}` });
      if (key === "gateway.label") expect(edit).not.toBeNull();
      else expect(edit).toBeNull();
    }
  });

  it("puts the file's problem above the rows and offers no Restart daemon", async () => {
    renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": {
          body: settingsAnswer([settingsRow({ pending: true, saved: 600_000 })], {
            fileProblem: "Unexpected token } in JSON",
          }),
        },
      },
    });
    await screen.findByRole("table");

    expect(screen.getByText("config.json does not load: Unexpected token } in JSON")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Restart daemon" })).toBeNull();
  });
});

const MOVES = "After the restart, the console moves to the new address.";
const STOPS =
  "After the restart, this console stops. Turn it back on with simlock config set http.enabled true.";
const SIGN_IN =
  "After the restart, the console asks for the new sign-in. A wrong value locks every person out.";

interface LockOut {
  readonly name: string;
  readonly now: Partial<SettingsRow> & { readonly key: string };
  readonly act: (dialog: HTMLElement, user: User) => Promise<void>;
  readonly asks?: { readonly title: string; readonly body: string };
  readonly sent: unknown;
  readonly viaDefault?: true;
}

const useDefault = (dialog: HTMLElement, user: User) =>
  user.click(within(dialog).getByRole("button", { name: "Use default" }));

const LOCK_OUTS: readonly LockOut[] = [
  {
    act: (dialog, user) => paste(user, within(dialog).getByRole("spinbutton"), "9000"),
    asks: { body: MOVES, title: "Change http.port?" },
    name: "http.port",
    now: { key: "http.port", kind: "number", running: 8080, saved: 8080 },
    sent: 9000,
  },
  {
    act: (dialog, user) => paste(user, within(dialog).getByRole("textbox"), "0.0.0.0"),
    asks: { body: MOVES, title: "Change http.host?" },
    name: "http.host",
    now: { key: "http.host", kind: "string", running: "127.0.0.1", saved: "127.0.0.1" },
    sent: "0.0.0.0",
  },
  {
    act: (dialog, user) => user.click(within(dialog).getByRole("switch")),
    asks: { body: STOPS, title: "Turn HTTP off?" },
    name: "http.enabled false",
    now: { key: "http.enabled", kind: "boolean", running: true, saved: true },
    sent: false,
  },
  {
    act: (dialog, user) => user.click(within(dialog).getByRole("switch")),
    name: "http.enabled true",
    now: { key: "http.enabled", kind: "boolean", running: false, saved: false },
    sent: true,
  },
  {
    act: (dialog, user) => paste(user, within(dialog).getByRole("textbox"), '{"user":"a"}'),
    asks: { body: SIGN_IN, title: "Change sign-in?" },
    name: "http.proxyAuth",
    now: { key: "http.proxyAuth", kind: "json", running: {}, saved: {} },
    sent: { user: "a" },
  },
  {
    act: useDefault,
    viaDefault: true,
    asks: { body: MOVES, title: "Change http.host?" },
    name: "Use default on http.host",
    now: {
      default: "127.0.0.1",
      inFile: true,
      key: "http.host",
      kind: "string",
      running: "0.0.0.0",
      saved: "0.0.0.0",
    },
    sent: null,
  },
  {
    act: useDefault,
    viaDefault: true,
    asks: { body: MOVES, title: "Change http.port?" },
    name: "Use default on http.port",
    now: {
      default: 8080,
      inFile: true,
      key: "http.port",
      kind: "number",
      running: 9000,
      saved: 9000,
    },
    sent: null,
  },
  {
    act: useDefault,
    viaDefault: true,
    asks: { body: SIGN_IN, title: "Change sign-in?" },
    name: "Use default on http.proxyAuth",
    now: {
      default: {},
      inFile: true,
      key: "http.proxyAuth",
      kind: "json",
      running: { user: "a" },
      saved: { user: "a" },
    },
    sent: null,
  },
  {
    act: useDefault,
    viaDefault: true,
    asks: { body: STOPS, title: "Turn HTTP off?" },
    name: "Use default on http.enabled whose default is false",
    now: {
      default: false,
      inFile: true,
      key: "http.enabled",
      kind: "boolean",
      running: true,
      saved: true,
    },
    sent: null,
  },
  {
    act: useDefault,
    viaDefault: true,
    name: "Use default on http.enabled whose default is true",
    now: {
      default: true,
      inFile: true,
      key: "http.enabled",
      kind: "boolean",
      running: false,
      saved: false,
    },
    sent: null,
  },
];

describe("a Daemon setting that can cut the console off", () => {
  it.each(LOCK_OUTS)("asks first and only then saves: $name", async (lock) => {
    const { act, asks, now, sent, viaDefault } = lock;
    const row = settingsRow({ apply: "restart", ...now });
    const { calls, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([row]) },
        "PATCH /v1/settings": { body: { ...settingsAnswer([row]), removed: [] } },
      },
    });
    const patches = () => calls.filter((call) => call.method === "PATCH").map((call) => call.body);

    await user.click(await screen.findByRole("button", { name: `Edit ${now.key}` }));
    const dialog = await screen.findByRole("dialog", { name: now.key });
    await act(dialog, user);
    if (viaDefault !== true) await user.click(within(dialog).getByRole("button", { name: "Save" }));
    if (asks === undefined) {
      await waitFor(() => expect(patches()).toEqual([{ [now.key]: sent }]));
      return;
    }
    const confirm = await screen.findByRole("alertdialog", { name: asks.title });
    expect(confirm).toHaveTextContent(asks.body);
    expect(patches()).toEqual([]);
    await user.click(within(confirm).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches()).toEqual([{ [now.key]: sent }]));
  });
});

describe("Keep on a lock-out confirm", () => {
  it("sends nothing and keeps the dialog with what was typed", async () => {
    const row = settingsRow({ apply: "restart", key: "http.port", running: 8080, saved: 8080 });
    const { calls, user } = renderConsole({
      path: "/settings",
      routes: { "/v1/settings": { body: settingsAnswer([row]) } },
    });

    await user.click(await screen.findByRole("button", { name: "Edit http.port" }));
    const dialog = await screen.findByRole("dialog", { name: "http.port" });
    await paste(user, within(dialog).getByRole("spinbutton"), "9000");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Change http.port?" });
    await user.click(within(confirm).getByRole("button", { name: "Keep" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
    expect(await screen.findByRole("dialog", { name: "http.port" })).toBeVisible();
    expect(screen.getByRole("spinbutton")).toHaveValue(9000);
  });
});

describe("while an http.* row waits for the restart", () => {
  it.each([
    {
      consoleUrl: "http://192.168.1.5:9000",
      line: "After the restart, the console is at http://192.168.1.5:9000.",
    },
    { consoleUrl: null, line: "After the restart, HTTP is off and this console stops." },
  ])("the page says $line", async ({ consoleUrl, line }) => {
    const rows = [
      settingsRow({
        apply: "restart",
        key: "http.port",
        pending: true,
        running: 8080,
        saved: 9000,
      }),
    ];
    renderConsole({
      path: "/settings",
      routes: { "/v1/settings": { body: settingsAnswer(rows, { consoleUrl }) } },
    });

    expect(await screen.findByText(line)).toBeVisible();
  });

  it("the page says nothing of the address while no http.* row waits", async () => {
    renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": {
          body: settingsAnswer([settingsRow({ key: "http.port", running: 8080, saved: 8080 })], {
            consoleUrl: "http://x:8080",
          }),
        },
      },
    });
    await screen.findByRole("table");

    expect(screen.queryByText(/After the restart/)).toBeNull();
  });
});

function waiting(overrides: Partial<SettingsRow> = {}) {
  return settingsRow({
    apply: "restart",
    key: "log.level",
    kind: "string",
    pending: true,
    running: "info",
    saved: "debug",
    ...overrides,
  });
}

describe("Restart daemon", () => {
  it.each([
    { has: false, pending: false },
    { has: true, pending: true },
  ])("is offered only with a row waiting: pending $pending", async ({ has, pending }) => {
    renderConsole({
      path: "/settings",
      routes: { "/v1/settings": { body: settingsAnswer([waiting({ pending })]) } },
    });
    await screen.findByRole("table");

    expect(screen.queryByRole("button", { name: "Restart daemon" }) !== null).toBe(has);
  });

  it("asks first, sends one POST /v1/restart and says the daemon restarts, and Keep sends nothing", async () => {
    const { calls, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([waiting()]) },
        "POST /v1/restart": { body: { restarting: true }, status: 202 },
      },
    });
    const posts = () =>
      calls.filter((call) => call.method === "POST" && call.path === "/v1/restart");

    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    const keep = await screen.findByRole("alertdialog", { name: "Restart the daemon?" });
    expect(keep).toHaveTextContent(
      "Leases are kept. Lease requests still waiting fail and must be sent again.",
    );
    await user.click(within(keep).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(posts()).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Restart daemon" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Restart the daemon?" });
    await user.click(within(confirm).getByRole("button", { name: "Restart daemon" }));

    expect(await screen.findByText("Restarting the daemon")).toBeVisible();
    expect(screen.getByText("The console reconnects when it is back.")).toBeVisible();
    expect(posts()).toHaveLength(1);
  });

  it("shows the daemon's message when it refuses", async () => {
    const { user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/settings": { body: settingsAnswer([waiting()]) },
        "POST /v1/restart": {
          body: { error: { code: "DAEMON_UPDATING", message: "The daemon is updating" } },
          status: 503,
        },
      },
    });

    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Restart the daemon?" });
    await user.click(within(confirm).getByRole("button", { name: "Restart daemon" }));

    expect((await screen.findAllByText("Couldn't restart the daemon")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("The daemon is updating").length).toBeGreaterThan(0);
  });

  it("after the console reconnects, the rows are read again", async () => {
    let restarted = false;
    const { events, user } = renderConsole({
      path: "/settings",
      routes: {
        "/v1/healthz": { body: { ok: true } },
        "/v1/settings": () => ({
          body: settingsAnswer([
            restarted ? waiting({ pending: false, running: "debug", saved: "debug" }) : waiting(),
          ]),
        }),
        "POST /v1/restart": () => {
          restarted = true;
          return { body: { restarting: true }, status: 202 };
        },
      },
    });

    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Restart the daemon?" });
    await user.click(within(confirm).getByRole("button", { name: "Restart daemon" }));
    await screen.findByText("Restarting the daemon");
    events.drop();
    expect(await screen.findByText(/^Reconnecting/)).toBeVisible();
    expect(await screen.findByText("Connected", {}, { timeout: 5_000 })).toBeVisible();

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Restart daemon" })).toBeNull(),
    );
    expect(within(line("log.level")).getByText("debug")).toBeVisible();
  });
});
