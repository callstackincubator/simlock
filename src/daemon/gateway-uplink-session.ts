import type { ProtocolRange } from "../contract/protocol/index.js";
import { createLink, LinkChannelError, type LinkConnection } from "../link/index.js";
import {
  connectSimlockClient,
  type UplinkClientMethods,
  type SimlockAdminClient,
} from "../simlock-client/client.js";

/**
 * why: the host builds what a gateway's worker uplink is made of (ADR 0106 §2), so the gateway
 * imports neither the link nor the typed client at run time. It forwards the gateway's own
 * choices (the link's end, the client's reply cap) unchanged; `main.ts` hands it to the gateway.
 */
export const gatewayUplinkSession = {
  channelErrorReason: (error: unknown) =>
    error instanceof LinkChannelError ? error.reason : undefined,
  client: async (options: {
    readonly connection: LinkConnection;
    readonly principal: string;
    readonly maxLineChars: number;
    readonly protocolRange: ProtocolRange;
  }): Promise<SimlockAdminClient & UplinkClientMethods> =>
    // why: the gateway's session is the one client that also makes these calls, which `simlock/admin` does not export.
    (await connectSimlockClient(options, true)) as SimlockAdminClient & UplinkClientMethods,
  link: createLink,
};
