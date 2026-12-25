/**
 * Публичная точка входа `umbot/extPlugins`: дополнительные плагины, которые не
 * входят в ядро и подключаются явно.
 *
 * ## Что входит
 * - **История сообщений** — `createMessageHistory`, `MemoryMessageHistoryStore`,
 *   `DbMessageHistoryStore`: запись входящих/исходящих, пагинация, retention и
 *   сменное хранилище.
 * - **LLM-коннектор** — `createLlmConnector`: контекст из истории, tools, бюджет,
 *   отмена и повторы; провайдер реализует один метод `complete`.
 *
 * ## Границы
 * Импорт этого модуля не меняет поведение `Bot`: ни один плагин не активен без
 * `bot.use(...)`. Ядро не зависит от `extPlugins`; плагины используют только
 * публичный API (`bot.onTurn`, модели БД, типы контроллера).
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { createMessageHistory } from 'umbot/extPlugins';
 *
 * const history = createMessageHistory({ maxMessages: 50 });
 * const bot = new Bot().use(history.plugin);
 * ```
 *
 * @author Maxim-M <maximco36895@yandex.ru>
 * @packageDocumentation
 * @module extPlugins
 */
export {
    createMessageHistory,
    DbMessageHistoryStore,
    MemoryMessageHistoryStore,
    MESSAGE_HISTORY_TABLE,
} from './extPlugins/index';
export { createLlmConnector, LlmError } from './extPlugins/index';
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
} from './extPlugins/index';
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
} from './extPlugins/index';
