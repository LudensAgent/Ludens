/**
 * Theme detection and live subscription aligned with Ludens Console's
 * `data-theme="light" | "dark"` attribute and system preference fallback.
 */

export function isDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark") return true;
  if (attr === "light") return false;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

/**
 * Observes Ludens theme changes (`data-theme` attribute and system media query)
 * and returns a cleanup callback.
 */
export function observeTheme(onChange: (dark: boolean) => void): () => void {
  if (typeof document === "undefined") {
    return () => undefined;
  }
  let current = isDarkTheme();
  const notify = () => {
    const next = isDarkTheme();
    if (next !== current) {
      current = next;
      onChange(next);
    }
  };
  const observer =
    typeof MutationObserver === "function"
      ? new MutationObserver(notify)
      : null;
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  const media =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
  media?.addEventListener?.("change", notify);
  return () => {
    observer?.disconnect();
    media?.removeEventListener?.("change", notify);
  };
}
