import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SETTING_DEFAULTS } from "../../model/settings";
import { SettingsBody } from "./index";

const console = {
  change: () => undefined,
  setSidebarCollapsed: () => undefined,
  settings: SETTING_DEFAULTS,
  sidebarCollapsed: false,
};

function render(daemon: Parameters<typeof SettingsBody>[0]["daemon"]): string {
  return renderToStaticMarkup(
    <SettingsBody
      console={console}
      daemon={daemon}
      copy={() => undefined}
      edit={() => undefined}
      restart={() => undefined}
    />,
  );
}

describe("the Settings page", () => {
  it("shows the console choices and the daemon's settings by section", () => {
    const html = render({
      kind: "view",
      view: {
        data: {
          rows: [
            {
              id: "lease.defaultTtlMs",
              key: "lease.defaultTtlMs",
              section: "lease",
              value: "600000",
              when: "On restart",
            },
            {
              id: "gateway.token",
              key: "gateway.token",
              section: "gateway",
              value: "[redacted]",
              when: "On restart",
            },
          ],
        },
        kind: "ready",
      },
    });

    expect(html).toContain("Settings");
    for (const label of ["Theme", "Sidebar", "Default range", "Rows per page", "Holder ids"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("Changes are written to config.json");
    expect(html).toContain("lease.defaultTtlMs");
    expect(html).toContain("600000");
    expect(html).toContain("[redacted]");
  });

  it("says it is loading and reports an empty config", () => {
    expect(render({ kind: "view", view: { kind: "loading" } })).toContain("Loading");
    expect(render({ kind: "view", view: { data: { rows: [] }, kind: "ready" } })).toContain(
      "reports no settings",
    );
  });
});
