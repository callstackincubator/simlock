export interface ConsoleHttpConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
}

export const CONSOLE_URL_MAX_LENGTH = 512;

/** why: Hosts that mean "every interface": a browser cannot open them, so the address names this machine. */
const UNSPECIFIED_HOSTS = new Set(["0.0.0.0", "::"]);

export function consoleUrl(http: ConsoleHttpConfig): string | undefined {
  if (!http.enabled) return undefined;
  const host = UNSPECIFIED_HOSTS.has(http.host)
    ? "localhost"
    : http.host.includes(":") && !http.host.startsWith("[")
      ? `[${http.host}]`
      : http.host;
  return `http://${host}:${http.port}/`;
}

export function consoleUrlField(http: ConsoleHttpConfig): { readonly consoleUrl?: string } {
  const url = consoleUrl(http);
  return url === undefined || url.length > CONSOLE_URL_MAX_LENGTH ? {} : { consoleUrl: url };
}
