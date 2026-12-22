import { describe, expect, it } from "vitest";

import { createBackendStartSink } from "./backend-start-sink.js";

describe("a started backend reaches core's resume once the sink is bound", () => {
  it("queues a start that comes before binding and runs it once after, runs a start after binding at once, and runs nothing when it is bound again", () => {
    const sink = createBackendStartSink();
    const resumed: string[] = [];
    const resume = (platform: string, backend: string): void => {
      resumed.push(`${platform}:${backend}`);
    };

    sink.start("android", "redroid");
    expect(resumed).toEqual([]);

    sink.bind(resume);
    expect(resumed).toEqual(["android:redroid"]);

    const second: string[] = [];
    sink.bind((platform, backend) => {
      second.push(`${platform}:${backend}`);
    });
    expect(resumed).toEqual(["android:redroid"]);

    sink.start("android", "other");
    expect(resumed).toEqual(["android:redroid", "android:other"]);
    expect(second).toEqual([]);
  });
});
