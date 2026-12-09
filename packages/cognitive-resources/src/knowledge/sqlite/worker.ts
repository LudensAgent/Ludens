import { openSqliteKnowledgeBackend } from "@ludensagent/cognitive-resources/knowledge/sqlite/backend";
import { composeKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge/sqlite/provider";
import type { KnowledgeWorkerProvider } from "@ludensagent/cognitive-resources/knowledge/sqlite/worker-protocol";
import { serveSqliteWorker } from "../../sqlite/worker-host.ts";

await serveSqliteWorker<KnowledgeWorkerProvider>(async (options, hooks) => {
  const backend = await openSqliteKnowledgeBackend(options, hooks);
  const { provider, persistParsed } = composeKnowledgeProvider({ backend });
  return { ...provider, persistParsed };
}, (provider, call, context) => {
  switch (call.method) {
    case "discover": return provider.discover(...call.args, context);
    case "search": return provider.search(...call.args, context);
    case "read": return provider.read(...call.args, context);
    case "ingest": return provider.ingest(...call.args, context);
    case "update": return provider.update(...call.args, context);
    case "persistParsed": return provider.persistParsed(...call.args, context);
    case "rebuildSearchIndex": return provider.rebuildSearchIndex(context);
    case "readSourceSnapshot": return provider.readSourceSnapshot(...call.args, context);
    case "removeSearchIndexRefs": return provider.removeSearchIndexRefs(...call.args, context);
  }
});
