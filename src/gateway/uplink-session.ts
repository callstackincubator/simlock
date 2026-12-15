import type { ProtocolRange } from "../contract/protocol/index.js";
import type { LinkChannelErrorReason, LinkConnection, LinkOptions } from "../link/index.js";
import type { UplinkTransportConnection } from "../ports/link/index.js";
import type { GatewayWorkerClient } from "./worker-client.js";

/**
 * why: ADR 0106 §2: the two components a worker's uplink is made of, the channel link (`src/link`)
 * and the typed client over it (`src/simlock-client`), are built by the host and handed in, so the
 * gateway imports neither at run time. What bounds a worker stays here: the gateway picks the
 * link's end and the client's reply cap (`WORKER_REPLY_MAX_LINE_CHARS` in `worker-link.ts`), and
 * the host only forwards them.
 */
export interface GatewayUplinkSession {
  /** why: the accepted uplink transport carries channels only once the link wraps it. */
  readonly link: (transport: UplinkTransportConnection, options: LinkOptions) => LinkConnection;
  /** why: the gateway drives a worker as an admin session, plus the relay methods `simlock/admin` does not export. */
  readonly client: (options: {
    readonly connection: LinkConnection;
    readonly principal: string;
    readonly maxLineChars: number;
    readonly protocolRange: ProtocolRange;
  }) => Promise<GatewayWorkerClient>;
  /** why: a relay tells a worker's stop, abort or close apart from its own failure by the channel's reason. */
  readonly channelErrorReason: (error: unknown) => LinkChannelErrorReason | undefined;
}
