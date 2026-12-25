import type { z } from "zod";

import type { TokenOperations } from "../auth/index.js";
import type { doctorReportSchema, SecurityFindingKind } from "../contract/index.js";
import type { DispatchSession } from "./dispatch.js";
import { hostReach } from "./host-reach.js";
import { nodeWithoutFixes } from "./node-releases.js";

type DoctorFinding = z.infer<typeof doctorReportSchema>["findings"][number];
type SecurityFinding = Extract<DoctorFinding, { readonly kind: SecurityFindingKind }>;

/** why: the running config's sections these findings read, so a worker's and a gateway's own config types both fit. */
interface SecurityConfig {
  readonly update: { readonly verify?: boolean | undefined };
  readonly http: {
    readonly enabled: boolean;
    readonly host: string;
    readonly proxyAuth?: object | undefined;
  };
  readonly gateway: {
    readonly url?: string | undefined;
    readonly alerts: {
      readonly destinations: readonly { readonly name: string; readonly url: string }[];
    };
  };
}

export interface SecurityFindingsInput {
  readonly role: "worker" | "gateway";
  readonly config: SecurityConfig;
  readonly tokens: Pick<TokenOperations, "list"> | undefined;
  /** why: the Node the daemon runs; absent, `process.versions.node`. A test names one, so its result does not depend on the machine's. */
  readonly nodeVersion?: string | undefined;
}

const DOCS = "https://incubator.callstack.com/simlock/docs";
const NAMED_TOKENS_MAX = 10;
const LABEL_SHOWN_MAX = 64;
const HOST_SHOWN_MAX = 255;

/**
 * why: the one place a daemon of either role checks its own setup for `doctor` (ADR 0140). An
 * operator's session alone learns it: any agent may run `doctor`, and how the daemon is set up is
 * not an agent's to know.
 */
export async function securityFindings(
  { config, nodeVersion = process.versions.node, role, tokens }: SecurityFindingsInput,
  session: Pick<DispatchSession, "role">,
): Promise<readonly SecurityFinding[]> {
  if (session.role !== "admin") return [];
  const listed = (await tokens?.list()) ?? [];
  const endless = listed.filter(
    (token) => token.role === "operator" && token.expiresAt === undefined,
  );
  const run = commandsOf(role);
  return [
    ...nodeFindings(nodeVersion, role, run),
    ...updateFindings(config.update.verify, role, run),
    ...(role === "worker" ? uplinkFindings(config.gateway.url, run) : []),
    ...httpFindings(config.http, role, run),
    ...tokenFindings(endless, role, run),
    ...(role === "gateway" ? alertFindings(config.gateway.alerts.destinations, run) : []),
  ];
}

type Commands = (command: string) => string;

// why: a machine may run both roles, so each command names its daemon the way the CLI picks one.
function commandsOf(role: SecurityFindingsInput["role"]): Commands {
  const program = role === "gateway" ? "simlock --gateway" : "simlock";
  return (command) => `\`${program} ${command}\``;
}

// why: the daemon does not know whether a service starts it, so the remedy names both ways. A restart keeps the daemon's Node, so it is neither.
function nodeFindings(
  node: string,
  role: SecurityFindingsInput["role"],
  run: Commands,
): SecurityFinding[] {
  const found = nodeWithoutFixes(node);
  if (found === undefined) return [];
  return [
    {
      kind: "node-lacks-security-fixes",
      message: `The daemon runs Node ${node}, ${found.reason}.`,
      remedy: `On the ${role}'s machine install Node ${found.version} or a later release of that line. Then, with that Node, run ${run("daemon install")} if the daemon runs as a service, or else ${run("daemon stop")} and ${run("daemon start")}. See ${DOCS}/worker/daemon#move-the-daemon-to-a-newer-node`,
    },
  ];
}

function updateFindings(
  verify: boolean | undefined,
  role: SecurityFindingsInput["role"],
  run: Commands,
): SecurityFinding[] {
  if (verify !== false) return [];
  return [
    {
      kind: "update-unverified",
      message:
        "update.verify is false, so an update installs a release without checking who built it.",
      remedy: `Keep it if this machine cannot reach registry.npmjs.org and tuf-repo-cdn.sigstore.dev. If it can, on the ${role}'s machine run ${run("config set update.verify true")} and ${run("daemon restart")}. See ${DOCS}/concepts/security-model#updates`,
    },
  ];
}

function uplinkFindings(url: string | undefined, run: Commands): SecurityFinding[] {
  if (url === undefined) return [];
  const { hostname, protocol } = new URL(url);
  const reach = hostReach(hostname);
  if (protocol !== "ws:" || reach === "loopback" || reach === "unspecified") return [];
  return [
    {
      kind: "uplink-unencrypted",
      message: `gateway.url reaches ${hostname.slice(0, HOST_SHOWN_MAX)} over ws://, so this worker's join token and its traffic with the gateway are not encrypted.`,
      remedy: `Put HTTPS in front of the gateway, then on the worker's machine run ${run("config set gateway.url wss://<gateway-host>")} and ${run("daemon restart")}. See ${DOCS}/gateway/setup#2-put-https-in-front`,
    },
  ];
}

function httpFindings(
  http: SecurityConfig["http"],
  role: SecurityFindingsInput["role"],
  run: Commands,
): SecurityFinding[] {
  if (!http.enabled) return [];
  const findings: SecurityFinding[] = [];
  if (hostReach(http.host) !== "loopback") {
    findings.push({
      kind: "http-exposed",
      message: `The HTTP API and console listen on ${http.host.slice(0, HOST_SHOWN_MAX) || "every address"}, not only on this machine, and Simlock does no TLS.`,
      remedy: `On the ${role}'s machine run ${run("config set http.host 127.0.0.1")} and ${run("daemon restart")}, and let other machines in through an HTTPS proxy. See ${DOCS}/gateway/setup#2-put-https-in-front`,
    });
  }
  if (http.proxyAuth !== undefined) {
    findings.push({
      kind: "proxy-signs-in-operators",
      message: "http.proxyAuth is set, so every person the sign-in proxy lets in is an operator.",
      remedy: `Let only operators past the proxy, in its own access policy. To turn proxy sign-in off, remove http.proxyAuth from the ${role}'s config.json and run ${run("daemon restart")}. See ${DOCS}/concepts/security-model#deployment-checklist`,
    });
  }
  return findings;
}

function tokenFindings(
  tokens: readonly { readonly id: string; readonly label?: string }[],
  role: SecurityFindingsInput["role"],
  run: Commands,
): SecurityFinding[] {
  const [first] = tokens;
  if (first === undefined) return [];
  const named = tokens
    .slice(0, NAMED_TOKENS_MAX)
    .map(({ id, label }) =>
      label === undefined ? id : `${id} (${label.slice(0, LABEL_SHOWN_MAX)})`,
    );
  const more = tokens.length - named.length;
  const list = [...named, ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
  const [subject, revoke] =
    tokens.length === 1
      ? [`Operator token ${list} never expires`, run(`token revoke ${first.id}`)]
      : [`Operator tokens never expire: ${list}`, `${run("token revoke <token-id>")} for each`];
  return [
    {
      kind: "operator-token-never-expires",
      message: `${subject}.`,
      remedy: `On the ${role}'s machine run ${run("token create --role operator --label <name> --expires-in 90d")}, move its holder to the new token, then run ${revoke}. See ${DOCS}/concepts/security-model#deployment-checklist`,
    },
  ];
}

function alertFindings(
  destinations: SecurityConfig["gateway"]["alerts"]["destinations"],
  run: Commands,
): SecurityFinding[] {
  return destinations.flatMap(({ name, url }) => {
    const reach = hostReach(new URL(url).hostname);
    if (reach === "other") return [];
    const where = reach === "private" ? "a private network address" : "the gateway's own machine";
    return [
      {
        kind: "alert-destination-private" as const,
        // why: a webhook's URL can hold its credential, so the destination is named and its URL never is.
        message: `Alert destination ${name} sends to ${where}.`,
        remedy: `Keep it if you run the receiver there. If not, on the gateway's machine set the whole list with the right address with ${run("config set gateway.alerts.destinations '<list>'")} and run ${run("daemon restart")}. See ${DOCS}/gateway/alerts#add-a-destination`,
      },
    ];
  });
}
