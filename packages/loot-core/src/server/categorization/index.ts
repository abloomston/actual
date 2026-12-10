export {
  createEmbeddingLlmJudgePlugin,
  DEFAULT_NEAREST_TRANSACTIONS_PER_CATEGORY,
  type EmbeddingLlmJudgePlugin,
  type EmbeddingLlmJudgePluginOptions,
} from './embedding-llm-judge';
export {
  createEmbeddingPlugin,
  DEFAULT_OPENROUTER_EMBEDDING_MODEL,
  deserializeTransaction,
  EMBEDDING_VERSION,
  getTransactionEmbeddingContentHash,
  serializeTransactionForEmbedding,
  type CategorizationCategory,
  type EmbeddingCategorizationPlugin,
  type EmbeddingCategorizationPluginOptions,
  type EmbeddingMatch,
  type EmbeddingMetadata,
  type EmbeddingVectorStore,
  type EmbeddingVectorStoreItem,
  type EmbeddingVectorStoreResult,
  type EmbeddingVectorStoreStats,
} from './embedding';
export {
  getEmbeddingVectorSpace,
  rebuildEmbeddingIndex,
  type EmbeddingIndexRebuild,
  type RebuildEmbeddingIndexOptions,
} from './embedding-reindex';
export {
  buildLlmJudgeMessages,
  createLlmJudgePlugin,
  DEFAULT_LLM_JUDGE_MAX_TOKENS,
  DEFAULT_LLM_JUDGE_MODEL,
  type LlmJudgeCategoriesSource,
  type LlmJudgePlugin,
  type LlmJudgePluginOptions,
  type LlmJudgeReference,
  type LlmJudgeResult,
} from './llm-judge';
export {
  createVectraEmbeddingVectorStore,
  DEFAULT_EMBEDDING_INDEX_PATH,
  type VectraEmbeddingVectorStoreOptions,
} from './vector-store-vectra';
export {
  createOpenRouterBasePlugin,
  OPENROUTER_ZDR_PROVIDER_PREFERENCES,
  type OpenRouterChatRequest,
  type OpenRouterChatResponse,
  type OpenRouterChatTransport,
  type OpenRouterEmbeddingRequest,
  type OpenRouterEmbeddingResponse,
  type OpenRouterEmbeddingTransport,
  type OpenRouterBasePluginOptions,
  type OpenRouterPlugin,
  type OpenRouterZdrProviderPreferences,
} from './openrouter-protocol';
export { createOpenRouterPlugin } from './openrouter';
export type { OpenRouterPluginOptions } from './openrouter';
export {
  createOpenRouterLogger,
  DEFAULT_OPENROUTER_LOG_FILE,
  DEFAULT_OPENROUTER_LOG_MAX_BYTES,
  OPENROUTER_LOG_CONTENT_ENV_VAR,
  OPENROUTER_LOG_FILE_ENV_VAR,
  resolveOpenRouterLogFile,
  type OpenRouterCallLog,
  type OpenRouterLogEntry,
  type OpenRouterLogFields,
  type OpenRouterLogKind,
  type OpenRouterLogLevel,
  type OpenRouterLogger,
  type OpenRouterLoggerOptions,
} from './openrouter-log';
export { describeError } from './describe-error';
