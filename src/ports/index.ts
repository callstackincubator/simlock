export {
  type Filesystem,
  isMissingPathError,
  MemoryFilesystem,
  NodeFilesystem,
} from "./filesystem/index.js";
export type { PathDetails } from "./filesystem/index.js";
export { readPackageVersion } from "./host/index.js";
export {
  DATA_DIRECTORY_MODE,
  daemonDataDirectory,
  type DaemonRole,
  type DaemonFlag,
  type DaemonHome,
  isPipeEndpoint,
  resolveDaemonHome,
  resolveDaemonSocketPath,
  resolveSimlockHome,
  SocketPathTooLongError,
} from "./service/index.js";
export {
  DAEMON_STARTUP_TIMEOUT_MS,
  type DaemonExit,
  type DaemonLauncher,
  FakeDaemonLauncher,
  type LaunchedDaemon,
  NodeDaemonLauncher,
  startErrorFrom,
  startTimeoutMessage,
} from "./service/index.js";
export {
  type IpcConnection,
  type IpcConnector,
  IpcError,
  type IpcListenerFactory,
  isEndpointAbsent,
  MemoryIpcTransport,
  NodeIpcTransport,
} from "./link/index.js";
// fallow-ignore-next-line unused-type -- public port contract for consumers that need normalized error codes.
export type { IpcErrorCode } from "./link/index.js";
// fallow-ignore-next-line unused-type -- public listener lifecycle contract.
export type { IpcListener } from "./link/index.js";
export { launcherFor } from "./service/index.js";
export {
  FakeServiceManager,
  LaunchdServiceManager,
  productionServiceManager,
  ServiceFailedError,
  type ServiceDefinition,
  type ServiceManager,
  serviceDefinition,
  type ServiceManagerName,
  type ServiceState,
  TaskSchedulerServiceManager,
} from "./service/index.js";
export { type LeaseSocket, type LeaseSocketAccept, MemoryLeaseSocket } from "./link/index.js";
export type { SessionConnection, SessionOutcome } from "./link/index.js";
export { type Clock, FakeClock, setTimerAt, SystemClock, type TimerHandle } from "./clock/index.js";
/**
 * why: ADR 0005 §33's uplink port and its in-memory adapter. The WebSocket adapters are
 * deliberately *not* re-exported here: they live in `./ws-uplink/uplink-websocket.js`, which imports `ws`
 * statically, and only the daemon entrypoint needs them. `net/websocket-client.ts` (re-exported)
 * loads `ws` with `import()` on its first `connect`, so only `simlock tunnel` loads it in the
 * CLI; the MCP server never does.
 */
export {
  createConnectionPair,
  MemoryUplinkTransport,
  uplinkOutcome,
  UplinkError,
  type AcceptedUplink,
  type UplinkAuthOutcome,
  type UplinkAuthResult,
  type UplinkConnector,
  type UplinkDialOptions,
  type UplinkListener,
  type MemoryTransportConnection,
  type UplinkListenerFactory,
  type UplinkTransportConnection,
} from "./link/index.js";
// fallow-ignore-next-line unused-type -- public port contract for consumers that branch on why a dial failed.
export type { UplinkErrorCode } from "./link/index.js";
export {
  JsonLinesLogger,
  type LogLevel,
  type Logger,
  MemoryLogSink,
  NodeFileLogSink,
  NoopLogger,
} from "./logging/index.js";
// fallow-ignore-next-line unused-type -- public shape of a parsed log line, for consumers of MemoryLogSink.records.
export type { LogRecord } from "./logging/index.js";
export {
  FakeKeySetFetcher,
  KEY_SET_MAX_BYTES,
  type KeySetFetcher,
  NodeKeySetFetcher,
} from "./keys/index.js";
export { CryptoIdGenerator, type IdGenerator } from "./ids/index.js";
export { CryptoTokenSecrets, type TokenSecrets } from "./ids/index.js";
export { FakeSystemStats, NodeSystemStats, type SystemStats } from "./stats/index.js";
export { FakeHostInfo, type HostInfo, type HostSystem, NodeHostInfo } from "./host/index.js";
export { FakeParentWatch, NodeParentWatch, type ParentWatch } from "./supervision/index.js";
export type { ParentWatchHandle } from "./supervision/index.js";
export { FakeProcessSupervisor, NodeProcessSupervisor } from "./supervision/index.js";
export type { ProcessSupervisor } from "./supervision/index.js";
// fallow-ignore-next-line unused-type -- public shape of FakeProcessSupervisor.signals.
export type { SignalRecord } from "./supervision/index.js";
export { FakeTcpProbe, NodeTcpProbe } from "./net/index.js";
export {
  FakeTcpListenerFactory,
  NodeTcpListenerFactory,
  type TcpListener,
  type TcpListenerFactory,
} from "./net/index.js";
export {
  FakeTcpPeer,
  FakeTcpStreamConnector,
  NodeTcpStreamConnector,
  type LoopbackHost,
  type TcpStream,
  type TcpStreamConnector,
} from "./net/index.js";
export {
  type BytePipeExit,
  type BytePipeLauncher,
  type BytePipeProcess,
  FakeBytePipeLauncher,
  NodeBytePipeLauncher,
} from "./supervision/index.js";
// fallow-ignore-next-line unused-type -- public shape of FakeTcpProbe.sends.
export type { FakeSend } from "./net/index.js";
export type { TcpProbe } from "./net/index.js";
export { LoggingProcessRunner } from "./supervision/index.js";
export {
  exitCodeOf,
  ExecOutputDeliveryStalledError,
  InputStreamFailedError,
  type BoundedRunOptions,
  NodeProcessRunner,
  type ProcessHandle,
  ProcessSpawnError,
  type ProcessResult,
  type ProcessRunner,
  type ProcessRunOptions,
  type ProcessStreamOptions,
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
  type StreamingProcessHandle,
  type StreamingProcessResult,
} from "./process/index.js";
export {
  type AccessEntry,
  type DirectoryAccessReader,
  FakeDirectoryAccessReader,
  PowerShellDirectoryAccessReader,
} from "./host/index.js";
export {
  FakeProcessTable,
  NodeProcessTable,
  type ProcessEntry,
  type ProcessTable,
} from "./supervision/index.js";
export {
  type CpuCounters,
  // fallow-ignore-next-line unused-type -- the root surface keeps every name it exported before the split; no module imports it today.
  type CpuTimes,
  DarwinHostLoadProbe,
  type DiskCounters,
  FakeHostLoadProbe,
  type HostLoadCounters,
  type HostLoadProbe,
  LinuxHostLoadProbe,
  type MemoryCounters,
  productionHostLoadProbe,
  WindowsHostLoadProbe,
} from "./host/index.js";
export {
  FakeSqliteOpener,
  filterSqliteExperimentalWarning,
  inTransaction,
  isLockError,
  NodeSqliteOpener,
  passesQuickCheck,
  SqliteUnavailableError,
} from "./storage/index.js";
export type {
  SqliteDatabase,
  SqliteOpener,
  SqliteSchemaOwner,
  SqliteStatement,
  SqliteValue,
} from "./storage/index.js";
export { FetchWebhookPoster, type WebhookPoster } from "./net/index.js";
export { FakeNpmCli, NodeNpmCli, type NpmCli, type NpmOutcome } from "./service/index.js";
export {
  FakeUpdaterLauncher,
  type LaunchedUpdater,
  NodeUpdaterLauncher,
  type UpdaterLauncher,
} from "./service/index.js";
export {
  FakeWebSocketClientConnector,
  NodeWebSocketClientConnector,
  WebSocketRefusedError,
  type WebSocketClient,
  type WebSocketClientConnector,
} from "./net/index.js";
export { FakeHttpJsonClient, FetchHttpJsonClient, type HttpJsonClient } from "./net/index.js";
export {
  FakeHttpStreamClient,
  NodeHttpStreamClient,
  type HttpStreamAnswer,
  type HttpStreamClient,
  type HttpStreamRequest,
} from "./net/index.js";
export {
  defaultWorkerLockPath,
  NodeWorkerLock,
  type WorkerLockHandle,
  // fallow-ignore-next-line unused-type -- the root surface keeps every name it exported before the split; no module imports it today.
  type WorkerLockOwner,
} from "./host/index.js";
