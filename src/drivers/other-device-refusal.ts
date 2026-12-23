import { PassthroughRefusedError } from "../driver-api/index.js";

/**
 * why: One message for every driver and tool that refuses a command naming another device
 * (ADR 0047 §2); `named` is what the caller wrote, `own` the lease's UDID or serial, and `remedy` the closing advice, which differs where nothing fills the device in.
 */
export function otherDeviceRefusal(
  tool: string,
  args: readonly string[],
  named: string,
  own: string,
  remedy = "Leave the device out; Simlock fills it in.",
): PassthroughRefusedError {
  return new PassthroughRefusedError(
    tool,
    `Refusing \`${[tool, ...args].join(" ")}\`: it names device ${named}, and this lease holds ${own}. ${remedy}`,
  );
}
