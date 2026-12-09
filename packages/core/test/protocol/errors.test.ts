import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError, isProviderError } from "@ludensagent/core/protocol/errors.ts";

test("ProviderError carries coded metadata and defaults", () => {
  const cause = new Error("cause");
  const error = new ProviderError({
    code: "rate_limited",
    message: "slow down",
    retryable: true,
    statusCode: 429,
    requestId: "req_1",
    providerId: "test",
    retryAfterMs: 2000,
    cause,
  });

  assert.equal(error.name, "ProviderError");
  assert.equal(error.code, "rate_limited");
  assert.equal(error.message, "slow down");
  assert.equal(error.retryable, true);
  assert.equal(error.statusCode, 429);
  assert.equal(error.requestId, "req_1");
  assert.equal(error.providerId, "test");
  assert.equal(error.retryAfterMs, 2000);
  assert.equal(error.cause, cause);

  const defaults = new ProviderError({
    code: "protocol",
    message: "bad response",
  });
  assert.equal(defaults.retryable, false);
  assert.equal(defaults.statusCode, undefined);
  assert.equal(defaults.requestId, undefined);
  assert.equal(defaults.providerId, undefined);
  assert.equal(defaults.retryAfterMs, undefined);

  assert.equal(isProviderError(error), true);
  assert.equal(isProviderError(new Error("other")), false);
  assert.equal(isProviderError(undefined), false);
});
