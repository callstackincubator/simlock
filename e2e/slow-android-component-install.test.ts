import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { PublishedImages } from "../src/drivers/android/index.js";
import { hostAbiFor } from "../src/shared/android-abi/index.js";
import type { AndroidSdkPaths } from "../src/drivers/android/testing.js";
import { SystemClock } from "../src/ports/clock/index.js";
import { isMissingPathError, NodeFilesystem } from "../src/ports/filesystem/index.js";
import { FetchPublishedListReader } from "../src/ports/http/index.js";
import { waitFor, withDaemon } from "./helpers/index.js";
import { ANDROID_SDK, requireAndroidSdk } from "./helpers/test-android-sdk.js";

const MEBIBYTE = 1024 ** 2;
// why: one of the smallest `google_apis` images: about 1.2 GiB to download and 3 GiB on disk.
const LEVEL = "30";
const INSTALL_MS = 1_800_000;
const SAMPLE_MS = 500;
const filesystem = new NodeFilesystem();

/**
 * why: an SDK folder of its own, so the install and its removal touch nothing in the real one. The
 * command-line tools are copied, not linked: `sdkmanager` installs into the SDK its own files are in.
 */
async function emptySdk({ root: realRoot, sdkmanager }: AndroidSdkPaths): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "simlock-empty-sdk-"));
  for (const tool of ["emulator", "platform-tools"]) {
    await symlink(join(realRoot, tool), join(root, tool));
  }
  await mkdir(join(root, "cmdline-tools"));
  // why: the folder is `latest` or a version, as the SDK was installed.
  const tools = dirname(dirname(sdkmanager));
  await cp(tools, join(root, "cmdline-tools", basename(tools)), {
    dereference: true,
    recursive: true,
  });
  await cp(join(realRoot, "licenses"), join(root, "licenses"), { recursive: true });
  return root;
}

/** why: what the install put in the folder; a file that goes while it is counted is not there. */
async function sizeOf(folder: string): Promise<number> {
  try {
    return await filesystem.directorySize(folder);
  } catch (error: unknown) {
    if (isMissingPathError(error)) return 0;
    throw error;
  }
}

/** why: ADR 0148: whether the archive and the unpacked image are on the disk at once decides if the reserve keeps the archive, so the highest use is logged, not only checked. */
async function watchPeak(
  folders: readonly string[],
  until: Promise<unknown>,
): Promise<{ readonly peakBytes: number }> {
  let peakBytes = 0;
  let ended = false;
  void until.then(
    () => (ended = true),
    () => (ended = true),
  );
  await waitFor(
    async () => {
      const sizes = await Promise.all(folders.map(sizeOf));
      peakBytes = Math.max(
        peakBytes,
        sizes.reduce((sum, size) => sum + size, 0),
      );
      return ended;
    },
    { interval: SAMPLE_MS, label: "the install ends", timeout: INSTALL_MS + 60_000 },
  );
  return { peakBytes };
}

describe.skipIf(ANDROID_SDK === undefined)(
  "installing a real Android system image",
  { tags: ["slow", "android"] },
  () => {
    it(
      "takes no more disk at any moment than the driver said it needs, and leaves nothing once it is removed",
      async () => {
        const root = await emptySdk(requireAndroidSdk());
        try {
          const env = await withDaemon({
            configOverrides: { downloads: { timeoutMs: INSTALL_MS } },
            driver: "real",
            extraEnv: { ANDROID_HOME: root, ANDROID_SDK_ROOT: root },
          });
          const needs = await new PublishedImages({
            clock: new SystemClock(),
            hostAbi: hostAbiFor(process.arch),
            logger: undefined,
            reader: new FetchPublishedListReader(),
          }).installBytes(LEVEL, new AbortController().signal);
          expect(needs.estimated, "Google's list was read").toBe(false);

          const installing = env.cli(["component", "install", "android", LEVEL], {
            timeout: INSTALL_MS,
          });
          // why: `sdkmanager` works in `.temp` and may keep the archive in `.downloadIntermediates`; both are in the SDK folder.
          const watched = [".temp", ".downloadIntermediates", "system-images"].map((folder) =>
            join(root, folder),
          );
          const [installed, { peakBytes }] = await Promise.all([
            installing,
            watchPeak(watched, installing),
          ]);
          expect(installed.code, installed.stderr).toBe(0);
          expect(installed.json).toMatchObject({ outcome: "installed", version: LEVEL });

          const imageBytes = await sizeOf(join(root, "system-images"));
          console.log(
            `android ${LEVEL}: image ${mebibytes(imageBytes)}, most disk used ${mebibytes(peakBytes)}, reserved ${mebibytes(needs.bytes)}; ` +
              `the archive and the image were on the disk together: ${peakBytes > imageBytes + 100 * MEBIBYTE ? "yes" : "no"}`,
          );
          expect(peakBytes).toBeLessThanOrEqual(needs.bytes + 100 * MEBIBYTE);

          const removed = await env.cli(["component", "remove", "android", LEVEL, "--yes"], {
            timeout: 180_000,
          });
          expect(removed.code, removed.stderr).toBe(0);
          expect(await sizeOf(join(root, "system-images"))).toBeLessThan(MEBIBYTE);
        } finally {
          await rm(root, { force: true, recursive: true });
        }
      },
      INSTALL_MS + 300_000,
    );
  },
);

function mebibytes(bytes: number): string {
  return `${String(Math.round(bytes / MEBIBYTE))} MiB`;
}
