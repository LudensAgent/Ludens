import type { composeKnowledgeProvider, SqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge/sqlite/provider";

export type KnowledgeWorkerProvider = SqliteKnowledgeProvider & Pick<ReturnType<typeof composeKnowledgeProvider>, "persistParsed">;
