/**
 * Values shared by the Knowledge composition provider and its SQLite backend.
 * Provider identity must agree at both layers; a caller that overrides it
 * passes the same value through the provider to the backend.
 */

export const DEFAULT_KNOWLEDGE_PROVIDER_ID = "knowledge:sqlite";
