/**
 * Дополнительные (ext) плагины umbot: необязательные возможности поверх
 * публичного API, которые не входят в ядро и не подключаются автоматически.
 *
 * Импорт `umbot/extPlugins` не добавляет их в Bot: каждый плагин включается
 * явно через `bot.use(...)`.
 *
 * @module extPlugins
 * @packageDocumentation
 */
export {
    createMessageHistory,
    DbMessageHistoryStore,
    MemoryMessageHistoryStore,
    MESSAGE_HISTORY_TABLE,
} from './messageHistory';
export { createLlmConnector, LlmError } from './llm';
export type {
    ILlmBudgetOptions,
    ILlmCompleteOptions,
    ILlmConnector,
    ILlmConnectorOptions,
    ILlmMessage,
    ILlmProvider,
    ILlmRequest,
    ILlmResponse,
    ILlmRetryOptions,
    ILlmTool,
    ILlmToolCall,
    ILlmToolContext,
    ILlmToolDefinition,
    ILlmUsage,
    TLlmErrorKind,
    TLlmRole,
} from './llm';
export type {
    IDbMessageHistoryStoreOptions,
    IHistoryAppend,
    IHistoryListOptions,
    IHistoryMessage,
    IHistoryPage,
    IHistoryPatch,
    IHistoryRecordOptions,
    IHistoryScope,
    IHistoryTrimPolicy,
    IMemoryMessageHistoryStoreOptions,
    IMessageHistory,
    IMessageHistoryOptions,
    IMessageHistoryStore,
    THistoryRole,
    THistoryTarget,
} from './messageHistory';
