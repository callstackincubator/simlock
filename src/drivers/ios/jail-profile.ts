/** why: ADR 0103 §3: one allow and deny-unless-granted pair per listed port is appended last, because the loopback rules must come after every path rule and a port list cannot pass as one `NAME=VALUE`; the ports are whole numbers the config checked, so nothing else reaches the text. */
export function profileText(base: string, udid: string, ports: readonly number[]): string {
  const pairs = ports.map(
    (port) =>
      `(allow network-outbound (remote tcp "localhost:${String(port)}"))\n` +
      `(deny network-outbound (require-all (remote tcp "localhost:${String(port)}") (require-not (extension "com.simlock.loopback.${udid}.${String(port)}"))))\n`,
  );
  return `${base}${base.endsWith("\n") ? "" : "\n"}${pairs.join("")}`;
}
