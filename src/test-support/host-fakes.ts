import { arch, release, type } from "node:os";

import { FakeHostInfo, type FakeDirectoryAccessReader } from "../ports/host/index.js";
import type {
  ProcessHandle,
  ProcessResult,
  ProcessRunner,
  StreamingProcessHandle,
} from "../ports/process/index.js";
import { FakeReleaseCheck } from "../ports/service/index.js";
import { fakeDirectoryAccess } from "./directory-access.js";

/** why: the default process runner of a daemon a test starts: it starts nothing and says how to. */
export class NoProcessRunner implements ProcessRunner {
  run(command: string): Promise<ProcessResult> {
    return Promise.reject(refusal(command));
  }

  spawn(command: string): ProcessHandle {
    throw refusal(command);
  }

  spawnStreaming(command: string): StreamingProcessHandle {
    throw refusal(command);
  }
}

function refusal(command: string): Error {
  return new Error(
    `a daemon started with hostFakes() starts no process, and was asked for \`${command}\`: ` +
      "pass `processRunner` after the spread, a scripted one or, for a test that runs a real command, `new NodeProcessRunner()`",
  );
}

export interface HostFakes {
  readonly directoryAccess: FakeDirectoryAccessReader;
  readonly hostInfo: FakeHostInfo;
  readonly hostLoadProbe: null;
  readonly processRunner: ProcessRunner;
  readonly releaseCheck: FakeReleaseCheck;
}

// why: a daemon given none of these builds the production adapters, which read this machine at
// every start: `powershell.exe` for the folder's access list, `sw_vers` for the OS version, `pgrep`
// and `top` for fseventsd, the memory counters for load. That is a process or more per start and,
// on a busy machine, the test's timeout (#2141). A daemon a test starts spreads these in first; a
// new port of this kind is added here once.
export function hostFakes(): HostFakes {
  return {
    directoryAccess: fakeDirectoryAccess(),
    // why: what the production adapter answers wherever it starts no process.
    hostInfo: new FakeHostInfo({ arch: arch(), os: type(), osVersion: release() }),
    hostLoadProbe: null,
    processRunner: new NoProcessRunner(),
    // why: the real one starts npm and asks two servers; this one finds every release to be ours.
    releaseCheck: new FakeReleaseCheck(),
  };
}
