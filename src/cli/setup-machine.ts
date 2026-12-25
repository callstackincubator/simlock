import type { DoctorReport } from "../admin/index.js";
import { connectDaemonClient } from "./connect.js";
import type { CommandContext } from "./tree.js";

export type Platform = "ios" | "android";

export interface Machine {
  readonly summary: string;
  readonly findings: DoctorReport["findings"];
}

export function platformsOf({ environment }: CommandContext): readonly Platform[] {
  const host = environment.hostPlatform ?? process.platform;
  return host === "darwin" ? ["ios", "android"] : ["android"];
}

function platformSummary(platform: Platform, report: DoctorReport): string {
  const missing: string[] = [];
  const unavailable: string[] = [];
  for (const finding of report.findings) {
    if (finding.kind === "prerequisite-missing" && finding.platform === platform) {
      missing.push(finding.prerequisite);
    }
    if (finding.kind === "driver-unavailable" && finding.platform === platform) {
      unavailable.push(finding.reason);
    }
  }
  if (missing.length > 0) return `${platform} missing: ${missing.join(", ")}`;
  if (unavailable.length > 0) return `${platform} unavailable: ${unavailable.join(", ")}`;
  return `${platform} ok`;
}

export function machineOf(context: CommandContext, report: DoctorReport): Machine {
  return {
    summary: platformsOf(context)
      .map((platform) => platformSummary(platform, report))
      .join(", "),
    findings: report.findings,
  };
}

export interface MachineCheck {
  readonly report: DoctorReport;
  /** why: the installed versions by platform; absent when the worker could not list them, which is not the same as none. */
  readonly versions: Readonly<Record<Platform, readonly string[]>> | undefined;
}

export async function checkMachine(
  { environment, token }: CommandContext,
  options: { readonly listVersions: boolean; readonly stopped?: AbortSignal },
): Promise<MachineCheck> {
  const client = await connectDaemonClient(
    environment,
    token,
    options.stopped && { signal: options.stopped },
  );
  const letGo = (): void => void client.close().catch(() => undefined);
  try {
    // why: a check nobody waits for any more must not keep the process until the daemon answers.
    options.stopped?.throwIfAborted();
    options.stopped?.addEventListener("abort", letGo, { once: true });
    const report = await client.runDoctor({});
    const listed = options.listVersions
      ? await client.listComponents().catch(() => undefined)
      : undefined;
    const of = (platform: Platform): readonly string[] => [
      ...new Set(
        listed?.components
          .filter((component) => component.platform === platform)
          .map(({ version }) => version),
      ),
    ];
    return {
      report,
      versions: listed === undefined ? undefined : { ios: of("ios"), android: of("android") },
    };
  } finally {
    options.stopped?.removeEventListener("abort", letGo);
    await client.close();
  }
}

/** why: a platform that is ready and has no version cannot lease yet, and only a person or a flag may start a download of gigabytes. */
export function installCommand(platform: Platform): string {
  return `simlock component install ${platform === "ios" ? "ios latest" : "android 36"}`;
}

export function hasProblem({ report }: MachineCheck, platform: Platform): boolean {
  return platformSummary(platform, report) !== `${platform} ok`;
}

export function lacksVersion(check: MachineCheck, platform: Platform): boolean {
  return check.versions?.[platform].length === 0 && !hasProblem(check, platform);
}
