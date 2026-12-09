import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  skillIdentityKey,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";

import { expectInvalidInput, fixtureHash } from "./helpers.ts";

const validRef: SkillRef = {
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  contentHash: fixtureHash("a"),
};

test("validateSkillRef accepts an exact four-field reference", () => {
  const validated = validateSkillRef(validRef);
  assert.deepEqual(validated, validRef);
  assert.ok(Object.isFrozen(validated));
});

test("validateSkillRef rejects malformed references", () => {
  const cases: readonly { id: string; value: unknown }[] = [
    { id: "not an object", value: "fixture.game/move" },
    { id: "missing contentHash", value: { ...validRef, contentHash: undefined } },
    { id: "unknown extra field", value: { ...validRef, latest: true } },
    { id: "empty namespace", value: { ...validRef, namespace: "" } },
    { id: "empty skillId", value: { ...validRef, skillId: "" } },
    { id: "empty version", value: { ...validRef, version: "" } },
    { id: "latest version", value: { ...validRef, version: "latest" } },
    {
      id: "upper-case hash",
      value: { ...validRef, contentHash: fixtureHash("A") },
    },
    {
      id: "short hash",
      value: { ...validRef, contentHash: "sha256:abc" },
    },
    {
      id: "control character",
      value: { ...validRef, skillId: "move\u0000" },
    },
  ];

  for (const entry of cases) {
    expectInvalidInput(() => validateSkillRef(entry.value), entry.id);
  }
});

test("exact reference keys distinguish all four identity fields", () => {
  const base = skillRefKey(validateSkillRef(validRef));
  const variants: readonly SkillRef[] = [
    { ...validRef, namespace: "fixture.other" },
    { ...validRef, skillId: "scan" },
    { ...validRef, version: "1.0.1" },
    { ...validRef, contentHash: fixtureHash("b") },
  ];

  const keys = new Set([base, ...variants.map((ref) => skillRefKey(ref))]);
  assert.equal(keys.size, 5);
  assert.equal(
    skillIdentityKey("fixture.game", "move"),
    skillIdentityKey("fixture.game", "move"),
  );
  assert.notEqual(
    skillIdentityKey("fixture.game", "move"),
    skillIdentityKey("fixture.game", "scan"),
  );
});
