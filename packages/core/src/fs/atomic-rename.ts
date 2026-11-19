/**
 * Windows can reject a rename while another handle is closing it (EPERM,
 * EBUSY) or while a scanner briefly denies access (EACCES). Retry only these
 * codes a bounded number of times; every other failure, and a retry budget
 * that is exhausted, rethrows the original error unchanged.
 */

export interface RenameOps {
  rename(from: string, to: string): Promise<void>;
}

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export async function renameWithRetry(
  ops: RenameOps,
  from: string,
  to: string,
  options: { readonly maxAttempts?: number; readonly baseDelayMs?: number } = {}
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? 9;
  let delayMs = options.baseDelayMs ?? 2;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ops.rename(from, to);
      return;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (
        attempt >= maxAttempts ||
        typeof code !== "string" ||
        !RENAME_RETRY_CODES.has(code)
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 50);
    }
  }
}
