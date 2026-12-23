import { objectValidator } from "../shared/validation/index.js";
import type { OptionalModuleDescriptor } from "../modules/index.js";

export type TunnelModuleConfig = Record<string, never>;

export const tunnelDescriptor: OptionalModuleDescriptor<TunnelModuleConfig> = {
  config: {
    defaults: {},
    gatewayKeys: [],
    validator: objectValidator({}),
  },
  http: {
    routes: [
      {
        method: "get",
        path: "/v1/leases/{id}/tunnel",
        description:
          "Open a tunnel socket for a lease's device over a WebSocket: the lease's holder or an operator. Each message is one tag byte, a 4-byte big-endian connection number and a payload. The holder sends HELLO with up to 8 tunnels, each {kind, devicePort} or, for an Android emulator's adb port, {kind: emulator, emulatorPort: adb}; the server answers READY with the same list, or REFUSED {code, message} and close 4003, and then nothing the HELLO named stays set up. A reverse tunnel's connections from the device to devicePort arrive as OPEN and DATA; for a forward tunnel the holder sends OPEN {kind: forward, devicePort} with an even connection number above its last, and the worker opens that device port; for an emulator tunnel the holder sends OPEN {kind: emulator, emulatorPort: adb} the same way, and the worker connects to the emulator's adb port. Both run under a 262144-byte window per direction. The socket closes 4001 with the lease-end reason when the lease ends or with identity expired when the caller's token or sign-in does, 4003 with token revoked when the token is revoked, and 1001 when the daemon stops. A lease the caller does not own answers 404, as an unknown one does. A plain GET without an upgrade answers 426. Served only when capabilities.tunnel.enabled is true on the daemon that answers; through a gateway the lease's worker needs it too, and the socket also closes 1011 when that worker stops answering and 1001 when the gateway stops.",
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
              "A gateway's worker does not take tunnels, or does not answer the socket within 10 s.",
            errorCodes: ["TUNNEL_UNAVAILABLE", "WORKER_UNREACHABLE"],
          },
        },
      },
    ],
  },
  name: "tunnel",
};
