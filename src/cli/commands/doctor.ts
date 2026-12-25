// why: findings a person must act on go to stderr and the report to stdout, so a piped report
// stays machine-readable while an operator at a terminal still sees what to do.
import type { DoctorReport } from "../../admin/index.js";
import { connectDaemonClient } from "../connect.js";
import { escapeControl as esc } from "../escape.js";
import { commandArgs, UsageError, writeResult } from "../args.js";
import { nameOf, nodeWarningLine, serviceNode } from "../service-node.js";
import type { CommandContext } from "../tree.js";
import { withoutFinalStop, withStop } from "../../shared/error-message/index.js";

async function run(
  argv: readonly string[],
  { environment, token }: CommandContext,
): Promise<number> {
  const values = commandArgs(argv, {
    fix: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    "purge-orphans": { type: "boolean" },
    yes: { type: "boolean" },
  });
  if (values.help) {
    environment.stdout.write("Usage: simlock doctor [--fix] [--purge-orphans] [--yes]\n");
    return 0;
  }
  const purgeOrphans = values["purge-orphans"] === true;
  if (purgeOrphans) {
    const confirmed =
      values.yes ?? (await environment.confirm?.("Destroy every orphaned device? [y/N] "));
    if (!confirmed) throw new UsageError("doctor --purge-orphans requires confirmation or --yes");
  }
  const client = await connectDaemonClient(environment, token);
  try {
    const response = await client.runDoctor({ fix: values.fix === true, purgeOrphans });
    writeDoctorFindings(environment, response);
    await writeOutdatedNode(environment);
    writeResult((value) => environment.stdout.write(value), response);
    return 0;
  } finally {
    await client.close();
  }
}

function writeDoctorFindings(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  writeDriverAdvisoryWarnings(environment, report);
  writeUnavailableDrivers(environment, report);
  writeMissingPrerequisites(environment, report);
  // why: before the broken service, whose remedy is refused at boot until these settings are true.
  writeBootServiceNeedsScreen(environment, report);
  writeBrokenService(environment, report);
  writeUnreachableWarmTargets(environment, report);
  writeAbsentBackendTags(environment, report);
  writeModuleUnavailable(environment, report);
  writeModuleAdvisories(environment, report);
  writeSecurityFindings(environment, report);
}

/** why: #2788: the CLI computes this itself, as the daemon cannot know which Node a command runs; a service it cannot read is no finding. With --url the report is another machine's, and this one's service is no part of it. */
async function writeOutdatedNode(environment: CommandContext["environment"]): Promise<void> {
  const { remote, service } = environment;
  if (remote !== undefined || service?.manager === undefined) return;
  try {
    const definition = await service.definition();
    const state = await service.manager.state(definition);
    if (state.state === "not-installed") return;
    const outdated = (await serviceNode(service, definition))?.outdated;
    if (outdated === undefined) return;
    const { daemonCommand } = await import("../../ports/service/index.js");
    const install = daemonCommand(environment.daemonHome.role, "install");
    environment.stderr.write(`${nodeWarningLine(nameOf(state, definition), outdated, install)}\n`);
  } catch {
    // why: a service lookup that fails must not fail a doctor run that has reported its findings.
  }
}

function writeDriverAdvisoryWarnings(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "driver-advisory") continue;
    environment.stderr.write(
      `Warning [${esc(finding.platform)}] ${esc(finding.code)}: ${esc(finding.message)}\n`,
    );
  }
}

function writeUnavailableDrivers(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "driver-unavailable") continue;
    environment.stderr.write(
      `Unavailable [${esc(finding.platform)}] ${esc(finding.reason)}: ${esc(finding.detail)}\n`,
    );
  }
}

function writeMissingPrerequisites(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "prerequisite-missing") continue;
    environment.stderr.write(
      `Missing [${esc(finding.platform)}] ${esc(finding.prerequisite)}: ${esc(withStop(finding.message))} ${esc(finding.remedy)}\n`,
    );
  }
}

function writeBrokenService(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "service-broken") continue;
    environment.stderr.write(
      `Service broken: ${esc(finding.name)} (${esc(finding.manager)}) names missing ${esc(finding.missing.join(", "))}. ${esc(finding.remedy)}\n`,
    );
  }
}

function writeBootServiceNeedsScreen(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "boot-service-needs-screen") continue;
    environment.stderr.write(
      `Warning [${finding.kind}] ${esc(finding.message)} ${esc(finding.remedy)}\n`,
    );
  }
}

function writeUnreachableWarmTargets(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "warm-pool-target-unreachable") continue;
    environment.stderr.write(
      `${finding.kind}  ${esc(finding.target)}: ${esc(withoutFinalStop(finding.message))}; ${esc(finding.remedy)}\n`,
    );
  }
}

function writeAbsentBackendTags(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "tag-names-absent-backend") continue;
    environment.stderr.write(
      `${finding.kind}  ${esc(finding.key)}: ${esc(withoutFinalStop(finding.message))}; ${esc(finding.remedy)}\n`,
    );
  }
}

function writeModuleUnavailable(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  const oneLine = (text: string): string => esc(text.replace(/\s+/g, " ").slice(0, 500));
  for (const finding of report.findings) {
    if (finding.kind !== "module-unavailable") continue;
    environment.stderr.write(
      `${esc(finding.module)}  fail  ${withoutFinalStop(oneLine(finding.message))}; ${oneLine(finding.remedy)}\n`,
    );
  }
}

function writeModuleAdvisories(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    if (finding.kind !== "module-advisory") continue;
    environment.stderr.write(
      `Warning [${esc(finding.module)}] ${esc(finding.message)} ${esc(finding.remedy)}\n`,
    );
  }
}

function writeSecurityFindings(
  environment: CommandContext["environment"],
  report: DoctorReport,
): void {
  for (const finding of report.findings) {
    switch (finding.kind) {
      case "uplink-unencrypted":
      case "http-exposed":
      case "operator-token-never-expires":
      case "proxy-signs-in-operators":
      case "alert-destination-private":
      case "node-lacks-security-fixes":
      case "update-unverified":
        environment.stderr.write(
          `Warning [${finding.kind}] ${esc(finding.message)} ${esc(finding.remedy)}\n`,
        );
    }
  }
}

export { run, writeDoctorFindings };
