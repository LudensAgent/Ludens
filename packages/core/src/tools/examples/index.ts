import { createAddTool } from "@ludensagent/core/tools/examples/add.ts";
import { createEchoTool } from "@ludensagent/core/tools/examples/echo.ts";
import { createSleepTool } from "@ludensagent/core/tools/examples/sleep.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";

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
