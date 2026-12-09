import assert from "node:assert/strict";
import test from "node:test";

import { createProjectionVerifier } from "@ludensagent/core/context-state/projection-verifier.ts";
import { ContextArtifactError } from "@ludensagent/core/context-state/errors.ts";
import type {
  ContextArtifactAccess,
  ContextArtifactDescriptor,
} from "@ludensagent/core/context-state/types.ts";
import type {
  WorkingContext,
  WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type {
  ContextProjectionPlan,
  ContextProjectionVerifier,
} from "@ludensagent/core/context/types.ts";

const sessionId = "ses_1" as SessionId;
const REF = "ctx-artifact:test";
const HASH = `sha256:${"a".repeat(64)}`;

const descriptor: ContextArtifactDescriptor = {
  id: REF,
  ownerSessionId: sessionId,
  origin: "tool_result",
  contentHash: HASH,
  mediaType: "text/plain",
  byteLength: 10,
  estimatedTokens: 3,
  completeness: "complete",
  createdAt: 1,
  source: {
    messageId: "msg_tool",
    sequence: 3,
    toolCallId: "call_1",
    status: "completed",
  },
};

const workspace: WorkingContext = {
  workspaceId: "wsp_1",
  sessionId,
  revision: 2,
  lifecycle: "open",
  summary: "summary",
  findings: [
    {
      id: "f1",
      statement: "The source is flat",
      kind: "extracted",
      evidenceRefs: [REF],
      assumptions: ["assumption"],
      applicability: ["applicability"],
      createdAt: 1,
    },
  ],
  constraints: [
    { id: "c1", text: "Stay inside", evidenceRefs: [REF] },
  ],
  uncertainties: ["Water unknown"],
  conflicts: [],
  pendingQueries: [],
  decisionRefs: [],
  evidenceRefs: [REF],
  artifactRefs: [REF],
  releaseCandidates: [REF],
  createdAt: 1,
  updatedAt: 1,
};

function access(
  overrides: {
    descriptor?: ContextArtifactDescriptor;
    throwCrossSession?: boolean;
  } = {}
): Pick<ContextArtifactAccess, "describe"> {
  return {
    async describe(_request, context) {
      if (
        overrides.throwCrossSession === true &&
        context.sessionId !== sessionId
      ) {
        throw new ContextArtifactError(
          "access_denied",
          "artifact does not belong to the current Session"
        );
      }
      return { ...(overrides.descriptor ?? descriptor) };
    },
  };
}

function store(
  value: WorkingContext | null
): Pick<WorkingContextStore, "getActive"> {
  return {
    async getActive(sessionId) {
      return sessionId === value?.sessionId ? value : null;
    },
  };
}

function verifier(
  workspaceValue: WorkingContext | null = workspace,
  accessValue = access()
): ContextProjectionVerifier {
  return createProjectionVerifier({
    access: accessValue,
    ...(workspaceValue === null
      ? {}
      : { workspace: { store: store(workspaceValue) } }),
  });
}

function plan(
  entry: Partial<ContextProjectionPlan["entries"][number]> = {},
  workspaceRevision = 2
): ContextProjectionPlan {
  return {
    version: 1,
    workspaceId: "wsp_1",
    workspaceRevision,
    entries: [
      {
        sourceMessageId: "msg_tool",
        sourceSequence: 3,
        sourceContentHash: HASH,
        presentation: "distilled",
        artifactRef: REF,
        readTool: "context__read",
        workspaceId: "wsp_1",
        workspaceRevision,
        findings: [
          {
            id: "f1",
            statement: "The source is flat",
            kind: "extracted",
            evidenceRefs: [REF],
            assumptions: ["assumption"],
            applicability: ["applicability"],
          },
        ],
        constraints: [
          { id: "c1", text: "Stay inside", evidenceRefs: [REF] },
        ],
        uncertainties: ["Water unknown"],
        ...entry,
      },
    ],
  };
}

function expectRejection(
  promise: Promise<unknown>,
  code: string,
  label: string
): Promise<void> {
  return assert.rejects(
    promise,
    (error: unknown) => {
      assert.equal(
        (error as { code?: unknown }).code,
        code,
        label
      );
      return true;
    },
    label
  );
}

test("verifies a consumed Reader page only when coverage covers it", async () => {
  const pageEntry = {
    sourceMessageId: "msg_page",
    sourceSequence: 4,
    sourceContentHash: `sha256:${"e".repeat(64)}`,
    presentation: "reference" as const,
    artifactRef: REF,
    artifactContentHash: HASH,
    pageRange: { offset: 0, endOffset: 10 },
    consumedAfterSequence: 5,
    readTool: "context__read",
    workspaceId: "wsp_1",
    workspaceRevision: 2,
  };
  const covered = await verifier({
    ...workspace,
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  }).verify({
    sessionId,
    plan: { version: 1, entries: [pageEntry] },
  });
  assert.deepEqual(covered.workspaces, [
    { workspaceId: "wsp_1", revision: 2 },
  ]);
  const distilledPage = {
    ...pageEntry,
    presentation: "distilled" as const,
    findings: [
      {
        id: "f1",
        statement: "The source is flat",
        kind: "extracted" as const,
        evidenceRefs: [REF],
      },
    ],
  };
  const distilledWithoutRelease = await verifier({
    ...workspace,
    releaseCandidates: [],
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  }).verify({
    sessionId,
    plan: { version: 1, entries: [distilledPage] },
  });
  assert.equal(distilledWithoutRelease.entries.length, 1);
  const noCoverageWorkspace = {
    ...workspace,
    coverage: {
      reviewedRefs: [],
      omittedRefs: [],
      unresolved: [],
    },
  };
  const otherWorkspace = {
    ...workspace,
    workspaceId: "wsp_2",
  };
  const cases: Array<{
    label: string;
    run: () => Promise<unknown>;
    code: string;
  }> = [
    {
      label: "partial page coverage",
      run: () =>
        verifier({
          ...workspace,
          coverage: {
            reviewedRefs: [
              {
                ref: REF,
                contentHash: HASH,
                ranges: [{ offset: 0, endOffset: 5 }],
              },
            ],
            omittedRefs: [],
            unresolved: [],
          },
        }).verify({
          sessionId,
          plan: { version: 1, entries: [pageEntry] },
        }),
      code: "unread_evidence",
    },
    {
      label: "no page coverage",
      run: () =>
        verifier(noCoverageWorkspace).verify({
          sessionId,
          plan: { version: 1, entries: [pageEntry] },
        }),
      code: "unread_evidence",
    },
    {
      label: "page without workspace",
      run: () =>
        verifier().verify({
          sessionId,
          plan: {
            version: 1,
            entries: [
              {
                ...pageEntry,
                workspaceId: undefined,
                workspaceRevision: undefined,
              },
            ],
          },
        }),
      code: "invalid_request",
    },
    {
      label: "page workspace mismatch",
      run: () =>
        verifier(otherWorkspace).verify({
          sessionId,
          plan: { version: 1, entries: [pageEntry] },
        }),
      code: "workspace_not_found",
    },
    {
      label: "page stale revision",
      run: () =>
        verifier().verify({
          sessionId,
          plan: {
            version: 1,
            entries: [{ ...pageEntry, workspaceRevision: 3 }],
          },
        }),
      code: "revision_conflict",
    },
    {
      label: "page without a later commit",
      run: () =>
        verifier().verify({
          sessionId,
          plan: {
            version: 1,
            entries: [{ ...pageEntry, consumedAfterSequence: 4 }],
          },
        }),
      code: "invalid_request",
    },
    {
      label: "page artifact hash mismatch",
      run: () =>
        verifier(workspace, access({
          descriptor: {
            ...descriptor,
            contentHash: `sha256:${"f".repeat(64)}`,
          },
        })).verify({
          sessionId,
          plan: { version: 1, entries: [pageEntry] },
        }),
      code: "artifact_unavailable",
    },
    {
      label: "page source failed",
      run: () =>
        verifier(workspace, access({
          descriptor: {
            ...descriptor,
            source: { ...descriptor.source, status: "failed" },
          },
        })).verify({
          sessionId,
          plan: { version: 1, entries: [pageEntry] },
        }),
      code: "artifact_unavailable",
    },
  ];
  for (const item of cases) {
    await expectRejection(item.run(), item.code, item.label);
  }
});

test("accepts exact structured per-conclusion evidence", async () => {
  const receipt = await verifier({
    ...workspace,
    findings: [
      {
        ...workspace.findings[0],
        evidence: [
          {
            ref: REF,
            contentHash: HASH,
            ranges: [{ offset: 0, endOffset: 10 }],
            freshness: "current",
          },
        ],
      },
    ],
    constraints: [
      {
        ...workspace.constraints[0],
        evidence: [
          {
            ref: REF,
            contentHash: HASH,
            ranges: [{ offset: 0, endOffset: 10 }],
          },
        ],
      },
    ],
  }).verify({
    sessionId,
    plan: plan({
      findings: [
        {
          id: "f1",
          statement: "The source is flat",
          kind: "extracted",
          evidenceRefs: [REF],
          evidence: [
            {
              ref: REF,
              contentHash: HASH,
              ranges: [{ offset: 0, endOffset: 10 }],
              freshness: "current",
            },
          ],
        },
      ],
      constraints: [
        {
          id: "c1",
          text: "Stay inside",
          evidenceRefs: [REF],
          evidence: [
            {
              ref: REF,
              contentHash: HASH,
              ranges: [{ offset: 0, endOffset: 10 }],
            },
          ],
        },
      ],
    }),
  });
  assert.equal(receipt.entries.length, 1);
});

test("accepts ref-only evidence against a legacy finding", async () => {
  const receipt = await verifier().verify({
    sessionId,
    plan: plan({
      findings: [
        {
          id: "f1",
          statement: "The source is flat",
          kind: "extracted",
          evidenceRefs: [REF],
          evidence: [{ ref: REF }],
        },
      ],
    }),
  });
  assert.equal(receipt.entries.length, 1);
});

test("verifies a distilled plan against the live workspace and artifact", async () => {
  const receipt = await verifier().verify({
    sessionId,
    plan: plan(),
  });
  assert.deepEqual(receipt.workspaces, [
    { workspaceId: "wsp_1", revision: 2 },
  ]);
  assert.deepEqual(receipt.entries, [
    {
      sourceMessageId: "msg_tool",
      artifactRef: REF,
      contentHash: HASH,
      sourceSequence: 3,
    },
  ]);
});

test("accepts distilled views with either retained kind", async () => {
  const base = plan();
  const entry = base.entries[0];
  const variants = [
    {
      findings: undefined,
      uncertainties: undefined,
      constraints: [
        { id: "c1", text: "Stay inside", evidenceRefs: [REF] },
      ],
    },
    {
      findings: [
        {
          id: "f1",
          statement: "The source is flat",
          kind: "extracted" as const,
          evidenceRefs: [REF],
        },
      ],
      uncertainties: [],
      constraints: undefined,
    },
    {
      findings: [
        {
          id: "f1",
          statement: "The source is flat",
          kind: "extracted" as const,
          evidenceRefs: [],
        },
      ],
      uncertainties: undefined,
      constraints: [
        { id: "c1", text: "Stay inside", evidenceRefs: [] },
      ],
    },
  ];
  for (const variant of variants) {
    const receipt = await verifier().verify({
      sessionId,
      plan: {
        ...base,
        entries: [{ ...entry, ...variant }],
      },
    });
    assert.equal(receipt.entries.length, 1);
  }
});

test("accepts a reference plan without a workspace", async () => {
  const referencePlan = {
    version: 1 as const,
    entries: [
      {
        sourceMessageId: "msg_tool",
        sourceSequence: 3,
        sourceContentHash: HASH,
        presentation: "reference" as const,
        artifactRef: REF,
        readTool: "context__read",
      },
    ],
  };
  const receipt = await verifier(null).verify({
    sessionId,
    plan: referencePlan,
  });
  assert.deepEqual(receipt.workspaces, []);
  assert.equal(receipt.entries.length, 1);
});

test("verifies original plans without requiring completed status", async () => {
  const failed = {
    ...descriptor,
    source: { ...descriptor.source, status: "failed" as const },
  };
  const originalPlan = {
    version: 1 as const,
    entries: [
      {
        sourceMessageId: "msg_tool",
        sourceSequence: 3,
        sourceContentHash: HASH,
        presentation: "original" as const,
        artifactRef: REF,
      },
    ],
  };
  const receipt = await verifier(null, access({ descriptor: failed })).verify({
    sessionId,
    plan: originalPlan,
  });
  assert.equal(receipt.entries.length, 1);
});

test("rejects stale revisions, uncommitted conclusions, and foreign refs", async () => {
  const cases: Array<{
    label: string;
    run: () => Promise<unknown>;
    code: string;
  }> = [
    {
      label: "stale revision",
      run: () =>
        verifier({ ...workspace, revision: 3 }).verify({
          sessionId,
          plan: plan(),
        }),
      code: "revision_conflict",
    },
    {
      label: "workspace mismatch",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({ workspaceId: "wsp_2" }),
        }),
      code: "workspace_not_found",
    },
    {
      label: "not a release candidate",
      run: () =>
        verifier({ ...workspace, releaseCandidates: [] }).verify({
          sessionId,
          plan: plan(),
        }),
      code: "release_not_eligible",
    },
    {
      label: "constraint evidence hash not committed",
      run: () =>
        verifier({
          ...workspace,
          constraints: [
            {
              ...workspace.constraints[0],
              evidence: [
                {
                  ref: REF,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: 10 }],
                },
              ],
            },
          ],
        }).verify({
          sessionId,
          plan: plan({
            constraints: [
              {
                id: "c1",
                text: "Stay inside",
                evidenceRefs: [REF],
                evidence: [
                  {
                    ref: REF,
                    contentHash: `sha256:${"b".repeat(64)}`,
                    ranges: [{ offset: 0, endOffset: 10 }],
                  },
                ],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "finding evidence hash not committed",
      run: () =>
        verifier({
          ...workspace,
          findings: [
            {
              ...workspace.findings[0],
              evidence: [
                {
                  ref: REF,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: 10 }],
                },
              ],
            },
          ],
        }).verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "f1",
                statement: "The source is flat",
                kind: "extracted",
                evidenceRefs: [REF],
                evidence: [
                  {
                    ref: REF,
                    contentHash: `sha256:${"b".repeat(64)}`,
                    ranges: [{ offset: 0, endOffset: 10 }],
                  },
                ],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "finding evidence freshness not committed",
      run: () =>
        verifier({
          ...workspace,
          findings: [
            {
              ...workspace.findings[0],
              evidence: [
                {
                  ref: REF,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: 10 }],
                  freshness: "current",
                },
              ],
            },
          ],
        }).verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "f1",
                statement: "The source is flat",
                kind: "extracted",
                evidenceRefs: [REF],
                evidence: [
                  {
                    ref: REF,
                    contentHash: HASH,
                    ranges: [{ offset: 0, endOffset: 10 }],
                    freshness: "historical",
                  },
                ],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "finding evidence range not committed",
      run: () =>
        verifier({
          ...workspace,
          findings: [
            {
              ...workspace.findings[0],
              evidence: [
                {
                  ref: REF,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: 10 }],
                },
              ],
            },
          ],
        }).verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "f1",
                statement: "The source is flat",
                kind: "extracted",
                evidenceRefs: [REF],
                evidence: [
                  {
                    ref: REF,
                    contentHash: HASH,
                    ranges: [{ offset: 0, endOffset: 99 }],
                  },
                ],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "altered finding",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "f1",
                statement: "different",
                kind: "extracted",
                evidenceRefs: [REF],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "unknown finding assumption",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "f1",
                statement: "The source is flat",
                kind: "extracted",
                evidenceRefs: [REF],
                assumptions: ["unknown"],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "altered constraint",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({
            constraints: [
              { id: "c1", text: "different", evidenceRefs: [REF] },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "unknown uncertainty",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({ uncertainties: ["unknown"] }),
        }),
      code: "unread_evidence",
    },
    {
      label: "content hash mismatch",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({ sourceContentHash: `sha256:${"b".repeat(64)}` }),
        }),
      code: "artifact_unavailable",
    },
    {
      label: "distilled missing revision",
      run: () =>
        verifier().verify({
          sessionId,
          plan: {
            version: 1,
            entries: [
              {
                sourceMessageId: "msg_tool",
                sourceSequence: 3,
                sourceContentHash: HASH,
                presentation: "distilled",
                artifactRef: REF,
                readTool: "context__read",
                workspaceId: "wsp_1",
                findings: [
                  {
                    id: "f1",
                    statement: "The source is flat",
                    kind: "extracted",
                    evidenceRefs: [REF],
                  },
                ],
              },
            ],
          } as ContextProjectionPlan,
        }),
      code: "invalid_request",
    },
    {
      label: "finding evidence from another artifact",
      run: () =>
        verifier({
          ...workspace,
          findings: [
            {
              ...workspace.findings[0],
              evidenceRefs: ["ctx-artifact:other"],
            },
          ],
        }).verify({ sessionId, plan: plan() }),
      code: "unread_evidence",
    },
    {
      label: "constraint evidence from another artifact",
      run: () =>
        verifier({
          ...workspace,
          constraints: [
            {
              ...workspace.constraints[0],
              evidenceRefs: ["ctx-artifact:other"],
            },
          ],
        }).verify({ sessionId, plan: plan() }),
      code: "unread_evidence",
    },
    {
      label: "unknown finding id",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "unknown",
                statement: "The source is flat",
                kind: "extracted",
                evidenceRefs: [REF],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "unknown constraint id",
      run: () =>
        verifier().verify({
          sessionId,
          plan: plan({
            constraints: [
              { id: "unknown", text: "Stay inside", evidenceRefs: [REF] },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "release candidates absent",
      run: () =>
        verifier({
          ...workspace,
          releaseCandidates: undefined,
        }).verify({ sessionId, plan: plan() }),
      code: "release_not_eligible",
    },
    {
      label: "message id mismatch",
      run: () =>
        verifier(null, access({
          descriptor: {
            ...descriptor,
            source: { ...descriptor.source, messageId: "other" },
          },
        })).verify({ sessionId, plan: plan() }),
      code: "artifact_unavailable",
    },
    {
      label: "distilled missing workspace id",
      run: () =>
        verifier().verify({
          sessionId,
          plan: {
            version: 1,
            entries: [
              {
                sourceMessageId: "msg_tool",
                sourceSequence: 3,
                sourceContentHash: HASH,
                presentation: "distilled",
                artifactRef: REF,
                readTool: "context__read",
                workspaceRevision: 2,
                findings: [
                  {
                    id: "f1",
                    statement: "The source is flat",
                    kind: "extracted",
                    evidenceRefs: [REF],
                  },
                ],
              },
            ],
          } as ContextProjectionPlan,
        }),
      code: "invalid_request",
    },
    {
      label: "stored assumptions absent",
      run: () =>
        verifier({
          ...workspace,
          findings: [
            {
              ...workspace.findings[0],
              assumptions: undefined,
              applicability: undefined,
            },
          ],
        }).verify({
          sessionId,
          plan: plan({
            findings: [
              {
                id: "f1",
                statement: "The source is flat",
                kind: "extracted",
                evidenceRefs: [REF],
                assumptions: ["assumption"],
              },
            ],
          }),
        }),
      code: "unread_evidence",
    },
    {
      label: "source sequence mismatch",
      run: () =>
        verifier(null, access({
          descriptor: {
            ...descriptor,
            source: { ...descriptor.source, sequence: 4 },
          },
        })).verify({ sessionId, plan: plan() }),
      code: "artifact_unavailable",
    },
    {
      label: "failed source",
      run: () =>
        verifier(null, access({
          descriptor: {
            ...descriptor,
            source: { ...descriptor.source, status: "failed" },
          },
        })).verify({ sessionId, plan: plan() }),
      code: "artifact_unavailable",
    },
    {
      label: "foreign session access",
      run: async () => {
        const foreignAccess = {
          async describe() {
            throw new ContextArtifactError(
              "access_denied",
              "artifact does not belong to the current Session"
            );
          },
        };
        return verifier(workspace, foreignAccess).verify({
          sessionId,
          plan: plan(),
        });
      },
      code: "access_denied",
    },
    {
      label: "distilled without workspace",
      run: async () => {
        const noWorkspace = createProjectionVerifier({ access: access() });
        return noWorkspace.verify({ sessionId, plan: plan() });
      },
      code: "workspace_not_found",
    },
  ];
  for (const item of cases) {
    await expectRejection(item.run(), item.code, item.label);
  }
});
