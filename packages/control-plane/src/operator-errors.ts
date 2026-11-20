/** Error text shown to the operator: reasons survive, filesystem paths do not. */

const PATH_PATTERN =
  /(?:[A-Za-z]:\\[^\s"'`]+|\/(?:[\w.-]+\/)+[\w.-]+)/g;

export function sanitizeOperatorError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  const sanitized = value
    .replace(PATH_PATTERN, "[path]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 300)
    .trim();
  return sanitized.length === 0 ? undefined : sanitized;
}
