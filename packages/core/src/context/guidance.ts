/**
 * Combines bounded runtime guidance with the base runtime instructions.
 *
 * P3 and disclosure admission must use this same rule so their fixed-token
 * estimates describe the exact same message.
 */
export function mergeRuntimeGuidance(
  baseInstructions: string,
  guidance: string
): string {
  if (guidance.length === 0) {
    return baseInstructions;
  }
  return baseInstructions.length === 0
    ? guidance
    : `${baseInstructions}\n\n${guidance}`;
}
