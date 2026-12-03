import type { composeKnowledgeProvider, SqliteKnowledgeProvider } from "@ludens/cognitive-resources/knowledge/sqlite/provider";

export type KnowledgeWorkerProvider = SqliteKnowledgeProvider & Pick<ReturnType<typeof composeKnowledgeProvider>, "persistParsed">;
