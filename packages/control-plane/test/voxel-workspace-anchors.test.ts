import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  WorkingContext,
  WorkingContextAnchor,
} from "@ludensagent/core/context-state";
import { workspaceAnchorMarkers } from "@ludensagent/control-plane/voxel-workspace-anchors";

const anchor = (
  id: string,
  overrides: Partial<WorkingContextAnchor> = {}
): WorkingContextAnchor => ({
  id,
  label: `anchor ${id}`,
  location: "1, 64, 2",
  createdAt: 1_700_000_000_000,
  ...overrides,
});

const workspace = (input: {
  readonly workspaceId: string;
  readonly horizon?: WorkingContext["horizon"];
  readonly anchors?: WorkingContextAnchor[];
}): WorkingContext => ({
  workspaceId: input.workspaceId,
  sessionId: "core-session",
  revision: 1,
  ...(input.horizon === undefined ? {} : { horizon: input.horizon }),
  lifecycle: "open",
  summary: "",
  ...(input.anchors === undefined ? {} : { anchors: input.anchors }),
  findings: [],
  constraints: [],
  uncertainties: [],
  conflicts: [],
  pendingQueries: [],
  decisionRefs: [],
  evidenceRefs: [],
  artifactRefs: [],
  createdAt: 1,
  updatedAt: 2,
});

describe("workspaceAnchorMarkers", () => {
  it("maps anchor metadata into voxel fact markers", () => {
    const [marker] = workspaceAnchorMarkers(
      [
        workspace({
          workspaceId: "ws-project",
          horizon: "project",
          anchors: [
            anchor("anchor-1", {
              label: "Base camp",
              location: "3, 65, 4",
              space: "overworld",
              note: "Shelter",
              createdAt: 1_700_000_123_000,
            }),
          ],
        }),
      ],
      { worldId: "world", dimension: "overworld", knownSpaces: ["overworld"] }
    );

    assert.deepEqual(marker, {
      id: "workspace:ws-project:anchor-1",
      type: "anchor",
      kind: "workspace_anchor",
      label: "Base camp",
      worldId: "world",
      dimension: "overworld",
      pos: { x: 3, y: 65, z: 4 },
      locationKind: "exact",
      observedAt: 1_700_000_123_000,
      source: "workspace",
      gone: false,
      data: {
        anchorId: "anchor-1",
        workspaceId: "ws-project",
        horizon: "project",
        location: "3, 65, 4",
        space: "overworld",
        note: "Shelter",
      },
    });
  });

  it("filters by the active dimension and keeps space-less anchors", () => {
    const project = workspace({
      workspaceId: "ws-project",
      horizon: "project",
      anchors: [
        anchor("overworld-explicit", {
          label: "Village",
          location: "4, 65, 5",
          space: "overworld",
        }),
        anchor("nether-explicit", {
          label: "Nether hub",
          location: "7, 70, 8",
          space: "the_nether",
        }),
        anchor("space-less", {
          label: "Unmarked",
          location: "9, 66, 9",
        }),
        anchor("json-space", {
          label: "End island",
          location: '{"x": 12, "y": 67, "z": 13, "space": "the_end"}',
        }),
        anchor("json-no-space", {
          label: "Old camp",
          location: '{"x": 15, "y": 68, "z": 16}',
        }),
        anchor("no-coords", { label: "Elsewhere", location: "somewhere" }),
      ],
    });

    const idsFor = (dimension: string) =>
      workspaceAnchorMarkers([project], {
        worldId: "world",
        dimension,
        knownSpaces: ["overworld", "the_nether", "the_end"],
      }).map((marker) => marker.data.anchorId);

    assert.deepEqual(idsFor("overworld"), [
      "overworld-explicit",
      "space-less",
      "json-no-space",
    ]);
    assert.deepEqual(idsFor("the_nether"), [
      "nether-explicit",
      "space-less",
      "json-no-space",
    ]);
    assert.deepEqual(idsFor("the_end"), [
      "space-less",
      "json-space",
      "json-no-space",
    ]);
  });

  it("deduplicates anchors across workspaces by keeping the first workspace record", () => {
    const first = workspace({
      workspaceId: "ws-first",
      horizon: "project",
      anchors: [anchor("shared", { label: "First label", note: "first" })],
    });
    const second = workspace({
      workspaceId: "ws-second",
      horizon: "stage",
      anchors: [anchor("shared", { label: "Second label", note: "second" })],
    });

    const markers = workspaceAnchorMarkers([first, second], {
      worldId: "world",
      dimension: "overworld",
    });

    assert.equal(markers.length, 1);
    assert.equal(markers[0]?.label, "First label");
    assert.equal(markers[0]?.data["workspaceId"], "ws-first");
    assert.equal(markers[0]?.data["note"], "first");
  });

  it("resolves ambiguous location prefixes against known spaces", () => {
    const project = workspace({
      workspaceId: "ws-project",
      anchors: [
        anchor("ambiguous", {
          label: "Nether portal",
          location: "nether (20, 64, 20)",
        }),
      ],
    });

    const known = workspaceAnchorMarkers([project], {
      worldId: "world",
      dimension: "overworld",
      knownSpaces: ["overworld", "the_nether"],
    });
    assert.deepEqual(known, []);

    // Without a matching known space the ambiguous prefix is treated as an
    // unmarked location, so the anchor stays visible for the current dimension.
    const limited = workspaceAnchorMarkers([project], {
      worldId: "world",
      dimension: "overworld",
      knownSpaces: ["overworld"],
    });
    assert.deepEqual(
      limited.map((marker) => marker.data.anchorId),
      ["ambiguous"]
    );
  });

  it("returns no markers for empty workspace lists and workspaces without anchors", () => {
    assert.deepEqual(
      workspaceAnchorMarkers([], { worldId: "world", dimension: "overworld" }),
      []
    );
    assert.deepEqual(
      workspaceAnchorMarkers([workspace({ workspaceId: "ws-empty" })], {
        worldId: "world",
        dimension: "overworld",
      }),
      []
    );
  });
});
