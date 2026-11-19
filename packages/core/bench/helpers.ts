/** Shared formatting and argument helpers for the cache bench scripts. */
export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function mean(values: number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((total, value) => total + value, 0) / values.length;
}

export function parseOutPath(argv: string[]): string | undefined {
  const index = argv.indexOf("--out");
  return index === -1 ? undefined : argv[index + 1];
}
