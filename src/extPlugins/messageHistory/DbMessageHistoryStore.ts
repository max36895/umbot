/**
 * История сообщений в подключённой БД (`IDatabaseAdapter`).
 *
 * Таблица создаётся лениво через `ensureSchema([MESSAGE_HISTORY_TABLE])` при
 * первом обращении: приложения без истории не меняют схему БД. Строки одного
 * разговора выбираются по индексу `[platform, conversationId, at]`; размер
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
import { paginateHistory, sortHistoryMessages } from './pagination';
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
    const messageId = readText(record.messageId);
    const eventType = readText(record.eventType);
    const meta = readMeta(record.payload);
    return {
        id,
        role,
        text: readText(record.text),
        at: Number.isFinite(at) ? at : 0,
        ...(messageId ? { platformMessageId: messageId } : {}),
        ...(eventType ? { eventType } : {}),
        ...(meta ? { meta } : {}),
    };
}

/**
 * Нормализует ответ модели к массиву строк.
 * @param result Результат `Model.where`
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
 * История сообщений поверх DB-адаптера.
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
    #ensured: { adapter: IDatabaseAdapter; promise: Promise<boolean> } | null = null;
    #schemaWarned = false;

    /**
     * @param appContext Контекст приложения с подключённым DB-адаптером
     * @param options Настройки store
     */
    constructor(appContext: AppContext, options: IDbMessageHistoryStoreOptions = {}) {
        this.#appContext = appContext;
        this.#ensureSchema = options.ensureSchema !== false;
    }

    /**
     * Возвращает подключённый адаптер.
     * @returns DB-адаптер
     * @throws BotUnsupportedError Без DB-адаптера
     */
    #adapter(): IDatabaseAdapter {
        const adapter = this.#appContext.database.adapter;
        if (!adapter) {
            throw new BotUnsupportedError(
                'DbMessageHistoryStore требует подключённый DB-адаптер (FileAdapter/MongoAdapter или свой).',
            );
        }
        return adapter;
    }

    /**
     * Готовит таблицу истории один раз на адаптер.
     *
     * Параллельные вызовы ждут один и тот же промис; его отказ уже превращён в
     * `false`, поэтому ожидающие не получают unhandled rejection.
     */
    async #ensure(): Promise<void> {
        const adapter = this.#adapter();
        if (!this.#ensureSchema || !adapter.ensureSchema) {
            return;
        }
        if (this.#ensured?.adapter === adapter) {
            await this.#ensured.promise;
            return;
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
        this.#ensured = { adapter, promise };
        const ok = await promise;
        if (!ok && !this.#schemaWarned) {
            this.#schemaWarned = true;
            this.#appContext.logWarn(
                'DbMessageHistoryStore: ensureSchema не подготовил таблицу MessageHistory — ' +
                    'проверьте права БД или создайте таблицу миграцией (опция ensureSchema: false).',
            );
        }
    }

    /**
     * Идентификатор разговора в пределах лимита колонки.
     *
     * Длинный ключ (несколько id подряд) хэшируется: обрезка дала бы коллизии
     * разных разговоров. Все запросы идут через этот метод, поэтому чтение и
     * запись видят одно значение.
     * @param scope Область истории
     * @returns Ключ длиной не более 250 символов
     */
    #conversationId(scope: IHistoryScope): string {
        const key = scope.conversationKey;
        return key.length <= 250
            ? key
            : getCrypto().createHash('sha256').update(key).digest('hex').slice(0, 250);
    }

    /**
     * Преобразует сообщение в состояние модели.
     * @param scope Область истории
     * @param message Сообщение
     * @returns Состояние строки
     */
    #toState(scope: IHistoryScope, message: IHistoryMessage): IHistoryModelState {
        return {
            id: message.id,
            platform: scope.platform,
            conversationId: this.#conversationId(scope),
            role: message.role,
            text: message.text,
            at: String(message.at).padStart(13, '0'),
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
        await this.#ensure();
        for (const message of messages) {
            const model = new MessageHistoryModel(this.#appContext);
            model.state = this.#toState(scope, message);
            if (!(await model.add())) {
                throw new Error(
                    `DbMessageHistoryStore: не удалось сохранить сообщение ${message.id}`,
                );
            }
        }
    }

    /** @inheritdoc */
    async list(scope: IHistoryScope, options?: IHistoryListOptions): Promise<IHistoryPage> {
        await this.#ensure();
        const model = new MessageHistoryModel(this.#appContext);
        const result = await model.where({
            platform: scope.platform,
            conversationId: this.#conversationId(scope),
        });
        const messages = resultRows(result)
            .map(rowToMessage)
            .filter((message): message is IHistoryMessage => message !== null);
        return paginateHistory(sortHistoryMessages(messages), options);
    }

    /** @inheritdoc */
    async trim(scope: IHistoryScope, policy: IHistoryTrimPolicy): Promise<void> {
        await this.#ensure();
        const model = new MessageHistoryModel(this.#appContext);
        const result = await model.where({
            platform: scope.platform,
            conversationId: this.#conversationId(scope),
        });
        const messages = sortHistoryMessages(
            resultRows(result)
                .map(rowToMessage)
                .filter((message): message is IHistoryMessage => message !== null),
        );
        const cutoff =
            policy.maxAgeMs > 0 ? Date.now() - policy.maxAgeMs : Number.NEGATIVE_INFINITY;
        const alive = messages.filter((message) => message.at >= cutoff);
        const excess = policy.maxMessages > 0 ? Math.max(0, alive.length - policy.maxMessages) : 0;
        const remove = messages
            .filter((message) => message.at < cutoff)
            .concat(alive.slice(0, excess));
        for (const message of remove) {
            await this.#removeRow(scope, message.id);
        }
    }

    /** @inheritdoc */
    async update(scope: IHistoryScope, id: string, patch: IHistoryPatch): Promise<boolean> {
        const data: IQueryData = {};
        if (patch.text !== undefined) {
            data.text = patch.text;
        }
        if (patch.meta !== undefined) {
            data.payload = writeMeta(patch.meta);
        }
        if (Object.keys(data).length === 0) {
            return false;
        }
        await this.#ensure();
        if (!(await this.#rowExists(scope, id))) {
            return false;
        }
        const model = new MessageHistoryModel(this.#appContext);
        model.queryData.query = {
            id,
            platform: scope.platform,
            conversationId: this.#conversationId(scope),
        };
        model.queryData.data = data;
        return this.#adapter().update(model.queryData);
    }

    /** @inheritdoc */
    async delete(scope: IHistoryScope, id: string): Promise<boolean> {
        await this.#ensure();
        if (!(await this.#rowExists(scope, id))) {
            return false;
        }
        return this.#removeRow(scope, id);
    }

    /**
     * Проверяет, что запись существует в области истории.
     * Нужна, потому что адаптеры БД возвращают `update/remove === true` и при
     * отсутствии совпавшей строки; контракт store требует `false`.
     * @param scope Область истории
     * @param id Идентификатор записи
     * @returns true, если строка найдена
     */
    async #rowExists(scope: IHistoryScope, id: string): Promise<boolean> {
        const model = new MessageHistoryModel(this.#appContext);
        const res = await model.where(
            {
                id,
                platform: scope.platform,
                conversationId: this.#conversationId(scope),
            },
            true,
        );
        return res.status === true;
    }

    /**
     * Удаляет строку с проверкой области: чужой tenant не заденет запись
     * даже при совпавшем id.
     * @param scope Область истории
     * @param id Идентификатор записи
     * @returns Результат удаления
     */
    #removeRow(scope: IHistoryScope, id: string): Promise<boolean> {
        const model = new MessageHistoryModel(this.#appContext);
        model.queryData.query = {
            id,
            platform: scope.platform,
            conversationId: this.#conversationId(scope),
        };
        model.queryData.data = null;
        return this.#adapter().remove(model.queryData);
    }

    /** @inheritdoc */
    async clear(scope: IHistoryScope): Promise<void> {
        await this.#ensure();
        const model = new MessageHistoryModel(this.#appContext);
        const result = await model.where({
            platform: scope.platform,
            conversationId: this.#conversationId(scope),
        });
        for (const row of resultRows(result)) {
            const message = rowToMessage(row);
            if (!message) {
                continue;
            }
            await this.#removeRow(scope, message.id);
        }
    }
}
