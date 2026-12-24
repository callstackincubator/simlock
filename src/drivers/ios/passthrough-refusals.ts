import { type PassthroughContext, PassthroughRefusedError } from "../../driver-api/index.js";

/**
 * why: a driver that refused to start has no instance to ask, so the `simlock <tool>` names
 * it answers to are a constant, and `DriverRejection` carries them so `simlock simctl` can
 * say why it is unavailable rather than reading as a missing SDK.
 */
export const IOS_PASSTHROUGH_TOOLS: readonly string[] = ["simctl", "devicectl"];

/** why: what each iOS tool serves, in the words of every refusal that names it. */
const SERVES: Readonly<Record<string, string>> = {
  devicectl: "a physical iOS device",
  simctl: "an iOS simulator",
};

/** why: the two checks every iOS backend makes before its own rules: a tool the platform wraps, on a lease of the platform. */
export function assertIosTool(tool: string, context: PassthroughContext | undefined): void {
  const serves = SERVES[tool];
  if (serves === undefined) {
    throw new PassthroughRefusedError(
      tool,
      `Refusing \`${tool}\`: the iOS driver does not wrap it.`,
    );
  }
  if (context?.platform !== undefined && context.platform !== "ios") {
    throw new PassthroughRefusedError(
      tool,
      `Refusing \`${tool}\`: it only serves ${serves}, and this lease is on the ${context.platform} platform.`,
    );
  }
}
