import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@ludensagent/web/api/client";
import { describeApiError } from "@ludensagent/web/api/errors";
import { startSetupPluginInstall, updateSetupMemory } from "@ludensagent/web/api/setup";
import { setLocale } from "@ludensagent/web/i18n";

afterEach(() => {
  setLocale("zh-CN");
  vi.unstubAllGlobals();
});

describe("describeApiError", () => {
  it("maps known codes to stable operator descriptions in both zh-CN and en", () => {
    const cases: readonly {
      readonly name: string;
      readonly error: unknown;
      readonly contains: readonly string[];
    }[] = [
      {
        name: "unauthorized",
        error: new ApiError(401, "unauthorized", "invalid token"),
        contains: ["Token 不正确"],
      },
      {
        name: "network",
        error: new ApiError(0, "network_error", "fetch failed"),
        contains: ["无法连接控制面", "network_error"],
      },
      {
        name: "revision conflict",
        error: new ApiError(409, "revision_conflict", "stale"),
        contains: ["数据已被其他操作修改", "revision_conflict"],
      },
      {
        name: "package not enabled",
        error: new ApiError(409, "package_not_enabled", "package is available"),
        contains: ["尚未启用", "package_not_enabled"],
      },
      {
        name: "idempotency key required",
        error: new ApiError(400, "idempotency_key_required", "missing header"),
        contains: ["Idempotency-Key", "idempotency_key_required"],
      },
      {
        name: "evaluation failed keeps adapter detail",
        error: new ApiError(422, "evaluation_failed", "No save archive found"),
        contains: ["评分评估失败", "No save archive found", "evaluation_failed"],
      },
      {
        name: "evaluation invalid",
        error: new ApiError(500, "evaluation_invalid", "bad schema"),
        contains: ["评分报告不符合契约", "evaluation_invalid"],
      },
      {
        name: "not supported",
        error: new ApiError(422, "not_supported", "adapter lacks evaluation"),
        contains: ["不支持该能力", "not_supported"],
      },
      {
        name: "unknown code keeps diagnostics",
        error: new ApiError(400, "custom_code", "details"),
        contains: ["custom_code", "details"],
      },
      {
        name: "plain error",
        error: new Error("boom"),
        contains: ["boom"],
      },
      {
        name: "non-error rejection",
        error: "plain rejection",
        contains: ["plain rejection"],
      },
    ];

    for (const testCase of cases) {
      const message = describeApiError(testCase.error);
      for (const fragment of testCase.contains) {
        expect(message, testCase.name).toContain(fragment);
      }
    }

    setLocale("en");
    const enMsg = describeApiError(
      new ApiError(400, "idempotency_key_required", "missing header")
    );
    expect(enMsg).toContain("Idempotency-Key");
    expect(enMsg).toContain("(idempotency_key_required)");
    expect(enMsg).not.toMatch(/[\u4e00-\u9fff（）]/);
  });
});

describe("setup POST requests", () => {
  it("attaches Idempotency-Key header to state-changing setup requests", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          operationId: "op-1",
          pluginId: "gridworld",
          status: "completed",
          progress: 100,
          steps: [],
          logs: [],
          backend: "sqlite",
          sqliteNote: "ok",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    await startSetupPluginInstall(null, { pluginId: "gridworld", source: "builtin" });
    await updateSetupMemory(null, { backend: "sqlite" });

    expect(capturedHeaders).toHaveLength(2);
    expect(capturedHeaders[0]?.["Idempotency-Key"]).toBeTruthy();
    expect(capturedHeaders[1]?.["Idempotency-Key"]).toBeTruthy();
    expect(capturedHeaders[0]?.["Idempotency-Key"]).not.toBe(
      capturedHeaders[1]?.["Idempotency-Key"]
    );
  });
});
