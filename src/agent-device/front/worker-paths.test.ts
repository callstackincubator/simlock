import { describe, expect, it } from "vitest";
import { withoutWorkerPaths } from "./worker-paths.js";

// why: the agent-device proxy in front of the edge sends no `content-length` today, so no edge test can see the header the rewrite must drop; a stale length would cut the rewritten stream short.
describe("withoutWorkerPaths", () => {
  it("a reply that declares the length of the stream it came in is answered without `content-length`, its status and other headers kept", async () => {
    const line = `${JSON.stringify({ id: 1, result: { data: { sessionStateDir: "/w/s" }, ok: true } })}\n`;
    const upstream = new Response(line, {
      headers: { "content-length": String(line.length), "x-kept": "yes" },
      status: 200,
    });

    const answered = withoutWorkerPaths(upstream);

    expect(answered.headers.get("content-length")).toBeNull();
    expect(answered.headers.get("x-kept")).toBe("yes");
    expect(answered.status).toBe(200);
    expect(await answered.text()).toBe(
      `${JSON.stringify({ id: 1, result: { data: {}, ok: true } })}\n`,
    );
  });
});
