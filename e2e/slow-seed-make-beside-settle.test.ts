import { loadavg } from "node:os";
import { describe, expect, it } from "vitest";

import { requireAndroidSdk } from "./helpers/test-android-sdk.js";
import { DEVICE_READY_MS, waitFor, withDaemon, type TestEnv } from "./helpers/index.js";
import { sweepStaleDeviceSets } from "./helpers/ios-device-set.js";

/**
 * why: the fast lane proves against fakes that a lease of a new kind aborts a background settle
 * (ADR 0123); only real hardware can show that the cold Android seed make beside a running iOS settle is
 * granted and that the iOS seed is settled later (#2403). The lease is asked 8 s into the iOS
 * background settle, as in the run that failed #2252.
 *
 * Run only through `scripts/slow-e2e.sh e2e/slow-seed-make-beside-settle.test.ts`, never in CI.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** why: an iOS background settle starts only when the worker is quiet, 5 minutes after the last boot (ADR 0107 §1). */
const SETTLE_STARTS_MS = 15 * MINUTE;
/** why: the aborted settle is done again at the next check the gates allow, a settle takes about 3 minutes and at most 15 (ADR 0090). */
const SETTLED_LATER_MS = 40 * MINUTE;
const SETTLE_HEAD_START_MS = 8 * SECOND;
const TEST_TIMEOUT = 120 * MINUTE;

interface SeedEvent {
  readonly event: string;
  readonly timestamp: number;
  readonly payload: {
    readonly platform?: string;
    readonly outcome?: string;
    readonly reason?: string;
  };
}

/** why: the figures the lane's log keeps beside the two times in #2403, written whether or not an assertion later fails. */
interface AskFigures {
  askedAt?: number;
  answeredAfterMs?: number;
  exitCode?: number | null;
  errorCode?: string | undefined;
  load?: number | undefined;
  androidOs?: string | undefined;
}

const seedEvents = async (env: TestEnv): Promise<readonly SeedEvent[]> =>
  (await env.events()).filter((entry) => entry.event.startsWith("seed.settle")) as SeedEvent[];

describe.skipIf(process.platform !== "darwin")(
  "a cold Android seed make beside a background iOS settle",
  { tags: ["slow", "ios", "android"] },
  () => {
    it(
      "is granted when asked 8 s into the settle, ends the settle aborted with seed-make, and has the iOS seed settled later",
      { timeout: TEST_TIMEOUT },
      async () => {
        await sweepStaleDeviceSets();
        requireAndroidSdk();
        const env = await withDaemon({
          driver: "real",
          configOverrides: { idle: { shutdownAfterMs: 300 }, warmPool: { learn: false } },
        });
        const figures: AskFigures = {};
        try {
          const nuked = await env.cli(["nuke", "--delete-devices", "--yes"], {
            timeout: 5 * MINUTE,
          });
          expect(nuked.code, `nuke failed: ${nuked.stderr}`).toBe(0);

          const ios = await env.cli(
            ["lease", "--platform", "ios", "--agent-id", "ios", "--detach"],
            {
              timeout: DEVICE_READY_MS,
            },
          );
          expect(ios.code, `the iOS lease failed: ${ios.stderr}`).toBe(0);
          const iosLease = (ios.json as { lease: { id: string } }).lease.id;
          const released = await env.cli(["release", iosLease], { timeout: 2 * MINUTE });
          expect(released.code, `release failed: ${released.stderr}`).toBe(0);

          let startedAt = 0;
          await waitFor(
            async () => {
              const started = (await seedEvents(env)).find(
                (entry) =>
                  entry.event === "seed.settle-started" && entry.payload.platform === "ios",
              );
              if (started === undefined) return false;
              startedAt = started.timestamp;
              return true;
            },
            {
              interval: 5 * SECOND,
              label: "the iOS background settle started",
              timeout: SETTLE_STARTS_MS,
            },
          );
          await waitFor(async () => Date.now() >= startedAt + SETTLE_HEAD_START_MS, {
            interval: 250,
            timeout: MINUTE,
          });

          figures.askedAt = Date.now();
          figures.load = loadavg()[0];
          const android = await env.cli(
            ["lease", "--platform", "android", "--agent-id", "android", "--detach"],
            { timeout: DEVICE_READY_MS },
          );
          figures.answeredAfterMs = Date.now() - figures.askedAt;
          figures.exitCode = android.code;
          figures.errorCode = (
            android.json as { error?: { code?: string } } | undefined
          )?.error?.code;
          figures.androidOs = (
            android.json as { device?: { spec?: { osVersion?: string } } } | undefined
          )?.device?.spec?.osVersion;
          expect(android.code, `the Android lease failed: ${android.stderr}`).toBe(0);
          const androidLease = (android.json as { lease: { id: string } }).lease.id;
          await env.cli(["release", androidLease], { timeout: 2 * MINUTE });

          const aborted = (await seedEvents(env)).filter(
            (entry) => entry.event === "seed.settle-ended" && entry.payload.platform === "ios",
          );
          expect(
            aborted[0]?.payload,
            "the iOS settle ended aborted for the seed make",
          ).toMatchObject({
            outcome: "aborted",
            reason: "seed-make",
          });

          await waitFor(
            async () =>
              (await seedEvents(env)).some(
                (entry) =>
                  entry.event === "seed.settle-ended" &&
                  entry.payload.platform === "ios" &&
                  (entry.payload.outcome === "settled" || entry.payload.outcome === "cap"),
              ),
            {
              interval: 10 * SECOND,
              label: "the iOS seed settled later",
              timeout: SETTLED_LATER_MS,
            },
          );
        } finally {
          const settleEvents = await seedEvents(env).catch(() => [] as readonly SeedEvent[]);
          // why: the run's figures go to the lane's log, beside the two times in #2403, also when an assertion failed.
          console.info(
            `Android lease: ${figures.answeredAfterMs === undefined ? "no answer" : `answered ${String(figures.answeredAfterMs)} ms after the ask with exit code ${String(figures.exitCode)}, error code ${String(figures.errorCode)}`}, asked at ${String(figures.askedAt)}, machine load ${String(figures.load)} when asked, Android OS granted ${String(figures.androidOs)}; settle events: ${JSON.stringify(
              settleEvents.map((entry) => ({
                event: entry.event,
                timestamp: entry.timestamp,
                payload: entry.payload,
              })),
            )}`,
          );
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 5 * MINUTE })
            .catch(() => undefined);
        }
      },
    );
  },
);
