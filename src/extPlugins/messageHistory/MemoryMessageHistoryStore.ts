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
    readonly #platforms = new Map<string, Map<string, IHistoryMessage[]>>();
    readonly #maxConversations: number;

    /**
     * @param options Предел числа разговоров на платформу
     */
    constructor(options: IMemoryMessageHistoryStoreOptions = {}) {
        const configured = options.maxConversations;
        this.#maxConversations =
            typeof configured === 'number' && configured > 0
                ? Math.floor(configured)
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
            platform = new Map();
            this.#platforms.set(scope.platform, platform);
        }
        let bucket = platform.get(scope.conversationKey);
        if (bucket) {
            // Перемещение в конец Map — O(1) без обхода: так LRU не зависит
            // от числа разговоров.
            platform.delete(scope.conversationKey);
            platform.set(scope.conversationKey, bucket);
            return bucket;
        }
        bucket = [];
        platform.set(scope.conversationKey, bucket);
        if (platform.size > this.#maxConversations) {
            const oldest = platform.keys().next();
            if (!oldest.done) {
                platform.delete(oldest.value);
            }
        }
        return bucket;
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
        const platform = this.#platforms.get(scope.platform);
        const bucket = platform?.get(scope.conversationKey);
        if (!bucket || !platform) {
            return undefined;
        }
        platform.delete(scope.conversationKey);
        platform.set(scope.conversationKey, bucket);
        return bucket;
    }

    /** @inheritdoc */
    append(scope: IHistoryScope, messages: readonly IHistoryMessage[]): void {
        if (messages.length === 0) {
            return;
        }
        const bucket = this.#touch(scope);
        for (const message of messages) {
            insertMessage(bucket, message);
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
        return paginateHistory(bucket, options);
    }

    /** @inheritdoc */
    trim(scope: IHistoryScope, policy: IHistoryTrimPolicy): void {
        const bucket = this.#peek(scope);
        if (!bucket) {
            return;
        }
        const cutoff =
            policy.maxAgeMs > 0 ? Date.now() - policy.maxAgeMs : Number.NEGATIVE_INFINITY;
        const kept = bucket.filter((message) => message.at >= cutoff);
        const limited = policy.maxMessages > 0 ? kept.slice(-policy.maxMessages) : kept;
        if (limited.length === 0) {
            this.#platforms.get(scope.platform)?.delete(scope.conversationKey);
            return;
        }
        bucket.length = 0;
        bucket.push(...limited);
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
