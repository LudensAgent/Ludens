/** Filesystem error classification shared by config, auth and audit helpers. */

export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

export function isMissingFileError(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT");
}

export function isFileExistsError(error: unknown): boolean {
  return hasErrorCode(error, "EEXIST");
}
