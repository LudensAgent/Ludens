import { createAddTool } from "@ludens/core/tools/examples/add.ts";
import { createEchoTool } from "@ludens/core/tools/examples/echo.ts";
import { createSleepTool } from "@ludens/core/tools/examples/sleep.ts";
import type { ToolRegistry } from "@ludens/core/tools/registry.ts";

export { createAddTool, createEchoTool, createSleepTool };

/**
 * Registers the debug examples. The runtime never calls this automatically, so
 * debug tools do not enter a production model tool catalog by accident.
 */
export function registerExampleTools(registry: ToolRegistry): void {
  registry.register(createEchoTool());
  registry.register(createAddTool());
  registry.register(createSleepTool());
}
