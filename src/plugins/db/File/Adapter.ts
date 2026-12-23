import { resolve } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { defaultSaveFileData, saveJsonFile } from '../../../core/AppContext';
import { Base } from '../Base/Base';
import type { IDbTableSchema } from '../../../models/db/schema';
import { AppContext } from '../../../core/AppContext';
import { IDatabaseInfo } from '../../../core/interfaces/IBot';
import { IQuery, IQueryData } from '../../../models/db/QueryData';
import { IModelRes } from '../../../models/interface/IModel';
import { Text } from '../../../utils/standard/Text';
import { freadSync, getFileInfoSync } from '../../../utils/standard/util';

/**
 * Тип для данных, которые хранятся в файловой базе данных
 */
export type TFileData = Record<string, Record<string, unknown>>;

/**
 * Интерфейс для хранения информации о файле
 *
 * @interface IDBFileInfo
 */
export interface IDBFileInfo {
    /**
     * Содержимое таблицы: объект «ключ строки → запись». Строка JSON парсится до записи в кэш.
     */
    data?: TFileData;

    /**
     * Версия файла.
     * Используется время последнего изменения файла в миллисекундах
     */
    version: number;
    /**
     * Идентификатор тайм-аута для отложенного (lazy) сохранения (срабатывает не чаще 1 раза в 500 мс)
     */
    timeOutId?: ReturnType<typeof setTimeout> | null;
    /**
     * Дополнительный таймер внешнего кэша. Адаптер отменяет его при сохранении или сбросе таблицы.
     */
    forceTimeOutId?: ReturnType<typeof setTimeout> | null;
    /**
     * Определяет было ли произведено чтение файла или нет
     */
    isFileRead: boolean;
}

/**
 * Интерфейс для хранения всех данных из файловой базы данных
 */
export interface IFileDbInfo extends IDatabaseInfo {
    [tableName: string]: IDBFileInfo | undefined;
}

/**
 * Тип для кэширования данных из файлов
 * Ключ — имя таблицы (оно же имя файла `<tableName>.json`), значение — информация о таблице
 */
export type IDBFileData = { [key: string]: IDBFileInfo | undefined };

// Отложенное сохранение: через 500 мс после первой записи в окне, не чаще 1 раза в 500 мс
const LAZY_DELAY_SAVE_TIME = 500;
// Порог детекции внешних изменений файла (multi-process доступ): перекрывает
// гранулярность mtime файловой системы и запись «своих» таблиц в момент
// инициализации приложения — без него warn ложно срабатывал на файлы,
// созданные за секунды до запуска адаптера.
const EXTERNAL_CHANGE_GRACE_MS = 5000;

const SAVE_CHUNK_ROWS = 500;
const MEDIA_TABLES = new Set(['ImageTokens', 'SoundTokens']);

interface PendingWrite {
    data: TFileData;
    queued: boolean;
    done: Promise<boolean>;
}

// При смене адаптера в одном контексте следующий владелец видит ещё не записанные строки.
const writesByContext = new WeakMap<AppContext, Map<string, PendingWrite>>();

type TablePolicy = NonNullable<IDbTableSchema['ttl']> | null;

/** Запросы встроенного кэша медиа, которые не передают приложению строки FileAdapter. */
export const fileMediaQueries = new WeakSet<object>();

/**
 * Адаптер для файловой базы данных для быстрого старта и небольших приложений.
 *
 * Ограничения:
 * - один процесс и без блокировок: параллельный доступ к тем же json-файлам
 *   (PM2 cluster, несколько реплик) приводит к тихой потере записей — используйте MongoAdapter;
 * - таблица целиком загружается в память: при размере файла больше 270 МБ пишется
 *   предупреждение, больше 360 МБ — ошибка, около 400 МБ приложение может упасть;
 * - первая запись ставит сохранение в очередь через 500 мс. Следующие записи не сдвигают срок;
 *   close() запускает сохранение без ожидания таймера;
 * - TTL из ensureSchema применяется при чтении и вставке.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { FileAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot().use(new FileAdapter());
 * ```
 *
 * @group Адаптеры баз данных
 */
export class FileAdapter extends Base<IFileDbInfo> {
    /**
     * Формат базы данных
     */
    dbFormat: string = 'file';
    /**
     * Для локального сохранения, на случай если AppContext не доступен
     * @private
     */
    #cachedFileData: IDBFileData = {};

    #directory: string | undefined;

    #mediaIndexes = new WeakMap<TFileData, Map<string, Map<string, IQueryData>>>();
    #ownedTables = new WeakMap<IDBFileInfo, TFileData>();
    #sharedTables = new WeakSet<TFileData>();
    #sharedRows = new WeakSet<IQueryData>();
    #rowExposure = new WeakMap<TFileData, number>();
    // Ключ существует только для проверенной таблицы. null означает отсутствие TTL.
    readonly #tablePolicies = new Map<string, TablePolicy>();

    /**
     * Время старта адаптера (init). Используется для детекции внешних изменений
     * json-файлов: mtime новее этого значения при первом чтении таблицы означает,
     * что файл пишет другой процесс (см. getFileData). 0 — init ещё не вызван.
     * @private
     */
    #adapterStartedAtMs = 0;

    constructor() {
        super();
    }

    /**
     * Инициализация адаптера: запоминает время старта для детекции
     * многопроцессного доступа к одним и тем же файлам БД.
     * @param appContext Контекст приложения
     */
    init(appContext: AppContext): void {
        if (appContext.database.adapter === this) {
            return;
        }
        super.init(appContext);
        this.#adapterStartedAtMs = Date.now();
        this.#directory = undefined;
        this.#tablePolicies.clear();
    }

    /**
     * Подключение к файловой БД с side-effect: предзагрузка таблиц
     * UsersData/SoundTokens/ImageTokens (override), чтобы избежать
     * одновременного чтения одного файла под нагрузкой.
     * @returns true, если имена встроенных таблиц прошли проверку
     */
    connect(): Promise<boolean> | boolean {
        for (const name of ['UsersData', 'SoundTokens', 'ImageTokens']) {
            if (this.#tablePolicy(name) === undefined) {
                return false;
            }
            this.#readTable(name);
        }
        return true;
    }

    /**
     * Проверяет имена и применяет TTL только для переданных таблиц.
     * При ошибке сохраняет предыдущие настройки всего набора.
     * @param tables Описание таблиц из DB_TABLES_SCHEMA и appConfig.dbTables
     * @returns false, если хотя бы одно имя таблицы недопустимо
     */
    public ensureSchema(tables: readonly IDbTableSchema[]): boolean {
        const policies = new Map<string, TablePolicy>();
        for (const { tableName, ttl } of tables) {
            if (!this.#tablePolicies.has(tableName) && !this.#isSafeTableName(tableName)) {
                return false;
            }
            policies.set(tableName, ttl ? { field: ttl.field, seconds: ttl.seconds } : null);
        }
        for (const [name, policy] of policies) {
            this.#tablePolicies.set(name, policy);
        }
        return true;
    }

    /**
     * Сохранение данных в кэш (в памяти)
     * @param tableName Имя таблицы
     * @param data Сохраняемые данные
     */
    setCachedFileData(tableName: string, data: IDBFileInfo | undefined): void {
        if (this.#tablePolicy(tableName) === undefined) {
            throw new TypeError('Недопустимое имя таблицы');
        }
        const tables = this.databaseInfo ?? this.#cachedFileData;
        const previous = Object.hasOwn(tables, tableName) ? tables[tableName] : undefined;
        if (!data) {
            if (previous) {
                this.#clearTimers(previous);
            }
            delete tables[tableName];
            if (this.#tablePolicies.get(tableName) === null) {
                this.#tablePolicies.delete(tableName);
            }
            return;
        }
        // Таймеры относятся к таблице и должны пережить замену её содержимого.
        if (previous && previous !== data) {
            for (const key of ['timeOutId', 'forceTimeOutId'] as const) {
                const timer = previous[key];
                if (timer === undefined) {
                    continue;
                }
                if (data[key] === undefined) {
                    data[key] = timer;
                } else if (timer && data[key] !== timer) {
                    clearTimeout(timer);
                }
            }
        }
        tables[tableName] = data;
    }

    /**
     * Получение данных из кэша (в памяти)
     * @param tableName Имя таблицы
     */
    getCachedFileData(tableName: string): IDBFileInfo {
        if (this.#tablePolicy(tableName) === undefined) {
            throw new TypeError('Недопустимое имя таблицы');
        }
        return this.#cache(tableName);
    }

    /** Внутренние операции уже проверили имя. Переопределённый метод получает тот же вызов. */
    #cacheForTable(tableName: string): IDBFileInfo {
        return this.getCachedFileData === FileAdapter.prototype.getCachedFileData
            ? this.#cache(tableName)
            : this.getCachedFileData(tableName);
    }

    #cache(tableName: string): IDBFileInfo {
        const tables = this.databaseInfo ?? this.#cachedFileData;
        const cached = Object.hasOwn(tables, tableName) ? tables[tableName] : undefined;
        if (cached) {
            return cached;
        }
        const created = this.#createCache({}, 0, false);
        tables[tableName] = created;
        return created;
    }

    #createCache(initialRows: TFileData, version: number, isFileRead: boolean): IDBFileInfo {
        let rows = initialRows;
        const owned = this.#ownedTables;
        const shared = this.#sharedTables;
        const indexes = this.#mediaIndexes;
        const expose = (): void => {
            if (rows && typeof rows === 'object') {
                shared.add(rows);
                indexes.delete(rows);
            }
        };
        const cache = {
            version,
            isFileRead,
            get data(): TFileData {
                expose();
                return rows;
            },
            set data(value: TFileData) {
                expose();
                owned.delete(cache);
                rows = value;
            },
        };
        owned.set(cache, rows);
        return cache;
    }

    #getRows(cache: IDBFileInfo): TFileData | undefined {
        return this.#ownedTables.get(cache) ?? cache.data;
    }

    #exposeTable(rows: TFileData): void {
        if (rows && typeof rows === 'object') {
            this.#sharedTables.add(rows);
            this.#mediaIndexes.delete(rows);
        }
    }

    #hasOwnedRows(tableName: string, rows: TFileData): boolean {
        return (
            this.#ownedTables.get(this.getCachedFileData(tableName)) === rows &&
            !this.#sharedTables.has(rows)
        );
    }

    #exposeRow(rows: TFileData, row: IQueryData): void {
        if (row && typeof row === 'object' && !this.#sharedRows.has(row)) {
            this.#sharedRows.add(row);
            this.#rowExposure.set(rows, (this.#rowExposure.get(rows) ?? 0) + 1);
        }
    }

    #isForbiddenKey(key: string): boolean {
        return key === '__proto__' || key === 'constructor' || key === 'prototype';
    }

    /** Для таблиц вне схемы проверка выполняется при первом обращении. */
    #tablePolicy(name: string): TablePolicy | undefined {
        const policy = this.#tablePolicies.get(name);
        if (policy !== undefined) {
            return policy;
        }
        if (!this.#isSafeTableName(name)) {
            return undefined;
        }
        this.#tablePolicies.set(name, null);
        return null;
    }

    /** Таблица задаёт одно имя файла и собственный ключ объекта кэша. */
    #isSafeTableName(name: string): boolean {
        return (
            typeof name === 'string' &&
            name.length > 0 &&
            !name.includes('\0') &&
            !/[\\/:]/u.test(name) &&
            !Object.hasOwn(Object.prototype, name) &&
            !this.#isForbiddenKey(name)
        );
    }

    /**
     * Ключ строки в JSON-файле. Без uniqueKeys — значение первичного ключа
     * (формат прежних версий). С uniqueKeys — значения полей составного ключа
     * и первичного ключа через «:», например `telegram:42` для UsersData.
     * Для чтения неполный ключ требует поиска по фильтру. При записи сохраняется формат по id.
     * @returns Ключ строки или null, если для операции не хватает полей
     */
    #getStorageKey(
        query: IQuery,
        values: IQueryData,
        idVal: unknown,
        requireComplete = false,
    ): string | null {
        if (idVal === undefined || idVal === null || idVal === '') {
            return null;
        }
        let prefix: string | undefined;
        const keys = query.uniqueKeys;
        if (keys) {
            for (let i = 0; i < keys.length; i++) {
                const field = keys[i]!;
                if (field === query.primaryKeyName) {
                    continue;
                }
                const value = values[field];
                if (value == null) {
                    return requireComplete ? null : String(idVal);
                }
                prefix = prefix === undefined ? String(value) : prefix + ':' + String(value);
            }
        }
        return prefix === undefined ? String(idVal) : prefix + ':' + String(idVal);
    }

    /**
     * Находит ключ существующей строки. Строки, записанные до появления
     * составного ключа, лежат под значением первичного ключа (`42`): если такая
     * строка принадлежит той же записи (совпадают поля составного ключа), она
     * переносится под новый ключ (`telegram:42`) — данные пользователей
     * сохраняются при обновлении без ручной миграции.
     * @returns Ключ строки или null, если запись не найдена
     */
    #resolveRowKey(
        query: IQuery,
        values: IQueryData,
        data: TFileData,
        key: string | null,
    ): string | null {
        if (key === null || this.#isForbiddenKey(key)) {
            return null;
        }
        return Object.hasOwn(data, key) ? key : this.#migrateLegacyRow(query, values, data, key);
    }

    #migrateLegacyRow(
        query: IQuery,
        values: IQueryData,
        data: TFileData,
        key: string,
    ): string | null {
        const uniqueKeys = query.uniqueKeys;
        const legacyKey = String(values[query.primaryKeyName as string]);
        if (!uniqueKeys?.length || legacyKey === key || !Object.hasOwn(data, legacyKey)) {
            return null;
        }
        const legacyRow = data[legacyKey];
        if (!legacyRow) {
            return null;
        }
        for (const field of uniqueKeys) {
            if (field !== query.primaryKeyName && legacyRow[field] !== values[field]) {
                return null;
            }
        }
        data[key] = legacyRow;
        delete data[legacyKey];
        this.#mediaIndexes.delete(data);
        this.#update(query.tableName);
        return key;
    }

    /** Для ссылок и значений с нестандартной сериализацией нужен цельный снимок. */
    #requiresFullSnapshot(value: unknown): boolean {
        return (
            (value !== null && typeof value === 'object') ||
            typeof value === 'function' ||
            typeof value === 'bigint'
        );
    }

    /** Новая копия с простыми полями изолирована до первого чтения вызывающим кодом. */
    #trackCopiedRow(row: IQueryData): void {
        for (const field in row) {
            if (this.#requiresFullSnapshot(row[field])) {
                this.#sharedRows.add(row);
                return;
            }
        }
    }

    /** Копирует значения строки, которую вызывающий может изменить между чанками. */
    #snapshotSharedRow(row: IQueryData): IQueryData | null {
        if (!row || Object.getPrototypeOf(row) !== Object.prototype) {
            return null;
        }
        const copy: IQueryData = Object.create(null) as IQueryData;
        const descriptors = Object.getOwnPropertyDescriptors(row);
        for (const [field, descriptor] of Object.entries(descriptors)) {
            const value: unknown = descriptor.value;
            if (!Object.hasOwn(descriptor, 'value') || this.#requiresFullSnapshot(value)) {
                return null;
            }
            if (descriptor.enumerable) {
                copy[field] = value;
            }
        }
        return copy;
    }

    #storageDirectory(): string {
        return (this.#directory ??= resolve(this._appContext.appConfig.json));
    }

    async #saveTable(
        context: AppContext,
        directory: string,
        tableName: string,
        data: TFileData,
    ): Promise<boolean> {
        const fileName = `${tableName}.json`;
        const save = (json: string): Promise<boolean> =>
            saveJsonFile({ json: directory }, fileName, json, (message, meta) =>
                context.logError(message, meta),
            );
        if (context.saveFileData !== defaultSaveFileData) {
            return context.saveFileData(fileName, data);
        }
        if (
            this.#directory !== directory ||
            !this.#hasOwnedRows(tableName, data) ||
            Array.isArray(data) ||
            Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON')
        ) {
            return save(JSON.stringify(data));
        }
        const keys = Object.keys(data);
        if (keys.length <= SAVE_CHUNK_ROWS) {
            return save(JSON.stringify(data));
        }

        const exposure = this.#rowExposure.get(data);
        // Записи адаптера заменяют строку целиком. Ссылки, переданные приложению,
        // копируем до первой уступки event loop.
        const rows: IQueryData[] = [];
        for (const key of keys) {
            const row = data[key]!;
            const snapshot = this.#sharedRows.has(row) ? this.#snapshotSharedRow(row) : row;
            if (!snapshot) {
                return save(JSON.stringify(data));
            }
            rows.push(snapshot);
        }

        const chunks: string[] = ['{'];
        for (let offset = 0; offset < keys.length; offset += SAVE_CHUNK_ROWS) {
            let chunk = offset === 0 ? '' : ',';
            const end = Math.min(offset + SAVE_CHUNK_ROWS, keys.length);
            for (let index = offset; index < end; index++) {
                if (index > offset) {
                    chunk += ',';
                }
                chunk += `${JSON.stringify(keys[index])}:${JSON.stringify(rows[index])}`;
            }
            chunks.push(chunk);
            if (end < keys.length) {
                await yieldToLoop();
                if (this.#sharedTables.has(data) || exposure !== this.#rowExposure.get(data)) {
                    return save(JSON.stringify(data));
                }
            }
        }
        chunks.push('}');
        return save(chunks.join(''));
    }

    /** На файл приходится одна активная запись и не более одной ожидающей. */
    #queueSave(tableName: string): Promise<boolean> {
        const directory = this.#storageDirectory();
        const file = resolve(directory, tableName + '.json');
        let writes = writesByContext.get(this._appContext);
        if (!writes) {
            writes = new Map();
            writesByContext.set(this._appContext, writes);
        }
        const previous = writes.get(file);
        const data = this.#getRows(this.getCachedFileData(tableName));
        if (!data) {
            return previous?.done ?? Promise.resolve(false);
        }
        if (previous?.queued) {
            previous.data = data;
            return previous.done;
        }
        const context = this._appContext;
        const run = (): Promise<boolean> => {
            entry.queued = false;
            return this.#saveTable(context, directory, tableName, entry.data);
        };
        const result = previous
            ? previous.done.then(run)
            : this.#saveTable(context, directory, tableName, data);
        const done = result
            .catch((error: unknown) => {
                context.logError('Произошла ошибка при записи таблицы FileAdapter.', {
                    tableName,
                    error,
                });
                return false;
            })
            .finally(() => {
                if (writes.get(file) === entry) {
                    writes.delete(file);
                }
            });
        const entry: PendingWrite = { data, queued: !!previous, done };
        writes.set(file, entry);
        return done;
    }

    /** Новые изменения попадают в текущее окно записи, не отодвигая её срок. */
    #update(tableName: string): void {
        const cache = this.#cacheForTable(tableName);
        if (cache.timeOutId) {
            return;
        }

        cache.timeOutId = setTimeout(() => {
            this.#clearTimers(this.getCachedFileData(tableName));
            void this.#queueSave(tableName);
        }, LAZY_DELAY_SAVE_TIME).unref();
    }

    #clearTimers(cache: IDBFileInfo): void {
        if (cache.timeOutId) {
            clearTimeout(cache.timeOutId);
            cache.timeOutId = null;
        }
        if (cache.forceTimeOutId) {
            clearTimeout(cache.forceTimeOutId);
            cache.forceTimeOutId = null;
        }
    }

    /**
     * Принудительно сохраняет данные таблицы в файл и дожидается завершения записи.
     * @param tableName Имя таблицы
     * @private
     */
    async #forceSave(tableName: string): Promise<void> {
        this.#clearTimers(this.getCachedFileData(tableName));
        await this.#queueSave(tableName);
    }

    /**
     * Новые значения строки поверх сохранённых. Незаданные поля модели приходят как
     * undefined: они не должны стирать сохранённые значения (как в SQL- и Mongo-адаптерах).
     * @param row Сохранённая строка
     * @param update Новые значения
     * @returns Обновлённая строка
     */
    #mergeRow(row: IQueryData, update: IQueryData | null | undefined): IQueryData {
        const result = { ...row };
        if (!update) {
            return result;
        }
        for (const field in update) {
            // Прототипные ключи не мержим: update.data может нести значения из
            // payload, а подмена прототипа строки в кэше читается всеми select-ами
            // (симметрично защите Mongo-адаптера в #isSafeMongoQuery).
            if (!Object.hasOwn(update, field) || this.#isForbiddenKey(field)) {
                continue;
            }
            const value = update[field];
            if (value !== undefined) {
                result[field] = value;
            }
        }
        return result;
    }

    /**
     * Поля, входящие в ключ строки: первичный и составной уникальный.
     * @param query Запрос: источник схемы ключа
     * @param field Имя поля
     */
    #isKeyField(query: IQuery, field: string): boolean {
        return field === query.primaryKeyName || query.uniqueKeys?.includes(field) === true;
    }

    /**
     * Ограничивает строковые значения по правилам модели (query.rules): без этого
     * значение любого размера записывается в таблицу целиком и переписывается
     * на диске при каждом сохранении (Mongo-адаптер те же правила применяет в validate).
     * Ключевые поля не мутируются: обрезка меняла бы идентичность записи (см. #findOversizedKeyField).
     * Экранирование escapeString здесь не применяется: файл хранит JSON как есть.
     * @param query Запрос: источник правил валидации
     * @param element Валидируемый элемент (мутируется)
     */
    #applyRules(query: IQuery, element: IQueryData | null): void {
        if (!element) {
            return;
        }
        for (const rule of query.rules ?? []) {
            if (rule.max === undefined) {
                continue;
            }
            const isString = rule.type === 'string' || rule.type === 'text';
            if (!isString) {
                continue;
            }
            for (const field of rule.name) {
                if (this.#isKeyField(query, field)) {
                    continue;
                }
                const value = element[field];
                if (typeof value === 'string') {
                    // Без эллипсиса: хранимое значение — чистый префикс.
                    element[field] = Text.resize(value, rule.max, false);
                }
            }
        }
    }

    /**
     * Ищет ключевое поле, значение которого превышает rule.max. Запись с таким
     * ключом отклоняется целиком: обрезка сделала бы запись недоступной для
     * select/remove по исходному ключу, а два разных длинных ключа с общим
     * префиксом столкнулись бы в одной строке.
     * @param query Запрос: источник правил валидации
     * @param element Проверяемый элемент
     * @returns Имя превышающего лимит ключевого поля или null
     */
    #findOversizedKeyField(query: IQuery, element: IQueryData | null): string | null {
        if (!element) {
            return null;
        }
        for (const rule of query.rules ?? []) {
            if (rule.max === undefined) {
                continue;
            }
            const isString = rule.type === 'string' || rule.type === 'text';
            if (!isString) {
                continue;
            }
            for (const field of rule.name) {
                if (!this.#isKeyField(query, field)) {
                    continue;
                }
                const value = element[field];
                if (typeof value === 'string' && value.length > rule.max) {
                    return field;
                }
            }
        }
        return null;
    }

    /**
     * Удаляет строки, у которых поле TTL-политики уже наступило.
     * Поле отсутствует или не разобрано как время — строка остаётся, как и в
     * TTL-индексе MongoDB: удаляются только документы с датой.
     * @param tableName Название таблицы
     * @param data Содержимое таблицы
     * @param ttl Настройки удаления просроченных строк
     */
    #pruneExpired(tableName: string, data: TFileData, ttl: TablePolicy): void {
        if (!ttl || !Number.isFinite(ttl.seconds) || ttl.seconds < 0) {
            return;
        }
        const cutoff = Date.now() - ttl.seconds * 1000;
        let removed = false;
        for (const key of Object.keys(data)) {
            const row = data[key];
            const value = row?.[ttl.field];
            if (value === undefined || value === null) {
                continue;
            }
            const time =
                value instanceof Date
                    ? value.getTime()
                    : typeof value === 'number'
                      ? value
                      : typeof value === 'string' && /^\d+$/u.test(value)
                        ? Number(value)
                        : typeof value === 'string'
                          ? Date.parse(value)
                          : Number.NaN;
            if (!Number.isFinite(time) || time > cutoff) {
                continue;
            }
            delete data[key];
            removed = true;
        }
        if (removed) {
            this.#mediaIndexes.delete(data);
            this.#update(tableName);
        }
    }

    /**
     * Выполняет UPDATE-запрос.
     *
     * Условие трактуется как полный фильтр, как в `_select`: если кроме первичного
     * ключа в `query` есть поля, строка обновляется только при совпадении всех.
     * Иначе составной ключ модели (`userId` + `platform`) учитывался бы при
     * поиске, но не при записи, и чужой областью можно было бы задеть строку.
     *
     * @param updateData Дополнительная информация о запросе. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true, если условие содержит первичный ключ (запись обновлена или не найдена — операция
     *   безошибочна), иначе false (в update.data есть ключевое поле длиннее max правил модели)
     */
    public _update(updateData: IQuery): boolean {
        const { tableName } = updateData;
        if (this.#tablePolicy(tableName) === undefined) {
            return false;
        }
        const update = updateData.data;
        const select = updateData.query;
        const data = this.#readTable(tableName);
        if (select) {
            this.#applyRules(updateData, update);
            // Условие не валидируем: ключ ищется по исходному значению, как в
            // _select и _remove, — иначе запись с ключом длиннее max стала бы
            // недоступной для обновления.
            const oversized = this.#findOversizedKeyField(updateData, update);
            if (oversized) {
                this._appContext?.logWarn(
                    `FileAdapter: значение ключевого поля "${oversized}" превышает max правил модели — обновление отклонено.`,
                );
                return false;
            }
            const idVal = select[updateData.primaryKeyName as string] as string;
            if (idVal !== undefined) {
                if (this.#isForbiddenKey(idVal)) {
                    this._appContext?.logError(`Попытка использовать запрещённый ключ: ${idVal}`);
                    return false;
                }
                const key = this.#getStorageKey(updateData, select, idVal);
                const rowKey = this.#resolveRowKey(updateData, select, data, key);
                const row = rowKey === null ? undefined : data[rowKey];
                if (rowKey !== null && row !== undefined) {
                    if (!this.#matches(row, select, updateData.primaryKeyName)) {
                        return true;
                    }
                    const merged = this.#mergeRow(row, update);
                    data[rowKey] = merged;
                    this.#trackCopiedRow(merged);
                    this.#mediaIndexes.delete(data);
                    this.#update(tableName);
                }
                return true;
            }
        }
        return false;
    }

    /**
     * Выполняет INSERT-запрос.
     * @param insertData Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true при успешной вставке записи, иначе false (нет первичного ключа, ключ запрещён,
     *   ключевое поле длиннее max правил модели или запись с таким ключом уже есть)
     */
    public _insert(insertData: IQuery): boolean {
        const { tableName } = insertData;
        const policy = this.#tablePolicy(tableName);
        if (policy === undefined) {
            return false;
        }
        const insert = insertData.data;
        const data = this.#readTable(tableName);
        this.#pruneExpired(tableName, data, policy);
        if (insert) {
            this.#applyRules(insertData, insert);
            // Ключ длиннее max не обрезается, а отклоняет вставку: обрезанный
            // ключ select по исходному значению не находит (см. #findOversizedKeyField).
            const oversized = this.#findOversizedKeyField(insertData, insert);
            if (oversized) {
                this._appContext?.logWarn(
                    `FileAdapter: значение ключевого поля "${oversized}" превышает max правил модели — вставка отклонена.`,
                );
                return false;
            }
            const idVal = insert[insertData.primaryKeyName as string];
            const storageKey = this.#getStorageKey(insertData, insert, idVal);
            if (storageKey !== null) {
                if (
                    (typeof idVal === 'string' && this.#isForbiddenKey(idVal)) ||
                    this.#isForbiddenKey(storageKey)
                ) {
                    this._appContext?.logError(`Попытка использовать запрещённый ключ: ${idVal}`);
                    return false;
                }
                // Как SQL при занятом первичном ключе: add() не перезаписывает запись молча.
                if (this.#resolveRowKey(insertData, insert, data, storageKey) !== null) {
                    this._appContext?.logWarn(
                        `FileAdapter: запись с ключом "${idVal}" в таблице "${tableName}" уже есть — вставка отклонена. Для изменения записи используйте update().`,
                    );
                    return false;
                }
                if (fileMediaQueries.has(insertData) && MEDIA_TABLES.has(tableName)) {
                    data[storageKey] = { ...insert };
                    this.#trackCopiedRow(data[storageKey]);
                } else {
                    data[storageKey] = insert;
                    this.#sharedRows.add(insert);
                    if (MEDIA_TABLES.has(tableName)) {
                        this.#exposeTable(data);
                    }
                }
                this.#mediaIndexes.delete(data);
                this.#update(tableName);
                return true;
            }
        }
        return false;
    }

    /**
     * Выполняет DELETE-запрос.
     *
     * Как и `_select`, применяет полный фильтр: при нескольких полях условия
     * строка удаляется только при совпадении всех. Иначе чужой областью можно
     * было бы удалить запись с тем же первичным ключом.
     *
     * @param removeData Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true, если условие содержит первичный ключ (запись удалена или отсутствовала), иначе false
     */
    public _remove(removeData: IQuery): boolean {
        const { tableName } = removeData;
        if (this.#tablePolicy(tableName) === undefined) {
            return false;
        }
        const remove = removeData.query;
        const data = this.#readTable(tableName);
        if (remove) {
            const idVal = remove[removeData.primaryKeyName as string] as string;
            if (idVal !== undefined) {
                if (this.#isForbiddenKey(idVal)) {
                    this._appContext?.logError(`Попытка использовать запрещённый ключ: ${idVal}`);
                    return false;
                }
                const key = this.#getStorageKey(removeData, remove, idVal);
                const rowKey = this.#resolveRowKey(removeData, remove, data, key);
                const row = rowKey === null ? undefined : data[rowKey];
                if (rowKey !== null && row !== undefined) {
                    if (!this.#matches(row, remove, removeData.primaryKeyName)) {
                        return true;
                    }
                    this.#mediaIndexes.delete(data);
                    delete data[rowKey];
                    this.#update(tableName);
                }
                return true;
            }
        }
        return false;
    }

    /** undefined означает неполный ключ. В этом случае нужен поиск по фильтру. */
    #selectInPrimaryKey(
        selectData: IQuery,
        where: IQueryData,
        isOne: boolean,
        content: TFileData,
    ): IModelRes | undefined {
        const id = where[selectData.primaryKeyName as string];
        if (!id && id !== 0) {
            return undefined;
        }
        if (typeof id !== 'string' && typeof id !== 'number') {
            return { status: false };
        }
        if (typeof id === 'string' && this.#isForbiddenKey(id)) {
            this._appContext?.logError(`Попытка использовать запрещённый ключ: ${id}`);
            return { status: false };
        }
        const key = this.#getStorageKey(selectData, where, id, true);
        if (key === null) {
            return undefined;
        }
        const rowKey = this.#resolveRowKey(selectData, where, content, key);
        const row = rowKey === null ? undefined : content[rowKey];
        if (!row) {
            return {
                status: false,
            };
        }
        if (!this.#matches(row, where, selectData.primaryKeyName)) {
            return { status: false };
        }
        return {
            status: true,
            data: isOne ? row : [row],
        };
    }

    #selectMedia(content: TFileData, platform: string, path: string): IModelRes {
        let index = this.#mediaIndexes.get(content);
        if (!index) {
            index = new Map();
            for (const key in content) {
                const row = content[key];
                if (
                    typeof row?.platform !== 'string' ||
                    typeof row.path !== 'string' ||
                    !Object.hasOwn(row, 'platform') ||
                    !Object.hasOwn(row, 'path')
                ) {
                    continue;
                }
                let paths = index.get(row.platform);
                if (!paths) {
                    paths = new Map();
                    index.set(row.platform, paths);
                }
                if (!paths.has(row.path)) {
                    paths.set(row.path, row);
                }
            }
            this.#mediaIndexes.set(content, index);
        }
        const row = index.get(platform)?.get(path);
        return row ? { status: true, data: row } : { status: false };
    }

    /**
     * Выполняет SELECT-запрос.
     *
     * Одиночный первичный ключ приводится к строке. Остальные фильтры требуют точного
     * совпадения значений. Операторы (например, $gt, $in) не поддерживаются.
     *
     * @param selectData Дополнительная информация для запроса. Содержит информацию о таблице и структуре.
     * @param where Сам запрос
     * @param isOne Определяет нужно ли вернуть только 1 найденную запись, либо отдать все доступные данные.
     * @returns IModelRes — { status: true, data } при успехе, { status: false } — если ничего
     *   не найдено. Ошибки чтения/парсинга файла логируются, а поле error не заполняется:
     *   адаптер возвращает пустые данные.
     */
    public _select(
        selectData: IQuery,
        where: IQueryData | null,
        isOne: boolean = false,
    ): IModelRes {
        const { tableName } = selectData;
        const policy = this.#tablePolicy(tableName);
        if (policy === undefined) {
            return { status: false, error: 'Недопустимое имя таблицы' };
        }
        const content = this.#readTable(tableName);
        this.#pruneExpired(tableName, content, policy);
        if (!where) {
            if (!isOne) {
                return this.#exposeSelection(content, tableName, {
                    status: true,
                    data: Object.values(content),
                });
            }
            const firstKey = Object.keys(content)[0];
            const first = firstKey === undefined ? undefined : content[firstKey];
            return first
                ? this.#exposeSelection(content, tableName, { status: true, data: first })
                : { status: false };
        }
        for (const field in where) {
            if (this.#isForbiddenKey(field)) {
                this._appContext.logError(`Попытка использовать запрещённый ключ: ${field}`);
                return { status: false };
            }
        }
        const byKey = this.#selectInPrimaryKey(selectData, where, isOne, content);
        if (byKey) {
            return this.#exposeSelection(content, tableName, byKey);
        }
        if (
            isOne &&
            MEDIA_TABLES.has(tableName) &&
            fileMediaQueries.has(where) &&
            this.#hasOwnedRows(tableName, content)
        ) {
            return this.#selectMedia(content, where.platform as string, where.path as string);
        }
        return this.#exposeSelection(content, tableName, this.#scan(content, where, isOne));
    }

    #scan(content: TFileData, where: IQueryData, isOne: boolean): IModelRes {
        const matches: IQueryData[] = [];
        for (const key in content) {
            const row = content[key];
            if (!row || !this.#matches(row, where)) {
                continue;
            }
            if (isOne) {
                return { status: true, data: row };
            }
            matches.push(row);
        }
        return matches.length ? { status: true, data: matches } : { status: false };
    }

    /** При поиске по ключу JSON проверяем его тип только вместе с дополнительными полями. */
    #matches(row: IQueryData, where: IQueryData, resolvedKey?: IQuery['primaryKeyName']): boolean {
        const key = typeof resolvedKey === 'number' ? String(resolvedKey) : resolvedKey;
        let hasOtherFields = false;
        for (const field in where) {
            if (field === key) {
                continue;
            }
            if (!this.#matchesField(row, where, field)) {
                return false;
            }
            hasOtherFields = true;
        }
        return key == null || !hasOtherFields || this.#matchesField(row, where, key);
    }

    /** Отсутствующее поле не совпадает даже с явным undefined в фильтре. */
    #matchesField(row: IQueryData, where: IQueryData, field: string): boolean {
        return Object.hasOwn(row, field) && row[field] === where[field];
    }

    #exposeSelection(content: TFileData, tableName: string, result: IModelRes): IModelRes {
        if (result.data) {
            if (Array.isArray(result.data) || MEDIA_TABLES.has(tableName)) {
                this.#exposeTable(content);
            } else {
                this.#exposeRow(content, result.data);
            }
        }
        return result;
    }

    /**
     * Загружает данные таблицы из JSON-файла и кэширует их в памяти.
     *
     * - При первом обращении читает файл `${tableName}.json` из директории `appConfig.json`.
     * - После первого чтения данные берутся только из кэша: mtime проверяется лишь
     *   при первом чтении, повторно файл не перечитывается (извне данные менять нельзя).
     * - Отсутствие файла тоже кэшируется: если файла не было при первом обращении,
     *   повторно он искаться не будет.
     * - В случае ошибки парсинга делается повторная попытка (защита от гонок записи/чтения).
     *
     * Формат данных в файле:
     * ```json
     * {
     *   "user123": { "name": "Alice", "age": 30 },
     *   "user456": { "name": "Bob", "age": 25 }
     * }
     * ```
     * где ключ — значение первичного ключа; при составном ключе (uniqueKeys) — значения
     * полей ключа и первичного ключа через «:», например `telegram:42` для UsersData.
     * В случае если файла нет, вернутся пустые данные
     * @param tableName Имя таблицы (используется как имя файла)
     * @returns Данные таблицы из кэша либо прочитанные из JSON-файла (при повреждении файла — {})
     */
    public getFileData(tableName: string): TFileData {
        if (this.#tablePolicy(tableName) === undefined) {
            throw new TypeError('Недопустимое имя таблицы');
        }
        const data = this.#loadTable(tableName);
        this.#exposeTable(data);
        return data;
    }

    #readTable(tableName: string): TFileData {
        return this.getFileData === FileAdapter.prototype.getFileData
            ? this.#loadTable(tableName)
            : this.getFileData(tableName);
    }

    #loadTable(tableName: string): TFileData {
        const cache = this.#cacheForTable(tableName);
        if (cache.isFileRead) {
            return this.#getRows(cache) as TFileData;
        }
        const file = resolve(this.#storageDirectory(), tableName + '.json');
        const pending = writesByContext.get(this._appContext)?.get(file);
        if (pending) {
            // Отдельная запись кэша не наследует таймеры и состояние закрытия предшественника.
            cache.data = pending.data;
            cache.isFileRead = true;
            return pending.data;
        }
        const fileInfo = getFileInfoSync(file).data;
        if (fileInfo?.isFile()) {
            // Файл менялся уже после старта этого адаптера — его пишет кто-то ещё:
            // второй воркер (PM2 cluster), другой процесс с той же директорией
            // json/. Адаптер single-process по документации, mtime-кэш не увидит
            // чужих изменений, а следующая полная перезапись сотрёт их молча.
            // Порог EXTERNAL_CHANGE_GRACE_MS перекрывает гранулярность mtime ФС
            // и запись собственных таблиц в момент инициализации (connect() читает
            // их сразу после init) — иначе warn ложно срабатывал на файлы,
            // созданные приложением за секунды до запуска.
            if (
                this.#adapterStartedAtMs > 0 &&
                fileInfo.mtimeMs > this.#adapterStartedAtMs + EXTERNAL_CHANGE_GRACE_MS
            ) {
                this._appContext?.logWarn(
                    `Файл "${file}" изменён после запуска FileAdapter (внешним процессом?). ` +
                        'Адаптер рассчитан на один процесс: параллельный доступ к тем же json-файлам ' +
                        'приводит к тихой потере записей. Если воркеров несколько — используйте MongoAdapter.',
                    { file, mtimeMs: fileInfo.mtimeMs },
                );
            }
            // При размере базы более 360 МБ (3.6e8) высок риск падения приложения (критично ~400 МБ).
            if (fileInfo.size > 3.6e8) {
                this._appContext.logError(
                    'Размер файловой Базы данных приближается к 400мб! Велика вероятность падения приложения! Рекомендуется перейти на другой адаптер(Например MongoAdapter, или какое-то свое решение) для работы с базой данных!',
                    { fileInfo },
                );
            } else if (fileInfo.size > 2.7e8) {
                this._appContext.logWarn(
                    'Размер файловой Базы данных приближается к 300мб, при дальнейшем увеличении размера базы данных, приложение может упасть. Рекомендуется перейти на другой адаптер для работы с базой данных.',
                    { fileInfo },
                );
            }
            const getFileData = (isForce: boolean = false): TFileData => {
                const cachedFileData = this.getCachedFileData(tableName);
                let fileData;
                if (cachedFileData && cachedFileData.version >= fileInfo.mtimeMs && !isForce) {
                    fileData = this.#getRows(cachedFileData);
                } else {
                    const readResult = freadSync(file);
                    if (!readResult.success) {
                        this._appContext?.logError(
                            `Не удалось прочитать файл "${file}". Ошибка: ${readResult.error}`,
                        );
                        return {};
                    }
                    fileData = readResult.data;
                }

                const data: TFileData =
                    (typeof fileData === 'string' ? JSON.parse(fileData) : fileData) ?? {};
                this.setCachedFileData(tableName, this.#createCache(data, fileInfo.mtimeMs, true));
                return data;
            };
            try {
                return getFileData() || {};
            } catch {
                try {
                    // Может возникнуть ситуация когда файл прочитался во время записи, из-за чего не получится его распарсить.
                    // Поэтому считаем что произошла ошибка при чтении, и пробуем прочитать повторно.
                    return getFileData(true) || {};
                } catch (e) {
                    this._appContext?.logError(
                        `Произошла ошибка при получении данных из файла ${file}. Возможно файл был поврежден.`,
                        {
                            error: (e as Error).message,
                        },
                    );
                    return {};
                }
            }
        } else {
            cache.isFileRead = true;
            return this.#getRows(cache) as TFileData;
        }
    }

    /**
     * Проверяет, установлено ли соединение с БД.
     */
    public isConnected(): boolean {
        return true;
    }

    /**
     * Сохраняет все таблицы на диск, дожидается выполняющихся записей и очищает кэш таблиц.
     * Соединений у файловой БД нет; процесс приложения адаптер не завершает.
     */
    public async destroy(): Promise<void> {
        // Сохраняем и таблицы без таймеров. При повторном init кэш уже принадлежит новой регистрации.
        const databaseInfo = this.databaseInfo;
        const tableNames = new Set<string>([
            ...Object.keys(this.#cachedFileData),
            ...(databaseInfo ? Object.keys(databaseInfo) : []),
        ]);
        if (tableNames.size) {
            await Promise.all([...tableNames].map((tableName) => this.close(tableName)));
        }
        if (this.databaseInfo === databaseInfo) {
            this.#tablePolicies.clear();
        }
    }

    /**
     * Закрывает подключение к определенной таблице.
     * При закрытии данные таблицы записываются в файл; ошибка записи только логируется,
     * а кэш всё равно сбрасывается — метод не сообщает об ошибке.
     * При повторном close (или таблице без данных) запись не выполняется —
     * только ожидание in-flight операций.
     * @param tableName - Имя таблицы
     */
    public async close(tableName: string): Promise<void> {
        // Повторный close (или close таблицы, никогда не читавшейся с диска):
        // кэш уже сброшен и данные потеряны — форсить запись здесь означало бы
        // перезапись файла пустым объектом. Просто дожидаемся in-flight записи.
        const databaseInfo = this.databaseInfo;
        const cached = this.getCachedFileData(tableName);
        const hasData = Object.keys(this.#getRows(cached) ?? {}).length > 0;
        if (cached.isFileRead || hasData) {
            await this.#forceSave(tableName);
        } else {
            const inFlight = writesByContext
                .get(this._appContext)
                ?.get(resolve(this.#storageDirectory(), tableName + '.json'))?.done;
            if (inFlight) {
                await inFlight;
            }
        }
        if (this.databaseInfo === databaseInfo && !cached.timeOutId) {
            this.setCachedFileData(tableName, undefined);
        }
    }
}
