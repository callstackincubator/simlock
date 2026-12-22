import type { CommandContext } from "./tree.js";

/**
 * why: a printed follow-up without the flag its command ran with reaches another daemon on a
 * machine that runs a worker and a gateway, or on the caller's machine after `--url`. A token is
 * never printed, and neither is a user name or password in the URL.
 */
export function followUp(
  context: Pick<CommandContext, "allowInsecureHttpFlag" | "daemonFlag" | "urlFlag">,
  command: string,
): string {
  const { allowInsecureHttpFlag, daemonFlag, urlFlag } = context;
  const flags = [
    ...(daemonFlag === undefined ? [] : [`--${daemonFlag}`]),
    ...(urlFlag === undefined ? [] : ["--url", shellWord(new URL(urlFlag).origin)]),
    ...(allowInsecureHttpFlag && daemonFlag === undefined ? ["--allow-insecure-http"] : []),
  ];
  return ["simlock", ...flags, command].join(" ");
}

// why: zsh reads the brackets of an IPv6 host as a file pattern and refuses the command; double quotes, because cmd.exe takes single ones as part of the URL.
function shellWord(text: string): string {
  return /^[\w.:/-]+$/.test(text) ? text : `"${text}"`;
}
