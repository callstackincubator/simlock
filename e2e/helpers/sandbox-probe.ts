import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// why: what an app in a sandboxed simulator can try, as one program per question: it runs inside the simulator through `simctl spawn`, prints one word, and the slow test reads it. It is built for the iOS simulator and signed ad hoc, which the profile lets run from the simulator's own folder.
const PROBE_SOURCE = `
import Darwin
import UIKit
@_silgen_name("sandbox_extension_issue_generic") func issueGeneric(_ c: UnsafePointer<CChar>, _ f: UInt32) -> UnsafeMutablePointer<CChar>?
@_silgen_name("sandbox_extension_issue_file") func issueFile(_ c: UnsafePointer<CChar>, _ p: UnsafePointer<CChar>, _ f: UInt32) -> UnsafeMutablePointer<CChar>?
@_silgen_name("sandbox_extension_consume") func consume(_ t: UnsafePointer<CChar>) -> Int64
@_silgen_name("bootstrap_look_up") func bootstrapLookUp(_ bp: mach_port_t, _ name: UnsafePointer<CChar>, _ sp: UnsafeMutablePointer<mach_port_t>) -> Int32

func hostLookup(_ name: String) -> String {
  var bootstrap = mach_port_t()
  task_get_special_port(mach_task_self_, TASK_BOOTSTRAP_PORT, &bootstrap)
  var service = mach_port_t()
  return bootstrapLookUp(bootstrap, name, &service) == 0 ? "reached" : "refused"
}

func reach(_ port: UInt16) -> String {
  let fd = socket(AF_INET, SOCK_STREAM, 0)
  var address = sockaddr_in()
  address.sin_family = sa_family_t(AF_INET)
  address.sin_port = port.bigEndian
  address.sin_addr.s_addr = inet_addr("127.0.0.1")
  let result = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
  }
  close(fd)
  return result == 0 ? "open" : "refused"
}

let a = CommandLine.arguments
switch a[1] {
case "connect": print(reach(UInt16(a[2])!))
case "issue-generic": print(issueGeneric(a[2], 0) == nil ? "refused" : "issued")
case "issue-file": print(issueFile(a[2], a[3], 0) == nil ? "refused" : "issued")
case "consume": _ = consume(a[2]); print(reach(UInt16(a[3])!))
case "kill": print(kill(pid_t(a[2])!, Int32(a[3])!) == 0 ? "sent" : "refused")
case "killall": print(kill(-1, SIGKILL) == 0 ? "sent" : "refused")
case "exec": var argv: [UnsafeMutablePointer<CChar>?] = [strdup(a[2]), nil]; execv(a[2], &argv); print("refused")
case "read": let fd = open(a[2], O_RDONLY); print(fd < 0 ? "refused" : "reached"); if fd >= 0 { close(fd) }
case "list": let dir = opendir(a[2]); print(dir == nil ? "refused" : "reached"); if let dir = dir { closedir(dir) }
case "lookup": print(hostLookup(a[2]))
case "pb-write": UIPasteboard.general.string = a[2]; print("written")
case "pb-read": print(UIPasteboard.general.string ?? "")
case "wait": sleep(300); print("survived")
default: print("usage")
}
`;

/** why: builds the probe into the simulator's own data folder, the one place its profile lets a program run from, and signs it. */
export async function installProbe(scratch: string, deviceData: string): Promise<string> {
  await mkdir(scratch, { recursive: true });
  const source = join(scratch, "probe.swift");
  const built = join(scratch, "probe");
  await writeFile(source, PROBE_SOURCE);
  await execFileAsync("xcrun", [
    "--sdk",
    "iphonesimulator",
    "swiftc",
    "-target",
    "arm64-apple-ios16.0-simulator",
    source,
    "-o",
    built,
  ]);
  const installed = join(deviceData, "tmp", "simlock-probe");
  await mkdir(join(deviceData, "tmp"), { recursive: true });
  await copyFile(built, installed);
  await chmod(installed, 0o755);
  await execFileAsync("codesign", ["-s", "-", "-f", installed]);
  return installed;
}

/** why: a copy of the probe signed ad hoc with the identifier launchd carries, so the profile's refusal to signal "launchd" is shown to depend on Apple's signature too, not on the name alone. */
export async function installLaunchdLookalike(probe: string): Promise<string> {
  const lookalike = `${probe}-launchd`;
  await copyFile(probe, lookalike);
  await chmod(lookalike, 0o755);
  await execFileAsync("codesign", ["-s", "-", "-f", "-i", "com.apple.xpc.launchd", lookalike]);
  return lookalike;
}

const HOST_LOOKUP_SOURCE = `
import Darwin
@_silgen_name("bootstrap_look_up") func bootstrapLookUp(_ bp: mach_port_t, _ name: UnsafePointer<CChar>, _ sp: UnsafeMutablePointer<mach_port_t>) -> Int32
var bootstrap = mach_port_t()
task_get_special_port(mach_task_self_, TASK_BOOTSTRAP_PORT, &bootstrap)
var service = mach_port_t()
print(bootstrapLookUp(bootstrap, CommandLine.arguments[1], &service) == 0 ? "reached" : "refused")
`;

/** why: the control for the probe's `lookup`: the same bootstrap lookup made from the host, outside any sandbox, so a name the probe is refused is shown to exist and to be refused by the sandbox alone. */
export async function installHostLookup(
  scratch: string,
): Promise<(name: string) => Promise<string>> {
  await mkdir(scratch, { recursive: true });
  const source = join(scratch, "host-lookup.swift");
  const built = join(scratch, "host-lookup");
  await writeFile(source, HOST_LOOKUP_SOURCE);
  await execFileAsync("xcrun", ["--sdk", "macosx", "swiftc", source, "-o", built]);
  return async (name) => (await execFileAsync(built, [name])).stdout.trim();
}
