import { objectValidator } from "../shared/validation/index.js";
import type { OptionalModuleDescriptor } from "../modules/index.js";

export type InputModuleConfig = Record<string, never>;

export const inputDescriptor: OptionalModuleDescriptor<InputModuleConfig> = {
  config: {
    defaults: {},
    gatewayKeys: [],
    validator: objectValidator({}),
  },
  http: {
    routes: [
      {
        method: "get",
        path: "/v1/leases/{id}/input",
        description:
          "Send taps, swipes, keys, buttons and rotations to a lease's device over a WebSocket, in expo serve-sim's messages: the lease's holder or an operator. Each message is one tag byte and UTF-8 JSON. The server sends 0x83 (input admitted), then 0x82 with the screen's {width, height, orientation} (and inputUnavailable or keyboardUnavailable when the device cannot take that input). The socket closes 4001 with the lease-end reason (explicit, killed, expired, idle or device-lost) when the lease ends or with identity expired when the caller's token or sign-in does, 4003 with token revoked when the token is revoked, 1011 when the lease's worker stops answering, 1001 when the daemon stops, and 1013 when the device input failed or 8 sockets are already open. A lease the caller does not own answers 404, as an unknown one does. A plain GET without an upgrade answers 426. Served only when capabilities.input.enabled is true on the daemon that answers; through a gateway the lease's worker needs it too.",
        statuses: {
          101: { description: "The upgrade to a WebSocket." },
          404: {
            description: "No such lease, or not the caller's.",
            errorCodes: ["UNKNOWN_LEASE"],
          },
          426: {
            description: "The request is not a WebSocket upgrade.",
            errorCodes: ["BAD_REQUEST"],
          },
          503: {
            description:
              "A gateway's worker does not take input, or does not answer the socket within 10 s.",
            errorCodes: ["INPUT_UNAVAILABLE", "WORKER_UNREACHABLE"],
          },
        },
      },
    ],
  },
  name: "input",
};
