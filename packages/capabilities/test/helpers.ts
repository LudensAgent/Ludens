import assert from "node:assert/strict";

import { RegistryError } from "@ludensagent/capabilities/registry";

export const fixtureHash = (character: string): string =>
  `sha256:${character.repeat(64)}`;

export function expectInvalidInput(
  action: () => unknown,
  caseId: string,
): RegistryError {
  try {
    action();
  } catch (error) {
    assert.ok(
      error instanceof RegistryError,
      `${caseId}: expected RegistryError, received ${String(error)}`,
    );
    assert.equal(error.code, "invalid_input", `${caseId}: error code`);
    return error;
  }
  throw new Error(`${caseId}: expected invalid_input, but call succeeded`);
}
