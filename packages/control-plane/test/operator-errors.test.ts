import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";

describe("operator error sanitization", () => {
  it("keeps reasons, removes paths and bounds the text", () => {
    assert.equal(sanitizeOperatorError(undefined), undefined);
    assert.equal(sanitizeOperatorError(""), undefined);
    assert.equal(sanitizeOperatorError("   \n "), undefined);
    assert.equal(
      sanitizeOperatorError("ENOENT C:\\secret\\file.txt"),
      "ENOENT [path]"
    );
    assert.equal(
      sanitizeOperatorError("/var/lib/ludens/session.json is corrupt"),
      "[path] is corrupt"
    );
    assert.equal(
      sanitizeOperatorError("line one\nline two"),
      "line one line two"
    );
    assert.equal(sanitizeOperatorError("x".repeat(400))?.length, 300);
    assert.equal(sanitizeOperatorError(42), undefined);
  });
});
