import {
  BadDeviceRequestError,
  DriverCrashError,
  DriverTimeoutError,
  type DriverComponent,
  type InstalledComponent,
  removeListedComponent,
  RuntimeMissingError,
} from "../../../driver-api/index.js";
import type { Clock } from "../../../ports/clock/index.js";
import type { ProcessRunner } from "../../../ports/process/index.js";
import { runInstallerProcess } from "../../installer-process.js";
import type { BackendComponents } from "../backend.js";
import { NO_SUCH_IMAGE, type Docker } from "./docker.js";
import { REDROID_IMAGE_TAGS, REDROID_REPOSITORY, redroidImageTag } from "./images.js";

const COMPONENT_PREFIX = "redroid-";

/** why: Docker answers a refusal of a delete for an image in use as a conflict, on both image stores (moby v28.0.0: "conflict: unable to remove repository reference ... (must force) - container ..." on the older store, "conflict: unable to delete <tag> (must be forced) - container ..." on the containerd store, "conflict: unable to delete <id> (cannot be forced) - image is being used by running container ..." on both), so the conflict itself is the answer, not one wording of it. */
const IMAGE_IN_USE = /^Error response from daemon: conflict: /m;

/** why: I12: a Redroid image is the component `redroid-<API level>`, so the platform driver sends every such id, and no other, to this backend. */
export function isRedroidComponent(component: string): boolean {
  return component.startsWith(COMPONENT_PREFIX);
}

/** why: the API level a `redroid-<API level>` component is the image of. */
export function redroidLevelOf(component: string): string {
  return component.slice(COMPONENT_PREFIX.length);
}

/** why: B21: an API level simlock has an image of is a missing component a download can supply; any other level, or none, is a runtime no download supplies. */
export function missingRedroidImage(level: string | undefined): RuntimeMissingError {
  const known = level !== undefined && redroidImageTag(level) !== undefined;
  return new RuntimeMissingError(
    "android",
    level ?? "",
    known ? { component: COMPONENT_PREFIX + level } : undefined,
  ).withInstallHint();
}

/** why: with no image installed and no level asked for, the refusal names the newest image the model runs, so the user has a command that supplies one; simlock never pulls it on its own, `--allow-download` included. */
export function noRedroidImage(model: string, newest: string | undefined): RuntimeMissingError {
  if (newest === undefined) {
    return new RuntimeMissingError("android", "default", { downloadable: false });
  }
  const error = new RuntimeMissingError("android", newest);
  error.message = `No Redroid image is installed for ${model}`;
  return error.withRemedy(
    ": ",
    `install one with simlock component install android ${COMPONENT_PREFIX + newest}`,
  );
}

/** why: an installed image the model's API range rules out is no remedy a download offers, so the refusal names the model's range and gives no command. */
export function redroidImageOutOfRange(
  model: string,
  level: string,
  reason: string,
): RuntimeMissingError {
  const error = new RuntimeMissingError("android", level, { downloadable: false });
  error.message = `No Redroid image runs ${model} at Android ${level}: ${reason}`;
  return error;
}

/** why: B22: the refusal for an id no worker serves, naming the ids simlock has an image of, whether or not this worker runs the engine. */
export function unknownRedroidComponent(component: string): BadDeviceRequestError {
  const known = Object.keys(REDROID_IMAGE_TAGS).map((level) => COMPONENT_PREFIX + level);
  return new BadDeviceRequestError(`Unknown component ${component}; known: ${known.join(", ")}`);
}

function imageOf(level: string): string {
  return `${REDROID_REPOSITORY}:${redroidImageTag(level) ?? ""}`;
}

function levelOf(component: string): string {
  const level = component.slice(COMPONENT_PREFIX.length);
  if (!isRedroidComponent(component) || redroidImageTag(level) === undefined) {
    throw unknownRedroidComponent(component);
  }
  return level;
}

function componentOf(level: string, image: { readonly id: string }): InstalledComponent {
  return {
    receipt: { imageId: image.id },
    serves: { backend: "redroid", osVersion: level },
    version: COMPONENT_PREFIX + level,
  };
}

/** why: I12: `docker pull` prints one line per layer, so the percentage is the layers finished of the layers it has announced; a layer the engine already has counts as finished. */
function pullProgress(): (line: string) => number | undefined {
  let announced = 0;
  let finished = 0;
  return (line) => {
    if (line.endsWith(": Pulling fs layer")) {
      announced += 1;
      return undefined;
    }
    if (!line.endsWith(": Pull complete") && !line.endsWith(": Already exists")) return undefined;
    finished += 1;
    return Math.min(100, Math.floor((finished / announced) * 100));
  };
}

export function createRedroidComponents(options: {
  readonly clock: Clock;
  readonly docker: Docker;
  readonly processRunner: ProcessRunner;
}): BackendComponents {
  const { docker } = options;

  async function listComponents(signal?: AbortSignal): Promise<readonly DriverComponent[]> {
    const listed: DriverComponent[] = [];
    for (const level of Object.keys(REDROID_IMAGE_TAGS)) {
      const image = await docker.imageInfo(imageOf(level), signal === undefined ? {} : { signal });
      if (image !== undefined) {
        listed.push({
          ...componentOf(level, image),
          foreignDevices: 0,
          sizeBytes: image.sizeBytes,
        });
      }
    }
    return listed;
  }

  return {
    findComponent: async (component) => {
      const level = levelOf(component);
      const image = await docker.imageInfo(imageOf(level));
      return image === undefined ? undefined : componentOf(level, image);
    },
    installComponent: async (component, install) => {
      const level = levelOf(component);
      const name = imageOf(level);
      // why: a tag that moved upstream would change the id a recorded receipt names, so an image the engine holds is never pulled again.
      const before = await docker.imageInfo(name);
      if (before !== undefined)
        return { ...componentOf(level, before), outcome: "already-installed" };
      const aimed = docker.aimed(["pull", name]);
      const pulled = await runInstallerProcess(
        options.processRunner,
        options.clock,
        "docker",
        aimed.args,
        {
          env: aimed.env,
          onProgress: install.onProgress,
          progressOf: pullProgress(),
          signal: install.signal,
        },
      );
      if (pulled.stopped)
        throw new DriverCrashError(`docker pull ${name} was ended before it finished`);
      if (pulled.result.code !== 0) {
        throw new DriverCrashError(`docker pull ${name} failed: ${pulled.result.stderr.trim()}`);
      }
      const after = await docker.imageInfo(name);
      if (after === undefined) {
        throw new DriverCrashError(
          `docker pull ${name} succeeded but the engine holds no such image`,
        );
      }
      return { ...componentOf(level, after), outcome: "installed" };
    },
    listComponents: async () => listComponents(),
    removeComponent: async (receipt, { signal }) => {
      // why: the listing that follows a delete that ran decides whether the image is gone, so a stop does not end it: the record of a gone image is deleted.
      let deleting = false;
      return removeListedComponent({
        list: async () => listComponents(deleting ? undefined : signal),
        platform: "android",
        receipt,
        remove: async ({ version }) => {
          const name = imageOf(levelOf(version));
          // why: a daemon that is stopping starts no delete, and one already running finishes, the stop waiting for it, since ending `docker image rm` midway leaves the engine's image store half deleted.
          signal.throwIfAborted();
          deleting = true;
          const removed = await docker.run(["image", "rm", name]);
          if (removed.endedBy === "timeout") {
            throw new DriverTimeoutError(`docker image rm ${name} timed out`);
          }
          // why: an image that went between the listing and the delete is the answer the removal wanted; the re-listing after it decides.
          if (removed.code === 1 && NO_SUCH_IMAGE.test(removed.stderr)) return {};
          if (removed.code !== 0) {
            // why: only a refusal the engine words as a conflict is its answer about the image; any other failure is an engine that gave no usable answer.
            throw new DriverCrashError(`docker image rm ${name} failed: ${removed.stderr.trim()}`, {
              answered: IMAGE_IN_USE.test(removed.stderr),
            });
          }
          return {};
        },
      });
    },
  };
}
