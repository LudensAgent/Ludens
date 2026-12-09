import assert from "node:assert/strict";
import test from "node:test";

import {
  searchRank,
  type SearchableSkill,
} from "@ludensagent/capabilities/discovery/matching";

function skill(description: string, skillId = "actor.inspect"): SearchableSkill {
  return {
    ref: {
      namespace: "fixture.entities",
      skillId,
      version: "1.0.0",
      contentHash: "sha256:fixture",
    },
    description,
  };
}

test("discovery ranks literal matches ahead of inflection matches", () => {
  const cases = [
    {
      query: "entities",
      literal: skill("Inspect entities."),
      inflected: skill("Inspect an entity."),
      literalTier: 3,
      inflectedTier: 4,
    },
    {
      query: "entities",
      literal: skill("Inspect subentities."),
      inflected: skill("Inspect an entity."),
      literalTier: 4,
      inflectedTier: 4,
    },
    {
      query: "attacking moving unknown",
      literal: skill("Attacking the target."),
      inflected: skill("Approach a target.", "attack.move"),
      literalTier: 5,
      inflectedTier: 5,
    },
    {
      query: "move unknown",
      literal: skill("Move to a coordinate."),
      inflected: skill("Starts moving."),
      literalTier: 5,
      inflectedTier: 5,
    },
  ];
  for (const { query, literal, inflected, literalTier, inflectedTier } of cases) {
    const literalRank = searchRank(literal, query);
    const inflectedRank = searchRank(inflected, query);
    assert.ok(literalRank !== null && inflectedRank !== null, query);
    assert.equal(Math.floor(literalRank), literalTier, query);
    assert.equal(Math.floor(inflectedRank), inflectedTier, query);
    assert.ok(literalRank < inflectedRank, query);
  }
});

test("discovery matches inflections in descriptions and skill IDs", () => {
  const cases = [
    { query: "attacks", entry: skill("Attack a target."), tier: 4 },
    { query: "attacking", entry: skill("Attack a target."), tier: 4 },
    { query: "blocking", entry: skill("Blocked at the boundary."), tier: 4 },
    { query: "blocked", entry: skill("Block a route."), tier: 4 },
    { query: "move", entry: skill("Starts moving."), tier: 4 },
    { query: "moving", entry: skill("Moved to a coordinate."), tier: 4 },
    { query: "move", entry: skill("Trace a path.", "grid.moved"), tier: 4 },
    { query: "entity", entry: skill("Inspect nearby entities."), tier: 4 },
    { query: "dig", entry: skill("Digging a channel."), tier: 4 },
    { query: "stop", entry: skill("Stopped at the boundary."), tier: 4 },
    { query: "running", entry: skill("Run a diagnostic."), tier: 4 },
    { query: "watches", entry: skill("Watch a target."), tier: 4 },
    { query: "raises", entry: skill("Raise the floor."), tier: 4 },
    { query: "move entity", entry: skill("Moving among entities."), tier: 4 },
    {
      query: "combat attack flee defend",
      entry: skill("Approaches and attacks a target."),
      tier: 5,
    },
    {
      query: "combat block flee defend",
      entry: skill("Defends by blocking a route."),
      tier: 5,
    },
    { query: "dig unknown", entry: skill("Digging a channel."), tier: 5 },
    { query: "move/unknown", entry: skill("Trace a path.", "grid.moving"), tier: 5 },
    { query: "dig/unknown", entry: skill("Trace a path.", "grid.digging"), tier: 5 },
  ];
  for (const { query, entry, tier } of cases) {
    const rank = searchRank(entry, query);
    assert.ok(rank !== null && rank >= tier && rank <= tier + 0.5, query);
  }
});

test("discovery bounds inflection fallback and excludes namespace tokens", () => {
  const cases = [
    ["is unknown", "Inspects an item."],
    ["us unknown", "Use a tool."],
    ["his unknown", "This is available."],
    ["was unknown", "Wait at the boundary."],
    ["used unknown", "Use a tool."],
    ["use unknown", "Used at the boundary."],
    ["basis unknown", "Basi."],
    ["status unknown", "Statu."],
    ["class unknown", "Clas."],
    ["freed unknown", "Free a slot."],
    ["dig/unknown", "Digging a channel."],
    ["move/unknown", "Move to a coordinate."],
    ["move/unknown", "Starts moving."],
    ["entity", "Inspect a target."],
    ["entity unknown", "Inspect a target."],
    ["entit", "Inspect a target."],
  ] as const;

  for (const [query, description] of cases) {
    assert.equal(searchRank(skill(description), query), null, `${query} against ${description}`);
  }
  assert.equal(searchRank(skill("Inspect a target.", "actor.used"), "use unknown"), null);
  assert.equal(searchRank(skill("Inspect a target."), "fixture.entities"), 2);
});
