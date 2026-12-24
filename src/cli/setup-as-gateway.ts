// why: what `simlock setup --as gateway` reads from its flags and prints of its own. What it does is in
// `setup-gateway.ts`, which the wizard uses too.
import { UsageError } from "./args.js";
import { escapeControl as esc } from "./escape.js";
import {
  changeGatewayStart,
  plainPublicUrl,
  publicUrlProblem,
  readGatewayPlan,
  uplinkOf,
  type AskedToken,
  type NewToken,
} from "./setup-gateway.js";
import type { StepResult } from "./setup-worker.js";
import { joinFlags, TOKEN_FILE } from "./setup-wizard-join.js";
import type { CommandContext } from "./tree.js";

export interface GatewayFlags {
  readonly publicUrl: string | undefined;
  readonly operatorToken: string | undefined;
  readonly joinToken: string | undefined;
}

const FLAGS = ["public-url", "new-operator-token", "new-join-token"] as const;

export const GATEWAY_DOWN: StepResult = {
  outcome: "skipped",
  reason: "The gateway is not ready",
};

export function parseGateway(
  once: (name: string) => string | undefined,
  as: string | undefined,
): GatewayFlags {
  const [publicUrl, operatorToken, joinToken] = FLAGS.map((name) => {
    const value = once(name);
    if (value !== undefined && (as === undefined || as === "worker")) {
      throw new UsageError(`--${name} needs --as gateway or --as gateway+worker`);
    }
    return value;
  });
  const problem = publicUrl === undefined ? undefined : publicUrlProblem(publicUrl);
  if (problem !== undefined) throw new UsageError(`--public-url ${problem}`);
  return {
    publicUrl: publicUrl === undefined ? undefined : plainPublicUrl(publicUrl),
    operatorToken,
    joinToken,
  };
}

export function askedTokens({ joinToken, operatorToken }: GatewayFlags): readonly AskedToken[] {
  return [
    ...(operatorToken === undefined ? [] : [{ role: "operator" as const, label: operatorToken }]),
    ...(joinToken === undefined ? [] : [{ role: "worker" as const, label: joinToken }]),
  ];
}

/** why: `--start-at-boot` is refused before this, since a gateway has no such service. */
export async function gatewayServiceStep(
  gateway: CommandContext,
  start: "login" | "boot" | undefined,
  onStopped: () => void,
): Promise<StepResult> {
  if (start === undefined) return { outcome: "skipped" };
  const plan = await readGatewayPlan(gateway);
  if (plan.start === "login" && plan.sound) return { outcome: "unchanged" };
  let stopped = false;
  await changeGatewayStart(gateway, plan, "login", () => {
    stopped = true;
    onStopped();
  });
  return stopped ? { outcome: "done", reason: "The gateway was restarted" } : { outcome: "done" };
}

export interface GatewayAddresses {
  readonly publicUrl: string | undefined;
  /** why: where it answers on this machine. */
  readonly url: string | undefined;
}

/** why: the address a worker on another machine can use, `undefined` when none is known. */
function reachable({ publicUrl, url }: GatewayAddresses): string | undefined {
  if (publicUrl !== undefined) return uplinkOf(publicUrl);
  if (url === undefined) return undefined;
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.")
    ? undefined
    : uplinkOf(url);
}

/** why: the command for the other machine names a file, since a token in it would be in that shell's history. */
export function workerCommand(
  context: CommandContext,
  addresses: GatewayAddresses,
  label: string | undefined,
): readonly string[] {
  const known = reachable(addresses);
  const url = known ?? "wss://gateway.example.com";
  const command = ["simlock setup --as worker", ...joinFlags(context, { url, label })];
  return [
    `On the worker, put the join token in ${TOKEN_FILE}, then run:`,
    `  ${command.join(" ")}`,
    ...(known === undefined ? ["Put your gateway's own address in place of that one."] : []),
  ];
}

/** why: the one place that prints the secrets the person asked for. */
export function renderNewTokens(
  context: CommandContext,
  {
    joinToken,
    operatorToken,
  }: { readonly joinToken?: NewToken; readonly operatorToken?: NewToken },
  addresses: GatewayAddresses,
): string {
  const lines = [
    ...(operatorToken === undefined ? [] : ["", ...shownOnce("Operator", operatorToken)]),
    ...(joinToken === undefined
      ? []
      : [
          "",
          ...shownOnce("Join", joinToken),
          ...workerCommand(context, addresses, joinToken.token.label),
        ]),
  ];
  return lines.map((line) => `${line}\n`).join("");
}

export function shownOnce(
  name: "Operator" | "Join",
  { secret, token: { label = "" } }: NewToken,
): readonly string[] {
  return [`${name} token for ${esc(label)}, shown only this once:`, `  ${secret}`];
}
