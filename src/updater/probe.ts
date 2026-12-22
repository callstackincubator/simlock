import { connectSimlockAdmin } from "../admin/index.js";
import { NodeIpcTransport, isEndpointAbsent, type IpcConnector } from "../ports/link/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { DaemonProbe } from "./index.js";

export interface DaemonProbeOptions {
  readonly dataDirectory: string;
  readonly filesystem: Filesystem;
  readonly ipc?: IpcConnector;
}

// why: a socket file outlives its daemon and a stopping daemon accepts then closes connections, so only a refused or missing endpoint proves no daemon holds it; any other failure cannot prove it.
export async function socketHeld(ipc: IpcConnector, endpoint: string): Promise<boolean> {
  try {
    await (await ipc.connect(endpoint)).close();
    return true;
  } catch (error: unknown) {
    return !isEndpointAbsent(error);
  }
}

// why: the admin client is the only way the updater talks to the daemon, as any CLI does.
export function createDaemonProbe(options: DaemonProbeOptions): DaemonProbe {
  const { dataDirectory, filesystem } = options;
  const endpoint = resolveDaemonSocketPath(dataDirectory);
  const ipc = options.ipc ?? new NodeIpcTransport();
  const connect = async (): Promise<Awaited<ReturnType<typeof connectSimlockAdmin>>> => {
    const credential = (await filesystem.readFile(`${dataDirectory}/admin.token`)).trim();
    return connectSimlockAdmin({ endpoint, ipc, credential });
  };
  const use = async <T>(
    work: (client: Awaited<ReturnType<typeof connectSimlockAdmin>>) => Promise<T>,
  ): Promise<T> => {
    const client = await connect();
    try {
      return await work(client);
    } finally {
      await client.close();
    }
  };
  return {
    stop: () =>
      use(async (client) => {
        await client.stopDaemon();
      }),
    listening: () => socketHeld(ipc, endpoint),
    state: async () => {
      try {
        return await use(async (client) => {
          const answer = await client.updateDaemon({ query: true });
          return { health: answer.health, version: answer.version };
        });
      } catch {
        return undefined;
      }
    },
  };
}
