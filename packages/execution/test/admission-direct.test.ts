import assert from "node:assert/strict";
import test from "node:test";

import type { FixedExecutionDescription } from "@ludensagent/capabilities/resolution/fixed-description";
import {
  createExecutionMaterial,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type {
  AdapterEffectDeclaration,
  ExecutionMaterial,
  SkillAdapterPort,
  SkillGrantAuthority,
} from "@ludensagent/execution";
import { admitExecution } from "@ludensagent/execution/admission";
import {
  IMPLEMENTATION,
  allowAllGrants,
  createFakeAdapter,
  derivedFixedDescription,
  environment,
  fixedDescription,
  sealDescription,
} from "./helpers.ts";

const SESSION = "session-1";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

function materialFor(
  description: FixedExecutionDescription,
  adapter: SkillAdapterPort,
  snapshot = environment(),
): ExecutionMaterial {
  return createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:admit",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.binding,
    environment: snapshot,
    clock: () => 1_000,
  });
}

function limitedGrant(
  effectLimits?: readonly AdapterEffectDeclaration[],
): SkillGrantAuthority {
  return {
    async check(request) {
      return {
        allowed: true,
        grantRef: request.grantRef,
        allowedNamespaces: [...request.requiredNamespaces],
        ...(effectLimits === undefined ? {} : { effectLimits }),
      };
    },
  };
}

async function expectAdmissionFailure(
  label: string,
  input: {
    readonly executionId: string;
    readonly material: ExecutionMaterial;
    readonly adapter: SkillAdapterPort;
    readonly grantAuthority?: SkillGrantAuthority;
    readonly effectLimits?: readonly AdapterEffectDeclaration[];
  },
  code: string,
): Promise<void> {
  await assert.rejects(
    admitExecution(input),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === code,
    label,
  );
}

test("admission separates identity, environment, availability, and grant facts", async () => {
  const adapter = createFakeAdapter();
  const material = materialFor(fixedDescription(), adapter.port);
  const wrongIdentity = {
    ...createFakeAdapter().implementation,
    identity: { ...IMPLEMENTATION, implementationVersion: "9.9.9" },
  };
  const wrongRegistration = {
    ...createFakeAdapter().implementation,
    identity: { ...IMPLEMENTATION, providerRegistrationRevision: "rev-2" },
  };

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly input: Parameters<typeof admitExecution>[0];
    readonly code: string;
  }> = [
    {
      label: "empty execution id",
      input: { executionId: "", material, adapter: adapter.port, grantAuthority: allowAllGrants },
      code: "invalid_input",
    },
    {
      label: "material linked elsewhere",
      input: {
        executionId: "exec-1",
        material: { ...material, executionId: "exec-other" },
        adapter: adapter.port,
        grantAuthority: allowAllGrants,
      },
      code: "material_conflict",
    },
    {
      label: "description fingerprint mismatch",
      input: {
        executionId: "exec-1",
        material: {
          ...material,
          descriptionFingerprint: `sha256:${"f".repeat(64)}`,
        },
        adapter: adapter.port,
        grantAuthority: allowAllGrants,
      },
      code: "invalid_description",
    },
    {
      label: "adapter environment adapterId changed",
      input: {
        executionId: "exec-1",
        material,
        adapter: createFakeAdapter({
          environment: environment({ adapterId: "adapter.other" }),
        }).port,
        grantAuthority: allowAllGrants,
      },
      code: "stale_environment",
    },
    {
      label: "required namespace outside fixed scope",
      input: {
        executionId: "exec-1",
        material: materialFor(
          fixedDescription({
            requiredNamespaces: ["example.game", "foreign"],
            allowedNamespaces: ["example.game"],
          }),
          adapter.port,
        ),
        adapter: adapter.port,
        grantAuthority: allowAllGrants,
      },
      code: "permission_denied",
    },
    {
      label: "adapter binding mismatch",
      input: {
        executionId: "exec-1",
        material,
        adapter: createFakeAdapter({
          binding: { portId: "port.other", scopeId: "s1" },
        }).port,
        grantAuthority: allowAllGrants,
      },
      code: "binding_mismatch",
    },
    {
      label: "malformed adapter binding",
      input: {
        executionId: "exec-1",
        material,
        adapter: {
          ...adapter.port,
          binding: null,
        } as unknown as SkillAdapterPort,
        grantAuthority: allowAllGrants,
      },
      code: "invalid_input",
    },
    {
      label: "implementation identity mismatch",
      input: {
        executionId: "exec-1",
        material,
        adapter: createFakeAdapter({ implementation: wrongIdentity }).port,
        grantAuthority: allowAllGrants,
      },
      code: "binding_mismatch",
    },
    {
      label: "provider registration revision mismatch",
      input: {
        executionId: "exec-1",
        material,
        adapter: createFakeAdapter({ implementation: wrongRegistration }).port,
        grantAuthority: allowAllGrants,
      },
      code: "binding_mismatch",
    },
    {
      label: "game identity changed",
      input: {
        executionId: "exec-1",
        material,
        adapter: createFakeAdapter({
          environment: environment({ gameId: "other-game" }),
        }).port,
        grantAuthority: allowAllGrants,
      },
      code: "stale_environment",
    },
    {
      label: "no grant authority",
      input: { executionId: "exec-1", material, adapter: adapter.port },
      code: "permission_denied",
    },
    {
      label: "grant no longer covers namespaces",
      input: {
        executionId: "exec-1",
        material,
        adapter: adapter.port,
        grantAuthority: {
          async check(request) {
            return {
              allowed: true,
              grantRef: request.grantRef,
              allowedNamespaces: [],
            };
          },
        } satisfies SkillGrantAuthority,
      },
      code: "permission_denied",
    },
  ];

  for (const entry of cases) {
    await expectAdmissionFailure(entry.label, entry.input, entry.code);
  }
});

test("admission rejects a material snapshot that diverges from the fixed description", async () => {
  const adapter = createFakeAdapter();
  await expectAdmissionFailure(
    "divergent material environment",
    {
      executionId: "exec-1",
      material: materialFor(
        fixedDescription(),
        adapter.port,
        environment({ environmentRevision: "env-r2" }),
      ),
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    },
    "stale_environment",
  );
});

test("admission rechecks every node's pinned game version", async () => {
  const adapter = createFakeAdapter();
  const base = fixedDescription();
  const node = base.nodes[0]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "base" }
  >;
  const { fingerprint: _fingerprint, ...body } = base;
  const description = sealDescription({
    ...body,
    nodes: [
      {
        ...node,
        gameVersionRequirement: {
          type: "exact",
          scheme: "example.semver",
          value: "2.0.0",
        },
      },
    ],
  });
  await expectAdmissionFailure(
    "node version mismatch",
    {
      executionId: "exec-1",
      material: materialFor(description, adapter.port),
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    },
    "invalid_description",
  );
});

test("admission skips derived nodes for base lookup and merges effect limits", async () => {
  const adapter = createFakeAdapter();
  const derived = derivedFixedDescription();
  const derivedMaterial = materialFor(derived, adapter.port);
  const admitted = await admitExecution({
    executionId: "exec-derived",
    material: derivedMaterial,
    adapter: adapter.port,
    grantAuthority: limitedGrant([{ effectKey: "item.wood", amount: 2 }]),
    effectLimits: [
      { effectKey: "item.wood", amount: 1 },
      { effectKey: "item.stone", amount: 5 },
    ],
  });
  assert.equal(admitted.nodes.size, 2);
  assert.equal(admitted.implementations.size, 1);
  assert.deepEqual(admitted.effectLimits, [
    { effectKey: "item.wood", amount: 1 },
    { effectKey: "item.stone", amount: 5 },
  ]);

  const material = materialFor(fixedDescription(), adapter.port);
  const fallbackOnly = await admitExecution({
    executionId: "exec-limit-1",
    material,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
    effectLimits: [{ effectKey: "item.stone", amount: 5 }],
  });
  assert.deepEqual(fallbackOnly.effectLimits, [
    { effectKey: "item.stone", amount: 5 },
  ]);

  const primaryOnly = await admitExecution({
    executionId: "exec-limit-2",
    material,
    adapter: adapter.port,
    grantAuthority: limitedGrant([{ effectKey: "item.wood", amount: 3 }]),
  });
  assert.deepEqual(primaryOnly.effectLimits, [
    { effectKey: "item.wood", amount: 3 },
  ]);

  const none = await admitExecution({
    executionId: "exec-limit-3",
    material,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.deepEqual(none.effectLimits, []);
});
