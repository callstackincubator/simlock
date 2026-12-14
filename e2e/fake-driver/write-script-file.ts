import { rename, writeFile } from "node:fs/promises";

// why: the daemon reads the script on every fake driver call, and `writeFile` truncates before it
// writes, so a read in between sees an empty file and answers with the defaults (#2366). A rename
// replaces the file in one step.
export async function writeScriptFile(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, contents, "utf8");
  await rename(temporary, path);
}
