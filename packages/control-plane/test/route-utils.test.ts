import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HttpError } from "@ludensagent/control-plane/http";
import {
  MAX_PAGE_LIMIT,
  paginate,
} from "@ludensagent/control-plane/pagination";
import {
  objectBody,
  optionalRevision,
  pageInput,
  requiredString,
} from "@ludensagent/control-plane/route-utils";

function expectHttp(
  run: () => unknown,
  code: string
): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof HttpError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

describe("route utilities", () => {
  it("validates request bodies and fields", () => {
    assert.deepEqual(objectBody({ a: 1 }), { a: 1 });
    expectHttp(() => objectBody(null), "invalid_body");
    expectHttp(() => objectBody([]), "invalid_body");
    expectHttp(() => objectBody("text"), "invalid_body");
    assert.equal(requiredString("x", "field"), "x");
    expectHttp(() => requiredString("  ", "field"), "invalid_input");
    expectHttp(() => requiredString(1, "field"), "invalid_input");
    assert.equal(optionalRevision(undefined), undefined);
    assert.equal(optionalRevision(3), 3);
    expectHttp(() => optionalRevision(0), "invalid_input");
    expectHttp(() => optionalRevision(1.5), "invalid_input");
    expectHttp(() => optionalRevision("1"), "invalid_input");
  });

  it("parses page inputs and rejects invalid cursors and limits", () => {
    assert.deepEqual(pageInput(new URL("http://x/?limit=2")), {
      cursor: undefined,
      limit: 2,
    });
    assert.deepEqual(
      pageInput(new URL("http://x/?cursor=offset:3")),
      { cursor: "offset:3", limit: 50 }
    );
    expectHttp(
      () => pageInput(new URL("http://x/?limit=0")),
      "invalid_limit"
    );
    expectHttp(
      () => pageInput(new URL("http://x/?limit=abc")),
      "invalid_limit"
    );
    expectHttp(
      () => pageInput(new URL(`http://x/?limit=${MAX_PAGE_LIMIT + 1}`)),
      "invalid_limit"
    );
    expectHttp(
      () => paginate([1], { cursor: "nope" }),
      "invalid_cursor"
    );
  });

  it("paginates with a cursor and clamps the page size", () => {
    const items = [1, 2, 3, 4, 5];
    const first = paginate(items, { limit: 2 });
    assert.deepEqual(first.items, [1, 2]);
    assert.equal(first.nextCursor, "offset:2");
    const second = paginate(items, { cursor: first.nextCursor, limit: 2 });
    assert.deepEqual(second.items, [3, 4]);
    const third = paginate(items, { cursor: second.nextCursor, limit: 2 });
    assert.deepEqual(third.items, [5]);
    assert.equal(third.nextCursor, undefined);
    assert.equal(paginate(items, { defaultLimit: 2 }).items.length, 2);
    assert.deepEqual(paginate(items, { cursor: "offset:99" }), { items: [] });
    assert.deepEqual(paginate([], {}), { items: [] });
    assert.equal(paginate(items, { limit: 0 }).items.length, 1);
    assert.equal(
      paginate(items, { limit: 10_000 }).items.length,
      items.length
    );
  });
});
