import type { SimlockAdminClient } from "../admin/index.js";
import { UsageError } from "./errors.js";
import type { CliEnvironment, RemoteFarm } from "./types.js";

export const NO_TOKEN = "No token: pass --token-file or --token, or set SIMLOCK_TOKEN";

const ADMIN_TOKEN_FILE_READ_ATTEMPTS = 3;
const ADMIN_TOKEN_FILE_RETRY_DELAY_MS = 50;

async function readAdminTokenFileWithRetry(
  environment: CliEnvironment,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < ADMIN_TOKEN_FILE_READ_ATTEMPTS; attempt++) {
    const token = await environment.readAdminTokenFile();
    if (token !== undefined) return token;
    if (attempt < ADMIN_TOKEN_FILE_READ_ATTEMPTS - 1) {
      await environment.sleep(ADMIN_TOKEN_FILE_RETRY_DELAY_MS);
    }
  }
  return undefined;
}

type CredentialSource = "flag" | "env" | "file" | "none";

async function isAdminAuthFailure(error: unknown): Promise<boolean> {
  const { isSimlockError } = await import("../contract/errors/index.js");
  return isSimlockError(error) && error.code === "ADMIN_AUTHENTICATION_FAILED";
}

function writeAgentFallbackNotice(environment: CliEnvironment, source: CredentialSource): void {
  const notice =
    source === "file"
      ? "local admin.token credential was rejected by the daemon (stale after an unclean " +
        "shutdown or restart?); connecting as agent (admin-only commands will fail with FORBIDDEN)"
      : source === "none"
        ? "admin credential unavailable; connecting as agent (admin-only commands will fail with FORBIDDEN)"
        : "admin credential was rejected by the daemon; connecting as agent (admin-only " +
          "commands will fail with FORBIDDEN)";
  environment.stderr.write(`${JSON.stringify({ notice })}\n`);
}

// why: the one CLI check of a farm URL with the caller's opt-in, shared by every command that names a farm, so each refuses the same input with the same words and none checks it a second time without the opt-in.
export async function checkedFarmOrigin(
  text: string,
  opt: Pick<RemoteFarm, "allowInsecureHttpFlag" | "allowInsecureHttpVariable">,
): Promise<{ url: string; allowInsecureHttp: boolean }> {
  const { checkedFarmUrl, FarmUrlError } = await import("../simlock-client/farm-url.js");
  const variable = opt.allowInsecureHttpVariable;
  if (variable !== undefined && variable !== "" && variable !== "1") {
    throw new UsageError("SIMLOCK_ALLOW_INSECURE_HTTP must be 1, or unset");
  }
  const allowInsecureHttp = opt.allowInsecureHttpFlag || variable === "1";
  try {
    const url = checkedFarmUrl(text, "--url", {
      allowed: allowInsecureHttp,
      hint: "pass --allow-insecure-http or set SIMLOCK_ALLOW_INSECURE_HTTP=1",
    });
    return { allowInsecureHttp, url };
  } catch (error: unknown) {
    if (error instanceof FarmUrlError) throw new UsageError(error.message);
    throw error;
  }
}

// why: remote mode needs a valid URL and a token before anything connects, for a command that connects (`connectFarm`), for `simlock mcp`, which connects only on a tool call, and for the HTTP commands (`simlock files`), so all refuse the same input with the same words.
export async function checkedFarm(
  farm: RemoteFarm,
): Promise<{ url: string; token: string; allowInsecureHttp: boolean }> {
  const { farmTokenFits } = await import("../simlock-client/farm-url.js");
  const { allowInsecureHttp, url } = await checkedFarmOrigin(farm.url, farm);
  if (farm.token === undefined || !farmTokenFits(farm.token)) {
    throw new UsageError(NO_TOKEN);
  }
  return { allowInsecureHttp, token: farm.token, url };
}

// why: remote mode never falls back to an agent session or launches a daemon (ADR 0081 §3): the token decides the role, and there is no local daemon to fall back to.
async function connectFarm(
  environment: CliEnvironment,
  farm: RemoteFarm,
): Promise<SimlockAdminClient> {
  const [{ connectSimlockAdmin }, { allowInsecureHttp, token, url }] = await Promise.all([
    import("../admin/index.js"),
    checkedFarm(farm),
  ]);
  return connectSimlockAdmin({
    allowInsecureHttp,
    clock: environment.clock,
    token,
    url,
    webSocket: environment.webSocket,
  });
}

export async function connectDaemonClient(
  environment: CliEnvironment,
  tokenFlag: string | undefined,
  options: {
    readonly launch?: boolean;
    readonly untilStarted?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<SimlockAdminClient> {
  if (environment.remote !== undefined) return connectFarm(environment, environment.remote);
  const signals = [options.signal, environment.waitsEnd].filter((signal) => signal !== undefined);
  const ended = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const signal = ended === undefined ? undefined : { signal: ended };
  const connect: (
    resolveCredential: () => Promise<string | undefined>,
  ) => Promise<SimlockAdminClient> =
    options.launch === false
      ? (resolveCredential) => environment.connectExistingAdmin(resolveCredential, signal)
      : (resolveCredential) =>
          environment.connectAdmin(
            resolveCredential,
            options.untilStarted === true ? { untilStarted: true, ...signal } : signal,
          );

  let source: CredentialSource = "none";
  const resolveCredential = async (): Promise<string | undefined> => {
    if (tokenFlag !== undefined && tokenFlag !== "") {
      source = "flag";
      return tokenFlag;
    }
    if (environment.adminTokenFromEnv !== undefined && environment.adminTokenFromEnv !== "") {
      source = "env";
      return environment.adminTokenFromEnv;
    }
    const fileToken = await readAdminTokenFileWithRetry(environment);
    source = fileToken === undefined ? "none" : "file";
    return fileToken;
  };

  try {
    const client = await connect(resolveCredential);
    if (source === "none") writeAgentFallbackNotice(environment, "none");
    return client;
  } catch (error: unknown) {
    if (ended?.aborted === true) throw error;
    if (!(await isAdminAuthFailure(error)) || source === "none") throw error;
    writeAgentFallbackNotice(environment, source);
    return connect(async () => undefined);
  }
}
