/**
 * Minimal local authentication.
 *
 * The control plane runs on a single operator's machine. The console token is
 * the only credential; a config file existing is never treated as identity.
 * Remote bindings are refused unless explicitly allowed.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  isFileExistsError,
  isMissingFileError,
} from "@ludensagent/control-plane/fs-errors";

export const MIN_CONSOLE_TOKEN_LENGTH = 32;

export class ConsoleAuthError extends Error {
  readonly code: "token_invalid" | "token_file_unreadable";

  constructor(code: ConsoleAuthError["code"], message: string) {
    super(message);
    this.name = "ConsoleAuthError";
    this.code = code;
  }
}

function validateToken(value: string, source: string): string {
  const token = value.trim();
  if (token.length < MIN_CONSOLE_TOKEN_LENGTH) {
    throw new ConsoleAuthError(
      "token_invalid",
      `${source} must contain at least ${MIN_CONSOLE_TOKEN_LENGTH} characters`
    );
  }
  if (/\s/.test(token)) {
    throw new ConsoleAuthError(
      "token_invalid",
      `${source} must not contain whitespace`
    );
  }
  return token;
}

export interface LoadOrCreateTokenInput {
  readonly tokenFile: string;
  /** Test seam; defaults to 32 random bytes rendered as hex. */
  readonly generate?: () => string | Promise<string>;
}

/**
 * Reads the console token, creating it on first start. The file is written
 * with owner-only permissions (where the platform honors them) and is never
 * included in logs or API responses.
 */
export async function loadOrCreateConsoleToken(
  input: LoadOrCreateTokenInput
): Promise<string> {
  const generate = input.generate ?? (() => randomBytes(32).toString("hex"));
  try {
    return validateToken(await readFile(input.tokenFile, "utf8"), input.tokenFile);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  await mkdir(dirname(input.tokenFile), { recursive: true, mode: 0o700 });
  const generated = validateToken(await generate(), "generated token");
  try {
    await writeFile(input.tokenFile, `${generated}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return generated;
  } catch (error) {
    // Another process won the first-start race; use its token.
    if (isFileExistsError(error)) {
      return validateToken(
        await readFile(input.tokenFile, "utf8"),
        input.tokenFile
      );
    }
    throw error;
  }
}

/**
 * Constant-time comparison over fixed-size digests. Scheme names are
 * case-insensitive per RFC 6750.
 */
export function verifyBearerToken(
  authorization: string | undefined,
  expectedToken: string
): boolean {
  if (authorization === undefined) {
    return false;
  }
  const match = /^Bearer[ \t]+(.+)$/i.exec(authorization.trim());
  if (match === null) {
    return false;
  }
  const presented = createHash("sha256").update(match[1]!.trim()).digest();
  const expected = createHash("sha256").update(expectedToken).digest();
  return timingSafeEqual(presented, expected);
}
