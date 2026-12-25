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
} from "./paths.js";
export {
  DAEMON_STARTUP_TIMEOUT_MS,
  type DaemonExit,
  type DaemonLauncher,
  FakeDaemonLauncher,
  type LaunchedDaemon,
  NodeDaemonLauncher,
  startTimeoutMessage,
} from "./daemon-launcher.js";
export { daemonCommand } from "./daemon-command.js";
export { loggedStartError, startErrorFrom } from "./start-error.js";
export { onLauncherGone } from "./launcher-pipe.js";
export { launcherFor } from "./service-launcher.js";
export {
  FakeServiceManager,
  LaunchdServiceManager,
  productionServiceManager,
  type AtBootAccount,
  type InstalledService,
  type ServiceDefinition,
  type ServiceInstallOptions,
  type ServiceManager,
  serviceDefinition,
  type ServiceManagerName,
  type ServiceState,
  type SudoApproval,
} from "./service-manager.js";
export { SystemdServiceManager } from "./systemd-service.js";
export { TaskSchedulerServiceManager } from "./task-scheduler-service.js";
export { restoring, ServiceFailedError, ServiceLostError } from "./service-restore.js";
export {
  FakeNpmCli,
  NodeNpmCli,
  type NpmCli,
  type NpmInstallOptions,
  type NpmJsonOutcome,
  type NpmOutcome,
  type NpmReleaseOutcome,
} from "./npm-cli.js";
export {
  FakeReleaseCheck,
  NodeReleaseCheck,
  type ReleaseCheck,
  type ReleaseCheckOutcome,
} from "./release-check.js";
export {
  FakeUpdaterLauncher,
  type LaunchedUpdater,
  NodeUpdaterLauncher,
  type UpdaterLauncher,
} from "./updater-launcher.js";
export type { SavedDaemon } from "./saved-daemon.js";
