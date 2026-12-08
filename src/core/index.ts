export {
  ALERT_EVENTS,
  ALERT_FORMATS,
  type AlertDestination,
  type AlertEventName,
  type AlertFormatName,
  type Config,
  type ConfigLayerOptions,
  type ConfigOverrides,
  type DaemonMode,
  driverConfig,
  type DriverConfigEntry,
  effectiveAllowDownload,
  loadConfig,
  loadConfigWithDefaults,
  type MaxPerRequester,
  type ModuleConfigEntry,
  configFromLayers,
  readConfigFile,
  REDACTED_VALUE,
  redactConfig,
} from "./config.js";
export {
  applyConfigChange,
  checkChangeKeys,
  checkConfigFile,
  type ConfigChange,
  createLiveSettings,
  type LiveSettings,
  isLiveChange,
} from "./config-change.js";
export {
  isPlain,
  PROGRAM_SETTING_KEYS,
  SECRET_SETTING_KEYS,
  settingsRows,
  valueAt,
} from "./settings-rows.js";
export {
  // fallow-ignore-next-line unused-type -- public Config surface (config.downloads.policy); no in-tree consumer names it directly yet
  type DownloadPolicy,
} from "./config-types.js";
export {
  type AbsentReason,
  DEVICE_CLASSES,
  type DeviceClass,
  type DeviceMode,
  type DeviceRecord,
  type DeviceSpec,
  type DeviceTransitionUpdate,
  type LeaseRecord,
  type LeaseRequestFailure,
  type PhysicalClass,
  type Platform,
  type VirtualDevice,
  type VirtualSpec,
  IllegalTransition,
  transition,
  transitionEnteredAt,
} from "./domain.js";
export {
  buildCapacityFigures,
  CapacityCoordinator,
  type CapacityRefusalReason,
  capacityDevice,
  capacityDevices,
  type CapacityReservation,
  plannedCapacityDevice,
} from "./capacity/index.js";
export { automaticCleanupRules, type CleanupRule, type RegistryView } from "./cleanup/index.js";
export { IdleWatch, type SignalReading } from "./idle-watch.js";
export { CleanupReaper } from "./reaper.js";
export {
  booleanValue,
  ConfigError,
  integerInRange,
  invalidValue,
  nonEmptyString,
  objectValidator,
  positiveInteger,
  positiveNumber,
  stringArray,
  type Validator,
} from "./validation.js";
export {
  BootTimeoutError,
  ComponentBusyError,
  ComponentInUseError,
  type ComponentInstallProgress,
  type ComponentInstallResult,
  ComponentInstallTimeoutError,
  ComponentNotOwnedError,
  type ComponentReceipt,
  type ComponentRemoval,
  COMPONENT_REMOVAL_TIMEOUT_MS,
  type DeviceRequest,
  type ExactDeviceRequest,
  DiskSpaceGuard,
  type Driver,
  type DriverAdvisory,
  type DriverCatalogEntry,
  type DriverComponent,
  DriverCrashError,
  type DeviceDataTable,
  type DriverDevice,
  type DriverEstimate,
  type DriverReality,
  type DriverSettleResult,
  type DriverSource,
  type DriverRejection,
  type DriverToolVersion,
  InsufficientDiskSpaceError,
  type InstalledComponent,
  type LegacyDevice,
  LicenseNotAcceptedError,
  type ObservedDevice,
  type ObservedRunState,
  type PassthroughCommand,
  isPhysicalDriverDevice,
  type PhysicalDriverDevice,
  type DriverRefusalReason,
  type VirtualDriverDevice,
  type PhysicalInspection,
  type EnrolledPhysical,
  type PresentPhysical,
  toDriverDevice,
  uninstallPlan,
  type PrerequisiteCheck,
  PassthroughRefusedError,
  removeListedComponent,
  RuntimeMissingError,
  sameReceipt,
  UnknownModelError,
  BaselineMismatchError,
  BaselineStaleError,
  BadDeviceRequestError,
  KeptCategoriesError,
  UnsupportedRequestOptionError,
  SeedSettleFailedError,
  SeedSettlerStoppedError,
} from "./driver.js";
export type { SeedSettler } from "./seed-settle/index.js";
export {
  DriverCatalog,
  NoDriverError,
  type ModelPreferences,
  type ScreenAvailability,
  UnknownPassthroughToolError,
} from "./driver-catalog.js";
export {
  DeviceTcpError,
  unsupportedEmulatorPortMessage,
  unsupportedTunnelMessage,
  type DeviceReverse,
  type DeviceTcp,
  type SweptDevice,
} from "./device-tcp.js";
export {
  closeReason,
  type DeviceInput,
  type DeviceInputFactory,
  encodeInputMessage,
  INPUT_TAG,
  MAX_INPUT_MESSAGE_BYTES,
  isUnavailableInput,
  parseClientMessage,
  type InputMessage,
  type InputScreenConfig,
  type UnavailableDeviceInput,
  UNAVAILABLE_INPUT_CONFIG,
} from "./input.js";
export {
  encodeScreenFrame,
  encodeScreenMeta,
  type ScreenCapture,
  type ScreenFeed,
  SCREEN_FRAME_HEADER_BYTES,
  SCREEN_FRAME_TAG,
  type ScreenMeta,
  ScreenNotSupportedError,
  type ScreenSettings,
  ScreenUnavailableError,
} from "./screen.js";
// fallow-ignore-next-line unused-type -- wire-visible rejection vocabulary for Simlock's own adb server.
export type { AdbServerRejectionReason, DriverRejectionReason } from "./driver.js";
export type { SandboxRejectionReason } from "./driver.js";
export { SandboxRejectedError } from "./driver.js";
export {
  Doctor,
  isStalledTransition,
  type OptionalModuleFinding,
  type ServiceCheck,
  type StallInput,
} from "./doctor.js";
export { StartupRead, STARTUP_READ_LIMIT_MS } from "./startup-read.js";
export { type HostFacts, HostFactsReader } from "./host-facts.js";
export { ensureOwnedRoot, OWNED_ROOT_MARKER_FILE, OwnedRootError } from "./device-root.js";
export type { EnsureOwnedRootOptions } from "./device-root.js";
// fallow-ignore-next-line unused-type -- wire-visible rejection vocabulary, carried in the driver.root-rejected payload.
export type { RootRejectionReason } from "./device-root.js";
export type { OwnedRootMarker } from "./device-root.js";
export { InstanceIdentityError, loadInstanceId } from "./instance-identity.js";
// fallow-ignore-next-line unused-type -- public options contract for the daemon composition root.
export type { InstanceIdentityOptions } from "./instance-identity.js";
export { Nuke } from "./nuke.js";
export { unmetNames } from "./unmet-names.js";
export { type NukeExecutor } from "./core-ports.js";
export { registryOwner } from "./registry-schema.js";
export {
  BaselineInUseError,
  BaselineSaveFailedError,
  BaselineService,
  type CurrentBaseline,
  UnknownBaselineError,
} from "./baselines.js";
export { baselinesOwner } from "./baselines-schema.js";
export { warmPoolOwner } from "./warm-pool/index.js";
export { RegistryLoadError } from "./registry-rows.js";
export { Registry, RegistryEventError, UnknownDeviceError, UnknownLeaseError } from "./registry.js";
export {
  ComponentInstaller,
  ComponentInstallerClosedError,
  type ComponentInstallerProgress,
} from "./component-installer.js";
export { SerializedDecision } from "./serialized-decision.js";
export {
  type CapacityReader,
  type MemoryPressureReader,
  type CatalogReader,
  type LeaseExpirer,
  type PassthroughResolver,
  type WarmKindForgetter,
  type WarmPoolReader,
} from "./core-ports.js";
export { findCatalogModel, modelClass, pairedRuntimes } from "./catalog-match.js";
export {
  type DeviceRequirement,
  type FittableSpec,
  fits,
  fitsPhysical,
  type LeaseGrant,
  noPhysicalMatch,
  type PhysicalDevice,
  type PhysicalRequest,
} from "./domain.js";
export {
  type LatestPresence,
  latestPresence,
  type PhysicalRead,
  readPhysicalPresence,
  readPhysicalPresenceDetail,
} from "./physical-presence.js";
export {
  type DriverCatalogImage,
  type DriverModelDetail,
  type MissingPrerequisite,
  type ObservedMark,
  type PassthroughContext,
  type ReclaimResult,
} from "./driver.js";
export { type Core, type CoreConfig, type CorePorts, createCore } from "./create-core.js";
export { DeviceOperationClaims, type DeviceOperationClaim } from "./device-operation-claims.js";
export {
  DeviceBusyError,
  DeviceNotEnrollableError,
  PhysicalEnrollment,
  PhysicalInspectionError,
  UnknownEnrolledDeviceError,
  VirtualDeviceTagsError,
} from "./physical-enrollment.js";
export { PhysicalAutoEnrollment } from "./physical-auto-enrollment.js";
export { DeviceProvisioner } from "./device-provisioner.js";
export {
  baselineMismatch,
  exactRequirement,
  isSettled,
  type LeaseProgress,
  type LeaseRequestRecord,
  mayBeGranted,
  sameSpec,
  specMode,
  type LeaseTiming,
  type TargetResolution,
  type WaitingDemand,
} from "./domain.js";
export { classCandidates } from "./catalog-match.js";
export { ComponentBeingRemovedError } from "./component-installer.js";
export { type AcquisitionMaintenance } from "./nuke-service.js";
export { ManagedDeviceLifecycle, type ReadyDeviceHandoff } from "./managed-device-lifecycle.js";
export { type ReleasedLease } from "./registry.js";
export { stableError } from "./stable-error.js";
export {
  type LeaseRequestLimits,
  type LeaseRequestOutcome,
  type LeaseRequestStore,
  type NewLeaseRequest,
  newLeaseRequestId,
  newLeaseRequestRecord,
  retainedLeaseRequests,
  withNewLeaseRequest,
  withSettledLeaseRequest,
} from "./lease-request-store.js";
export {
  selectIdleRunningVictim,
  selectManagedVictim,
  type IdleVictimScope,
} from "./idle-order.js";
export { ReclaimCoordinator } from "./reclaim-coordinator.js";
export { sweepWriteLeftovers } from "./write-leftovers.js";

export { createUsageReader, type UsageReader } from "./usage/index.js";
