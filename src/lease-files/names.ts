import { LEASE_FILE_NAME_PATTERN } from "../contract/operations/index.js";
import { LeaseFilesError } from "./errors.js";

export function isFileName(name: string): boolean {
  return LEASE_FILE_NAME_PATTERN.test(name);
}

// why: a name that passed `requireFileName` holds nothing a quoted string would escape.
export function attachmentOf(name: string): string {
  return `attachment; filename="${name}"`;
}

export function requireFileName(name: string): void {
  if (!isFileName(name)) {
    throw new LeaseFilesError(
      "BAD_REQUEST",
      `File ${name} must be 1 to 128 letters, digits, '.', '_' or '-', starting with a letter or digit`,
      {},
    );
  }
}
