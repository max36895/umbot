/**
 * История сообщений: плагин `createMessageHistory`, in-memory и DB store.
 * @module extPlugins/messageHistory
 * @group Дополнительные плагины
 */
export { createMessageHistory } from './MessageHistory';
export { MemoryMessageHistoryStore } from './MemoryMessageHistoryStore';
export type { IMemoryMessageHistoryStoreOptions } from './MemoryMessageHistoryStore';
export { DbMessageHistoryStore } from './DbMessageHistoryStore';
export type { IDbMessageHistoryStoreOptions } from './DbMessageHistoryStore';
export { MESSAGE_HISTORY_TABLE } from './MessageHistoryModel';
export type {
    IHistoryAppend,
    IHistoryListOptions,
    IHistoryMessage,
    IHistoryPage,
    IHistoryPatch,
    IHistoryRecordOptions,
    IHistoryScope,
    IHistoryTrimPolicy,
    IMessageHistory,
    IMessageHistoryOptions,
    IMessageHistoryStore,
    THistoryRole,
    THistoryTarget,
} from './types';
