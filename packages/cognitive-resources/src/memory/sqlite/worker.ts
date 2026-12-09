import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import { openSqliteMemoryBackend } from "@ludensagent/cognitive-resources/memory/sqlite/backend";
import { createMemoryProvider } from "@ludensagent/cognitive-resources/memory/sqlite/provider";
import { serveSqliteWorker } from "../../sqlite/worker-host.ts";

await serveSqliteWorker<MemoryProvider>(async (options, hooks, clock) => {
  const backend = await openSqliteMemoryBackend({ ...options, clock }, hooks);
  return createMemoryProvider({ backend });
}, (provider, call, context) => {
  switch (call.method) {
    case "store": return provider.store(...call.args, context);
    case "read": return provider.read(...call.args, context);
    case "retrieve": return provider.retrieve(...call.args, context);
    case "retire": return provider.retire!(...call.args, context);
  }
});
