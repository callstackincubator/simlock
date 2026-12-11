const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

// why: the one place that says which hosts are this machine for a farm address: `checkedFarmUrl` lets plain http go there, and a refused local lease names the same hosts.
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}
