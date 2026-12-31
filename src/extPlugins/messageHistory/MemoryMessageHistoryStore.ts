/**
 * История сообщений в памяти процесса — для тестов, разработки и небольших
 * single-process ботов. Данные теряются при перезапуске и не разделяются
 * между репликами.
 *
 * Память ограничена числом разговоров на платформу (`maxConversations`, LRU)
 * и политикой `trim` (количество и возраст сообщений). Таймеров нет: политика
 * применяется на `trim`, возраст дополнительно фильтруется при чтении в
 * `MessageHistory`.
 *
 * @module extPlugins/messageHistory/MemoryMessageHistoryStore
 * @group Дополнительные плагины
 */
import { MemorySessionStorage } from '../../core/utils/MemorySessionStorage';
import { getCrypto } from '../../utils/lazyModule';
import { compareHistoryMessages, paginateHistory } from './pagination';
import type {
    IHistoryListOptions,
    IHistoryMessage,
    IHistoryPage,
    IHistoryPatch,
    IHistoryScope,
    IHistoryTrimPolicy,
    IMessageHistoryStore,
} from './types';

/**
 * Настройки in-memory store.
 * @group Дополнительные плагины
 */
export interface IMemoryMessageHistoryStoreOptions {
    /** Максимум разговоров на платформу (LRU); по умолчанию 1000. */
    readonly maxConversations?: number;
}

/** Максимум разговоров по умолчанию на одну платформу. */
const DEFAULT_MAX_CONVERSATIONS = 1000;

/**
 * Вставка сообщения в отсортированный массив без полной пересборки:
 * обычный путь append (время растёт) — `push`, редкий — бинарный поиск.
 * @param bucket Сообщения разговора
 * @param message Новое сообщение
 */
function insertMessage(bucket: IHistoryMessage[], message: IHistoryMessage): void {
    const last = bucket[bucket.length - 1];
    if (!last || compareHistoryMessages(last, message) <= 0) {
        bucket.push(message);
        return;
    }
    let low = 0;
    let high = bucket.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        const current = bucket[mid];
        if (current && compareHistoryMessages(current, message) <= 0) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    bucket.splice(low, 0, message);
}

/**
 * Хранилище истории в памяти с LRU по разговорам.
 *
 * @example
 * ```ts
 * const store = new MemoryMessageHistoryStore({ maxConversations: 500 });
 * const history = createMessageHistory({ store });
 * ```
 *
 * @group Дополнительные плагины
 */
export class MemoryMessageHistoryStore implements IMessageHistoryStore {
    readonly #platforms = new Map<string, MemorySessionStorage<IHistoryMessage[]>>();
    readonly #maxConversations: number;
    readonly #cursors = new WeakMap<IHistoryMessage, string>();
    readonly #cursorPrefix = getCrypto().randomUUID() + ':';
    #cursorSequence = 0;
    readonly #cursorOf = (message: IHistoryMessage): string =>
        this.#cursors.get(message) ?? message.id;

    /**
     * @param options Предел числа разговоров на платформу
     */
    constructor(options: IMemoryMessageHistoryStoreOptions = {}) {
        const configured = options.maxConversations;
        this.#maxConversations =
            typeof configured === 'number' && configured > 0
                ? configured
                : DEFAULT_MAX_CONVERSATIONS;
    }

    /**
     * Возвращает разговор и обновляет LRU-позицию.
     * @param scope Область истории
     * @returns Массив сообщений разговора
     */
    #touch(scope: IHistoryScope): IHistoryMessage[] {
        let platform = this.#platforms.get(scope.platform);
        if (!platform) {
            platform = new MemorySessionStorage({ maxSize: this.#maxConversations, ttl: 0 });
            this.#platforms.set(scope.platform, platform);
        }
        const bucket = platform.touch(scope.conversationKey);
        if (bucket) {
            return bucket;
        }
        const messages: IHistoryMessage[] = [];
        platform.set(scope.conversationKey, messages);
        return messages;
    }

    /**
     * Находит разговор без обновления LRU.
     * @param scope Область истории
     * @returns Сообщения или `undefined`
     */
    #peek(scope: IHistoryScope): IHistoryMessage[] | undefined {
        return this.#platforms.get(scope.platform)?.get(scope.conversationKey);
    }

    /**
     * Находит существующий разговор и обновляет его LRU-позицию.
     * Новый разговор не создаётся: чтение пустой области не должно вытеснять
     * реальные разговоры.
     * @param scope Область истории
     * @returns Сообщения или `undefined`
     */
    #touchExisting(scope: IHistoryScope): IHistoryMessage[] | undefined {
        return this.#platforms.get(scope.platform)?.touch(scope.conversationKey);
    }

    /** @inheritdoc */
    append(scope: IHistoryScope, messages: readonly IHistoryMessage[]): void {
        if (messages.length === 0) {
            return;
        }
        const bucket = this.#touch(scope);
        for (const message of messages) {
            const entry = { ...message };
            this.#cursors.set(entry, this.#cursorPrefix + ++this.#cursorSequence);
            insertMessage(bucket, entry);
        }
    }

    /** @inheritdoc */
    async list(scope: IHistoryScope, options?: IHistoryListOptions): Promise<IHistoryPage> {
        // Чтение — обращение к разговору: LRU не должен вытеснять его только
        // потому, что за последнее время в него не писали.
        const bucket = this.#touchExisting(scope);
        if (!bucket) {
            return { messages: [], hasMore: false, nextBefore: null };
        }
        return paginateHistory(bucket, options, this.#cursorOf);
    }

    /** @inheritdoc */
    trim(scope: IHistoryScope, policy: IHistoryTrimPolicy): void {
        const bucket = this.#peek(scope);
        if (!bucket) {
            return;
        }
        // Массив отсортирован по времени: обе границы отсекают только префикс.
        const limit = Math.trunc(policy.maxMessages);
        let start = limit > 0 ? Math.max(0, bucket.length - limit) : 0;
        if (policy.maxAgeMs > 0) {
            const cutoff = Date.now() - policy.maxAgeMs;
            if (start < bucket.length && bucket[start]!.at < cutoff) {
                let end = bucket.length;
                while (start < end) {
                    const mid = start + Math.floor((end - start) / 2);
                    if (bucket[mid]!.at < cutoff) {
                        start = mid + 1;
                    } else {
                        end = mid;
                    }
                }
            }
        }
        if (start === bucket.length) {
            this.#platforms.get(scope.platform)?.delete(scope.conversationKey);
        } else if (start > 0) {
            bucket.copyWithin(0, start);
            bucket.length -= start;
        }
    }

    /** @inheritdoc */
    update(scope: IHistoryScope, id: string, patch: IHistoryPatch): boolean {
        const bucket = this.#touchExisting(scope);
        if (!bucket) {
            return false;
        }
        const index = bucket.findIndex((message) => message.id === id);
        const current = index >= 0 ? bucket[index] : undefined;
        if (!current) {
            return false;
        }
        const next: IHistoryMessage = {
            ...current,
            ...(patch.text !== undefined ? { text: patch.text } : {}),
            ...(patch.meta !== undefined ? { meta: patch.meta } : {}),
        };
        this.#cursors.set(next, this.#cursorOf(current));
        bucket[index] = next;
        return true;
    }

    /** @inheritdoc */
    delete(scope: IHistoryScope, id: string): boolean {
        const bucket = this.#peek(scope);
        if (!bucket) {
            return false;
        }
        const index = bucket.findIndex((message) => message.id === id);
        if (index < 0) {
            return false;
        }
        bucket.splice(index, 1);
        if (bucket.length === 0) {
            this.#platforms.get(scope.platform)?.delete(scope.conversationKey);
        }
        return true;
    }

    /** @inheritdoc */
    clear(scope: IHistoryScope): void {
        this.#platforms.get(scope.platform)?.delete(scope.conversationKey);
    }
}
