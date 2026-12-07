// why: the command to run on the daemon's machine; a value the shell would split or expand is quoted.
export function setCommand(key: string, value: string): string {
  const plain = /^[A-Za-z0-9_@%+=:,./-]+$/.test(value);
  return `simlock config set ${key} ${plain ? value : `'${value.replaceAll("'", "'\\''")}'`}`;
}
