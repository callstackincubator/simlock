export {
  type IpcConnection,
  type IpcConnector,
  IpcError,
  type IpcListenerFactory,
  isEndpointAbsent,
  MemoryIpcTransport,
  NodeIpcTransport,
  subscribeListener,
} from "./ipc.js";
// fallow-ignore-next-line unused-type -- public port contract for consumers that need normalized error codes.
export type { IpcErrorCode } from "./ipc.js";
// fallow-ignore-next-line unused-type -- public listener lifecycle contract.
export type { IpcListener } from "./ipc.js";
export { type LeaseSocket, type LeaseSocketAccept, MemoryLeaseSocket } from "./lease-socket.js";
export type { SessionConnection, SessionOutcome } from "./session-socket.js";
/**
 * why: ADR 0005 §33's uplink port and its in-memory adapter. The WebSocket adapters are
 * deliberately *not* re-exported here: they live in `../ws-uplink/index.js`, which imports `ws`
 * statically, and only the daemon entrypoint needs them. `net/websocket-client.ts` (re-exported)
 * loads `ws` with `import()` on its first `connect`, so only `simlock tunnel` loads it in the
 * CLI; the MCP server never does.
 */
export {
  createConnectionPair,
  MemoryUplinkTransport,
  resolveUplinkUrl,
  uplinkOutcome,
  UplinkError,
  uplinkTokenId,
  UPLINK_PATH,
  WORKER_ID_HEADER,
  WORKER_LABEL_HEADER,
  type AcceptedUplink,
  type ClaimedUplinkIdentity,
  type UplinkAuthOutcome,
  type UplinkAuthResult,
  type UplinkConnector,
  type UplinkDialOptions,
  type UplinkHandlers,
  type UplinkListener,
  type MemoryTransportConnection,
  type UplinkListenerFactory,
  type UplinkTransportConnection,
} from "./uplink.js";
// fallow-ignore-next-line unused-type -- public port contract for consumers that branch on why a dial failed.
export type { UplinkErrorCode } from "./uplink.js";
