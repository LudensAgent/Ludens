/**
 * Single-Session composition example over the reference gridworld adapter.
 *
 * It uses a real OpenAI-compatible model endpoint. Importing this module has
 * no side effects; run it explicitly:
 *
 *   LUDENS_MODEL_BASE_URL=https://api.example.com/v1 \
 *   LUDENS_MODEL_API_KEY=... \
 *   node examples/composition/run-gridworld.ts
 *
 * Optional environment:
 *   LUDENS_MODEL_ID          provider identity (default: example)
 *   LUDENS_MODEL_FAST        fast profile model name (required)
 *   LUDENS_MODEL_DELIBERATE  deliberate profile model (default: fast)
 *   LUDENS_DATA_DIR          deployment data directory (default: .ludens/example)
 *   LUDENS_PROMPT_CACHE_KEY  send prompt_cache_key (1/true/yes; default off)
 *   LUDENS_PROMPT_CACHE_USER send user (1/true/yes; default off)
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { RegistryContext } from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import { createSessionRuntime } from "@ludensagent/composition/session-runtime";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import { createOpenAiCompatibleProvider } from "@ludensagent/core/providers";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_EVENT_SOURCE_ID,
  GRIDWORLD_MANIFEST,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";
import type { BaseImplementationIdentity } from "@ludensagent/execution";

const WORLD = {
  worldKey: "example-world",
  worldId: "example-world",
  generation: "gen-1",
};

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function enabled(name: string): boolean {
  const value = process.env[name]?.toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export async function runGridworldExample(): Promise<void> {
  const baseUrl = required("LUDENS_MODEL_BASE_URL");
  const fastModel = required("LUDENS_MODEL_FAST");
  const dataDir =
    process.env.LUDENS_DATA_DIR ?? join(process.cwd(), ".ludens", "example");
  await mkdir(dataDir, { recursive: true });
  const promptCacheKey = enabled("LUDENS_PROMPT_CACHE_KEY");
  const promptCacheUser = enabled("LUDENS_PROMPT_CACHE_USER");

  const provider = createOpenAiCompatibleProvider({
    id: process.env.LUDENS_MODEL_ID ?? "example",
    baseUrl,
    ...(process.env.LUDENS_MODEL_API_KEY === undefined
      ? {}
      : { apiKey: process.env.LUDENS_MODEL_API_KEY }),
    defaultReasoning: null,
    ...(promptCacheKey || promptCacheUser
      ? { promptCache: { key: promptCacheKey, user: promptCacheUser } }
      : {}),
  });

  const stores = await createDeploymentStores({ dataDir });
  let handle: Awaited<ReturnType<typeof createSessionRuntime>> | undefined;
  try {
    const installer: RegistryContext = {
      actorId: "example-installer",
      source: "example",
      providerId: GRIDWORLD_MANIFEST.packageId,
      permissions: ["registry.read", "registry.base.register"],
    };
    const agent: RegistryContext = {
      actorId: "example-agent",
      source: "example",
      permissions: ["registry.read", "registry.candidate.read"],
    };
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      const definition = gridworldBaseDefinitionFor(skill.skillId);
      await stores.registry.registerBase(
        {
          definition,
          providerRegistrationRevision: "1",
          contract: definition.execution.contract,
          implementation: {
            bindingKey: skill.bindingKey,
            implementationId: skill.implementationId,
            implementationVersion: skill.implementationVersion,
          },
          mutationId: `example-${skill.skillId}`,
          expectedRevision: 0,
        },
        installer
      );
    }

    const identities = new Map<string, BaseImplementationIdentity>();
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      const hashed = withContentHash(
        gridworldBaseDefinitionFor(skill.skillId)
      );
      const view = await stores.registry.getExact(
        {
          namespace: hashed.namespace,
          skillId: hashed.skillId,
          version: hashed.version,
          contentHash: hashed.contentHash,
        },
        agent
      );
      if (view.baseRegistration === null) {
        throw new Error(`base registration missing for ${skill.bindingKey}`);
      }
      identities.set(skill.bindingKey, {
        registrationId: view.baseRegistration.registrationId,
        providerRegistrationRevision:
          view.baseRegistration.providerRegistrationRevision,
        bindingKey: skill.bindingKey,
        implementationId: skill.implementationId,
        implementationVersion: skill.implementationVersion,
      });
    }

    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 2 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: {
        entries: createGridworldImplementations(
          (bindingKey) => identities.get(bindingKey)!
        ),
      },
    });
    const leaseManager = createLeaseManager(host);
    const environment = {
      packageId: GRIDWORLD_MANIFEST.packageId,
      adapterId: "gridworld",
      gameId: "gridworld",
      worldKey: WORLD.worldKey,
      worldId: WORLD.worldId,
      generation: WORLD.generation,
      environmentBindingId: deriveEnvironmentBindingId({
        packageId: GRIDWORLD_MANIFEST.packageId,
        adapterId: "gridworld",
        gameId: "gridworld",
        world: WORLD,
      }),
      sourceId: GRIDWORLD_EVENT_SOURCE_ID,
      sourceEpoch: "example-epoch-1",
    };

    handle = await createSessionRuntime({
      module,
      manifest: {
        packageId: GRIDWORLD_MANIFEST.packageId,
        packageVersion: GRIDWORLD_MANIFEST.packageVersion,
        adapter: {
          adapterId: "gridworld",
          runtimeVersion: GRIDWORLD_MANIFEST.adapter.runtimeVersion,
          runtime: GRIDWORLD_MANIFEST.adapter.runtime,
        },
        game: { gameId: "gridworld" },
      },
      host,
      leaseManager,
      stores,
      world: WORLD,
      environment,
      binding: { portId: "gridworld-port", scopeId: WORLD.worldKey },
      baseImplementations: {
        entries: createGridworldImplementations(
          (bindingKey) => identities.get(bindingKey)!
        ),
      },
      contracts: GRIDWORLD_CONTRACTS,
      resourceScope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "example" },
      profileId: "example",
      partition: "shared",
      allowedNamespaces: ["gridworld"],
      grants: [
        { grantRef: "example-grant", allowedNamespaces: ["gridworld"] },
      ],
      primaryGrantRef: "example-grant",
      model: provider,
      prompts: createCompositionPrompts(undefined, {
        blueprintsEnabled: false,
      }),
      profiles: buildReasoningProfiles({
        provider: provider.id,
        models: {
          fast: fastModel,
          deliberate: process.env.LUDENS_MODEL_DELIBERATE ?? fastModel,
        },
        fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 6 },
        deliberate: {
          ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
          maxModelCalls: 6,
        },
      }),
      session: { worldSessionId: WORLD.worldKey },
    });

    const result = await handle.runtime.run({
      trigger: {
        type: "user_input",
        content:
          "Explore the grid and try one useful action. Report what you observed.",
      },
    });
    console.log(`Run ${result.runId} finished: ${result.status}`);
    console.log(`Session: ${handle.sessionId}`);
  } finally {
    await handle?.close();
    await stores.close();
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runGridworldExample().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
