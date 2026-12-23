import { isLoopbackHost } from "../shared/loopback-host/index.js";

/**
 * why: what an address says by itself, with no DNS lookup: `loopback` is this machine,
 * `unspecified` is every interface to a listener and this machine to a caller, `private` is a
 * link-local, private or unique-local address, and any other address or name is `other`.
 */
export type HostReach = "loopback" | "unspecified" | "private" | "other";

export function hostReach(host: string): HostReach {
  const name = canonicalHost(host);
  if (name === undefined) return "other";
  if (isLoopbackHost(name)) return "loopback";
  const ipv4 = ipv4Of(name);
  if (ipv4 !== undefined) return ipv4Reach(ipv4);
  return name.startsWith("[") ? ipv6Reach(name) : "other";
}

// why: the URL parser gives an address its one spelling (`127.1`, `0:0:0:0:0:0:0:1`, upper case), so each range is compared once.
function canonicalHost(host: string): string | undefined {
  const bare = host.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  try {
    const { hostname } = new URL(`http://${bare.includes(":") ? `[${bare}]` : bare}`);
    return hostname.replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

function ipv4Of(name: string): string | undefined {
  if (/^[\d.]+$/.test(name)) return name;
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(name);
  if (mapped === null) return undefined;
  return [mapped[1], mapped[2]]
    .map((group) => Number.parseInt(group ?? "", 16))
    .flatMap((group) => [group >> 8, group & 0xff])
    .join(".");
}

const IPV4_REACH: readonly (readonly [RegExp, HostReach])[] = [
  [/^127\./, "loopback"],
  [/^0\.0\.0\.0$/, "unspecified"],
  [/^(10|192\.168|169\.254|172\.(1[6-9]|2\d|3[01]))\./, "private"],
];

function ipv4Reach(address: string): HostReach {
  return IPV4_REACH.find(([range]) => range.test(address))?.[1] ?? "other";
}

function ipv6Reach(name: string): HostReach {
  if (name === "[::]") return "unspecified";
  const first = Number.parseInt(name.slice(1), 16);
  const isUniqueLocal = (first & 0xfe00) === 0xfc00;
  const isLinkLocal = (first & 0xffc0) === 0xfe80;
  return isUniqueLocal || isLinkLocal ? "private" : "other";
}
