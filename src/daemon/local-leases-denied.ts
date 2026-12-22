import { isLoopbackHost } from "../shared/loopback-host/index.js";
import { DispatchError } from "../dispatch/index.js";

const LEAD = "This worker takes leases only through its gateway";
const ON_GATEWAY_MACHINE = "or on the gateway's own machine pass --gateway";

// why: ADR 0097 §I2: the refusal names an address `SIMLOCK_URL` takes, built from `gateway.url` (a ws:// or wss:// URL the config load has checked); a gateway under a path takes no `SIMLOCK_URL`, so it points at the HTTP API there.
export function localLeasesDenied(gatewayUrl: string): DispatchError {
  const parsed = new URL(gatewayUrl);
  const scheme = parsed.protocol === "wss:" ? "https:" : "http:";
  const origin = `${scheme}//${parsed.host}`;
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path !== "") {
    const address = `${origin}${path}`;
    return new DispatchError(
      "LOCAL_LEASES_DENIED",
      `${LEAD} (${address}). Use the gateway's HTTP API with an agent token, ${ON_GATEWAY_MACHINE}`,
      { gatewayUrl: address },
    );
  }
  const plain = scheme === "http:" && !isLoopbackHost(parsed.hostname);
  const setting = plain
    ? `SIMLOCK_URL=${origin}, SIMLOCK_ALLOW_INSECURE_HTTP=1 (the token is sent unencrypted) and SIMLOCK_TOKEN`
    : `SIMLOCK_URL=${origin} and SIMLOCK_TOKEN`;
  return new DispatchError(
    "LOCAL_LEASES_DENIED",
    `${LEAD}. Set ${setting} to an agent token, ${ON_GATEWAY_MACHINE}`,
    { gatewayUrl: origin },
  );
}
