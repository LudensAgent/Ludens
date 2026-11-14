/** Reports whether a caller-supplied signal has already been aborted. */
export function isCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
