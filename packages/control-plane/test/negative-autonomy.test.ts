import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { AgentProfileDraft } from "@ludensagent/composition/profiles";
import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import {
  createGridworldAdapterModule,
} from "@ludensagent/gridworld-adapter";
import {
  createFileWorkingContextPersistence,
  createWorkingContextStore,
  type WorkingContextStore,
} from "@ludensagent/core/context-state";
import type {
  AdapterOperationRequest,
  BaseImplementationIdentity,
} from "@ludensagent/execution";
import {
  AUTH,
  postJson,
  profileDraft,
  startApp,
  stopApp,
} from "./app-harness.ts";

const PACKAGE_ID = "ludens.gridworld";

const SESSION = {
  sessionKey: "s1",
  profileId: "alpha",
  profileRevision: 1,
  packageId: PACKAGE_ID,
  connection: { seed: 1 },
  worldKey: "world-1",
  limits: {},
  grants: { allowedNamespaces: ["gridworld"] },
  driver: { idleHeartbeatSeconds: 0 },
};

describe("negative autonomy", { timeout: 30_000 }, () => {
  it("no route invokes a Skill or writes the Workspace", async () => {
    let invocations = 0;
    let workspaceWrites = 0;
    const base = createGridworldAdapterModule();
    const module: GameAdapterModule = {
      ...base,
      async createHost(input) {
        const host = await base.createHost(input);
        return new Proxy(host, {
          get(target, property, receiver) {
            if (property === "openLease") {
              return (binding: Parameters<typeof target.openLease>[0]) => {
                const lease = target.openLease(binding);
                const port = lease.skillAdapterPort;
                return {
                  ...lease,
                  skillAdapterPort: {
                    ...port,
                    async getBaseImplementation(identity: BaseImplementationIdentity) {
                      const implementation =
                        await port.getBaseImplementation(identity);
                      if (implementation === null) {
                        return null;
                      }
                      return {
                        ...implementation,
                        async invoke(request: AdapterOperationRequest) {
                          invocations += 1;
                          return implementation.invoke(request);
                        },
                      };
                    },
                  },
                };
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };

    const workspaceStoreFor = (input: {
      readonly dataDir: string;
      readonly sessionKey: string;
    }): WorkingContextStore => {
      const store = createWorkingContextStore({
        persistence: createFileWorkingContextPersistence({
          dataDir: join(
            input.dataDir,
            "sessions",
            input.sessionKey,
            "workspace"
          ),
        }),
      });
      const writeMethods = new Set([
        "create",
        "update",
        "select",
        "setLifecycle",
        "submitCandidate",
        "publishCandidate",
      ]);
      return new Proxy(store, {
        get(target, property, receiver) {
          if (
            typeof property === "string" &&
            writeMethods.has(property)
          ) {
            return (...args: unknown[]) => {
              workspaceWrites += 1;
              const method = Reflect.get(target, property, receiver) as (
                ...values: unknown[]
              ) => unknown;
              return method.apply(target, args);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    const harness = await startApp({
      modules: [module],
      workspaceStoreFor,
    });
    try {
      const installed = await harness.app.lifecycle.install(PACKAGE_ID, {
        actorId: "test",
        source: "test",
      });
      assert.equal(installed.ok, true);
      const enabled = await harness.app.lifecycle.enable(PACKAGE_ID, {
        actorId: "test",
        source: "test",
      });
      assert.equal(enabled.ok, true);
      await harness.app.providers.create(
        {
          providerId: "openai",
          kind: "openai-compatible",
          baseUrl: "https://example.test/v1",
        },
        { apiKey: "sk-test" }
      );
      await harness.app.profiles.create(profileDraft() as AgentProfileDraft);
      await harness.app.profiles.setSecret("alpha", { apiKey: "sk-test" });
      await postJson(harness.url, "/api/v1/sessions", { session: SESSION });
      await postJson(harness.url, "/api/v1/sessions/s1/start", {});

      const reads = [
        "/api/v1/adapters",
        "/api/v1/providers",
        "/api/v1/profiles",
        "/api/v1/sessions",
        "/api/v1/sessions/s1",
        "/api/v1/sessions/s1/runs",
        "/api/v1/sessions/s1/executions",
        "/api/v1/sessions/s1/world",
        "/api/v1/sessions/s1/skills",
        "/api/v1/sessions/s1/workspace",
        "/api/v1/sessions/s1/reflexes",
        "/api/v1/sessions/s1/reflex-activity",
      ];
      for (const path of reads) {
        const response = await fetch(`${harness.url}${path}`, {
          headers: AUTH,
        });
        assert.equal(response.status, 200, path);
      }
      await postJson(harness.url, "/api/v1/sessions/s1/pause", {});
      await postJson(harness.url, "/api/v1/sessions/s1/resume", {});
      await postJson(harness.url, "/api/v1/sessions/s1/stop", {});

      assert.equal(invocations, 0);
      assert.equal(workspaceWrites, 0);

      // Route-table scan: no state-changing route names a Skill execution
      // or a Workspace write.
      for (const route of harness.app.routes) {
        if (route.method === "GET") {
          continue;
        }
        assert.doesNotMatch(route.path, /skill__execute|workspace\/write/);
      }
    } finally {
      await stopApp(harness);
    }
  });
});
