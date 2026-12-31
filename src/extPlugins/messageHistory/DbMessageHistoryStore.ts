/**
 * История сообщений в подключённой БД (`IDatabaseAdapter`).
 *
 * Таблица создаётся лениво через `ensureSchema([MESSAGE_HISTORY_TABLE])` при
 * первом обращении: приложения без истории не меняют схему БД. Строки одного
 * разговора выбираются по индексу `[platform, scopeId, at]`; размер
 * набора ограничен `trim`, поэтому чтение не зависит от всей таблицы.
 *
 * Для высоких объёмов с отдельным хранилищем реализуйте `IMessageHistoryStore`
 * под Redis/SQL — контракт тот же, но пагинация выполняется на стороне store.
 *
 * @module extPlugins/messageHistory/DbMessageHistoryStore
 * @group Дополнительные плагины
 */
import type { AppContext } from '../../core/AppContext';
import type { IDatabaseAdapter } from '../../core/interfaces/IBot';
import { BotUnsupportedError } from '../../core/utils/errors';
import { isPromise } from '../../utils/isPromise';
import { getCrypto } from '../../utils/lazyModule';
import type { IModelRes, IQueryData } from '../../models';
import { MESSAGE_HISTORY_TABLE, MessageHistoryModel } from './MessageHistoryModel';
import type { IHistoryModelState } from './MessageHistoryModel';
import { historySequence, paginateHistory, sortHistoryMessages } from './pagination';
import type {
    IHistoryListOptions,
    IHistoryMessage,
    IHistoryPage,
    IHistoryPatch,
    IHistoryScope,
    IHistoryTrimPolicy,
    IMessageHistoryStore,
    THistoryRole,
} from './types';

type Registration = AppContext['database'];
type ScopeFilter = Pick<IHistoryModelState, 'platform' | 'scopeId'>;

/**
 * Настройки DB store.
 * @group Дополнительные плагины
 */
export interface IDbMessageHistoryStoreOptions {
    /**
     * Вызывать `ensureSchema` при первом обращении; по умолчанию `true`.
     * `false` — если таблица создаётся миграцией приложения вручную.
     */
    readonly ensureSchema?: boolean;
}

/** Максимум символов JSON-метаданных; длиннее — отбрасываются с пометкой. */
const MAX_META_CHARS = 8192;

/**
 * Читает строковое поле строки БД.
 * @param value Значение из адаптера
 * @returns Строка или `''`
 */
function readText(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number') {
        return String(value);
    }
    return '';
}

/**
 * Проверяет роль сообщения.
 * @param value Значение из БД
 * @returns Роль или `null`
 */
function readRole(value: unknown): THistoryRole | null {
    return value === 'user' || value === 'assistant' || value === 'system' || value === 'tool'
        ? value
        : null;
}

/**
 * Разбирает JSON-метаданные.
 * @param value Строка из БД
 * @returns Объект метаданных или `undefined`
 */
function readMeta(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'string' || value === '') {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(value);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Сериализует метаданные с ограничением размера.
 * @param meta Метаданные
 * @returns JSON-строка
 */
function writeMeta(meta: Readonly<Record<string, unknown>> | undefined): string {
    if (!meta) {
        return '';
    }
    try {
        const json = JSON.stringify(meta);
        if (json.length > MAX_META_CHARS) {
            return JSON.stringify({ truncated: true });
        }
        return json;
    } catch {
        // Круговые ссылки/несериализуемые значения не должны ломать запись истории.
        return JSON.stringify({ invalid: true });
    }
}

/**
 * Приводит строку БД к сообщению истории.
 * @param row Строка из адаптера
 * @returns Сообщение или `null`, если запись некорректна
 */
function rowToMessage(row: unknown): IHistoryMessage | null {
    if (row === null || typeof row !== 'object') {
        return null;
    }
    const record = row as Record<string, unknown>;
    const id = readText(record.id);
    const role = readRole(record.role);
    if (!id || !role) {
        return null;
    }
    const at = Number(record.at);
    const sequence = historySequence(Number(record.sequence));
    const messageId = readText(record.messageId);
    const eventType = readText(record.eventType);
    const meta = readMeta(record.payload);
    return {
        id,
        role,
        text: readText(record.text),
        at: Number.isFinite(at) ? at : 0,
        ...(sequence > 0 ? { sequence } : {}),
        ...(messageId ? { platformMessageId: messageId } : {}),
        ...(eventType ? { eventType } : {}),
        ...(meta ? { meta } : {}),
    };
}

/**
 * Нормализует ответ модели к массиву строк.
 * @param result Результат выборки адаптера
 * @returns Строки записей
 */
function resultRows(result: IModelRes): unknown[] {
    if (!result.status) {
        return [];
    }
    const data = result.data;
    if (Array.isArray(data)) {
        return data;
    }
    return data !== null && data !== undefined ? [data] : [];
}

/**
 * История сообщений поверх DB-адаптера. Если во время операции БД заменили,
 * хранилище отклоняет продолжение операции в другой базе.
 *
 * @example
 * ```ts
 * const store = new DbMessageHistoryStore(appContext);
 * const history = createMessageHistory({ store });
 * ```
 *
 * @group Дополнительные плагины
 */
export class DbMessageHistoryStore implements IMessageHistoryStore {
    readonly #appContext: AppContext;
    readonly #ensureSchema: boolean;
    readonly #registrations = new WeakMap<IHistoryScope, Registration>();
    #ensured: { db: Registration; promise: Promise<boolean> } | null = null;
    #schemaWarned = false;

    /**
     * @param appContext Контекст приложения с подключённым DB-адаптером
     * @param options Настройки store
     */
    constructor(appContext: AppContext, options: IDbMessageHistoryStoreOptions = {}) {
        this.#appContext = appContext;
        this.#ensureSchema = options.ensureSchema !== false;
    }

    /** @internal Фиксирует БД до постановки операции в очередь разговора. */
    bindScope(scope: IHistoryScope): void {
        this.#registrations.set(scope, this.#appContext.database);
    }

    #assertCurrent(db: Registration): void {
        if (db !== this.#appContext.database) {
            throw new BotUnsupportedError('БД сменилась во время операции с историей сообщений.');
        }
    }

    /** Проверяем регистрацию перед каждой операцией драйвера, в том числе после await. */
    #adapter(db: Registration): IDatabaseAdapter {
        this.#assertCurrent(db);
        const adapter = db.adapter;
        if (!adapter) {
            throw new BotUnsupportedError(
                'DbMessageHistoryStore требует подключённый DB-адаптер (FileAdapter/MongoAdapter или свой).',
            );
        }
        return adapter;
    }

    /**
     * Готовит таблицу истории один раз на регистрацию адаптера.
     *
     * Параллельные вызовы ждут один и тот же промис; его отказ уже превращён в
     * `false`, поэтому ожидающие не получают unhandled rejection.
     * @param scope Область истории
     * @returns Регистрация БД, в которой началась операция
     */
    async #ensure(scope: IHistoryScope): Promise<Registration> {
        const db = this.#registrations.get(scope) ?? this.#appContext.database;
        const adapter = this.#adapter(db);
        if (!this.#ensureSchema || !adapter.ensureSchema) {
            return db;
        }
        if (this.#ensured?.db === db) {
            await this.#ensured.promise;
            return db;
        }
        const ensure = adapter.ensureSchema;
        const promise = (async (): Promise<boolean> => {
            try {
                const prepared = ensure.call(adapter, [MESSAGE_HISTORY_TABLE]);
                return isPromise(prepared) ? await prepared : prepared;
            } catch (error) {
                this.#appContext.logError(
                    'DbMessageHistoryStore: не удалось подготовить таблицу MessageHistory.',
                    { error },
                );
                return false;
            }
        })();
        this.#ensured = { db, promise };
        const ok = await promise;
        if (!ok) {
            // Неудачная подготовка не кэшируется: следующий запрос повторит попытку,
            // а параллельные ожидающие уже получили тот же результат.
            if (this.#ensured?.promise === promise) {
                this.#ensured = null;
            }
            if (!this.#schemaWarned) {
                this.#schemaWarned = true;
                this.#appContext.logWarn(
                    'DbMessageHistoryStore: ensureSchema не подготовил таблицу MessageHistory — ' +
                        'проверьте права БД или создайте таблицу миграцией (опция ensureSchema: false).',
                );
            }
        }
        return db;
    }

    /**
     * Кодирует каждый ключ единообразно: значение ключа не бывает готовым id БД.
     * UTF-16LE сохраняет кодовые единицы строки без замены непарных суррогатов.
     * @param scope Область истории
     * @returns Фиксированный фильтр для всех запросов одной операции
     */
    #scopeFilter(scope: IHistoryScope): ScopeFilter {
        return {
            platform: scope.platform,
            scopeId: getCrypto()
                .createHash('sha256')
                .update(scope.conversationKey, 'utf16le')
                .digest('hex'),
        };
    }

    /**
     * Преобразует сообщение в состояние модели.
     * @param scope Область истории
     * @param message Сообщение
     * @returns Состояние строки
     */
    #toState(scope: ScopeFilter, message: IHistoryMessage): IHistoryModelState {
        return {
            id: message.id,
            ...scope,
            role: message.role,
            text: message.text,
            at: String(message.at).padStart(13, '0'),
            sequence: String(historySequence(message.sequence)),
            eventType: (message.eventType ?? '').slice(0, 32),
            messageId:
                message.platformMessageId === undefined ? '' : String(message.platformMessageId),
            payload: writeMeta(message.meta),
        };
    }

    /** @inheritdoc */
    async append(scope: IHistoryScope, messages: readonly IHistoryMessage[]): Promise<void> {
        if (messages.length === 0) {
            return;
        }
        const filter = this.#scopeFilter(scope);
        const db = await this.#ensure(scope);
        for (const message of messages) {
            const model = new MessageHistoryModel(this.#appContext);
            model.queryData.data = this.#toState(filter, message);
            if (!(await this.#adapter(db).insert(model.queryData))) {
                throw new Error(
                    `DbMessageHistoryStore: не удалось сохранить сообщение ${message.id}`,
                );
            }
        }
    }

    /** @inheritdoc */
    async list(scope: IHistoryScope, options?: IHistoryListOptions): Promise<IHistoryPage> {
        const filter = this.#scopeFilter(scope);
        const db = await this.#ensure(scope);
        const result = await this.#select(db, filter);
        return paginateHistory(this.#messages(result), options);
    }

    #messages(result: IModelRes): IHistoryMessage[] {
        return sortHistoryMessages(
            resultRows(result)
                .map(rowToMessage)
                .filter((message): message is IHistoryMessage => message !== null),
        );
    }

    /** @inheritdoc */
    async trim(scope: IHistoryScope, policy: IHistoryTrimPolicy): Promise<void> {
        const filter = this.#scopeFilter(scope);
        const db = await this.#ensure(scope);
        const messages = this.#messages(await this.#select(db, filter));
        const cutoff =
            policy.maxAgeMs > 0 ? Date.now() - policy.maxAgeMs : Number.NEGATIVE_INFINITY;
        const alive = messages.filter((message) => message.at >= cutoff);
        const excess = policy.maxMessages > 0 ? Math.max(0, alive.length - policy.maxMessages) : 0;
        const remove = messages
            .filter((message) => message.at < cutoff)
            .concat(alive.slice(0, excess));
        for (const message of remove) {
            await this.#removeRow(db, filter, message.id);
        }
    }

    /** @inheritdoc */
    async update(scope: IHistoryScope, id: string, patch: IHistoryPatch): Promise<boolean> {
        const filter = this.#scopeFilter(scope);
        const db = await this.#ensure(scope);
        const data: IQueryData = {};
        if (patch.text !== undefined) {
            data.text = patch.text;
        }
        if (patch.meta !== undefined) {
            data.payload = writeMeta(patch.meta);
        }
        const existing = await this.#select(db, filter, id);
        if (!existing.status || Object.keys(data).length === 0) {
            return existing.status;
        }
        const model = new MessageHistoryModel(this.#appContext);
        model.queryData.query = { ...filter, id };
        model.queryData.data = data;
        return this.#adapter(db).update(model.queryData);
    }

    /** @inheritdoc */
    async delete(scope: IHistoryScope, id: string): Promise<boolean> {
        const filter = this.#scopeFilter(scope);
        const db = await this.#ensure(scope);
        const existing = await this.#select(db, filter, id);
        if (!existing.status) {
            return false;
        }
        return this.#removeRow(db, filter, id);
    }

    /**
     * Читает разговор или одну запись. Перед update/remove проверяем существование,
     * поскольку адаптер может вернуть true даже при отсутствии совпавшей строки.
     * @param db Регистрация БД в начале операции
     * @param scope Область истории
     * @param id Идентификатор записи для точечного поиска
     * @returns Результат чтения из исходной БД
     */
    async #select(db: Registration, scope: ScopeFilter, id?: string): Promise<IModelRes> {
        const model = new MessageHistoryModel(this.#appContext);
        const where: IQueryData = { ...scope };
        if (id !== undefined) {
            where.id = id;
        }
        const result = await this.#adapter(db).select(model.queryData, where, id !== undefined);
        this.#assertCurrent(db);
        return result;
    }

    /**
     * Удаляет строку с проверкой области: чужой tenant не заденет запись
     * даже при совпавшем id.
     * @param db Регистрация БД в начале операции
     * @param scope Область истории
     * @param id Идентификатор записи
     * @returns Результат удаления
     */
    #removeRow(db: Registration, scope: ScopeFilter, id: string): Promise<boolean> {
        const model = new MessageHistoryModel(this.#appContext);
        model.queryData.query = { ...scope, id };
        model.queryData.data = null;
        return this.#adapter(db).remove(model.queryData);
    }

    /** @inheritdoc */
    async clear(scope: IHistoryScope): Promise<void> {
        const filter = this.#scopeFilter(scope);
        const db = await this.#ensure(scope);
        const result = await this.#select(db, filter);
        for (const row of resultRows(result)) {
            const message = rowToMessage(row);
            if (!message) {
                continue;
            }
            await this.#removeRow(db, filter, message.id);
        }
    }
}
