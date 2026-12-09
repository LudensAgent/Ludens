import { describe, expect, it } from "vitest";
import { ApiError } from "@ludensagent/console/api/client";
import { describeApiError } from "@ludensagent/console/api/errors";

describe("describeApiError", () => {
  it("maps known codes to stable operator descriptions", () => {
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
  });
});
