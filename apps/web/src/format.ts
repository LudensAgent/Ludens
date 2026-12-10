/**
 * Shared pure formatting helpers used across UI primitives and pages.
 *
 * Lives below `ui.tsx` and `pages/*` so shared components never depend upward
 * on page-specific modules.
 */

export interface FormattedJson {
  readonly text: string;
  readonly isJson: boolean;
}

/**
 * Pretty-prints an object or JSON string without throwing on malformed input.
 * Plain strings that are not JSON objects or arrays stay verbatim.
 */
export function formatJsonSafe(value: unknown): FormattedJson {
  if (value === undefined) {
    return { text: "", isJson: false };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return {
          text: JSON.stringify(JSON.parse(trimmed), null, 2),
          isJson: true,
        };
      } catch {
        return { text: value, isJson: false };
      }
    }
    return { text: value, isJson: false };
  }
  try {
    return { text: JSON.stringify(value, null, 2), isJson: true };
  } catch {
    return { text: String(value), isJson: false };
  }
}

export function formatTime(value: number | undefined): string {
  return value === undefined ? "—" : new Date(value).toLocaleString("zh-CN");
}

export function shortTime(value: number | undefined): string {
  return value === undefined
    ? "—"
    : new Date(value).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
}

export function formatIsoTime(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString("zh-CN") : value;
}
