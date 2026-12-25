import { statSync, type Stats } from 'node:fs';
import { resolve } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { types } from 'node:util';
import { defaultSaveFileData, saveJsonFile } from '../../../core/AppContext';
import { Base } from '../Base/Base';
import type { IDbTableSchema } from '../../../models/db/schema';
import { AppContext } from '../../../core/AppContext';
import { IDatabaseInfo } from '../../../core/interfaces/IBot';
import { IQuery, IQueryData, ownedDbQueries } from '../../../models/db/QueryData';
import { IModelRes } from '../../../models/interface/IModel';
import { Text } from '../../../utils/standard/Text';
import { freadSync } from '../../../utils/standard/util';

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
const TABLE_READ_ERROR = 'Не удалось прочитать таблицу FileAdapter.';

interface PendingWrite {
    data: TFileData;
    queued: boolean;
    done: Promise<boolean>;
}

// При смене адаптера в одном контексте следующий владелец видит ещё не записанные строки.
const writesByContext = new WeakMap<AppContext, Map<string, PendingWrite>>();

type TableTtl = NonNullable<IDbTableSchema['ttl']>;
type RowKeyFields = Pick<IQuery, 'primaryKeyName'> & { uniqueKeys?: readonly string[] };

interface TablePolicy {
    ttl: TableTtl | null;
    compoundKey: RowKeyFields | null;
}

function isFileRow(value: unknown): value is IQueryData {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Объект-обёртка сериализуется в примитив даже без собственного toJSON. */
function isSerializableRow(value: unknown): value is IQueryData {
    return isFileRow(value) && !types.isBoxedPrimitive(value);
}

/** Проверяет формат таблицы на диске до публикации строк в кэше. */
function isFileData(value: unknown): value is TFileData {
    if (!isFileRow(value)) {
        return false;
    }
    for (const key of Object.keys(value)) {
        if (!isFileRow(value[key])) {
            return false;
        }
    }
    return true;
}

/** Проверяет значения, которые JSON.stringify получил после вызова toJSON. */
function serializeTable(data: TFileData): string {
    let table: unknown;
    return JSON.stringify(data, function (this: unknown, _key, value: unknown): unknown {
        if (table === undefined || this === table) {
            if (!isSerializableRow(value)) {
                throw new TypeError('Таблица и её строки должны сериализоваться в объекты.');
            }
            table ??= value;
        }
        return value;
    });
}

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
    readonly #unreadableTables = new WeakSet<IDBFileInfo>();
    // null означает проверенную таблицу без объявленной схемы.
    readonly #tablePolicies = new Map<string, TablePolicy | null>();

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
     * одновременного чтения одного файла под нагрузкой. Сбой чтения одной таблицы
     * не блокирует остальные. Следующая операция с этой таблицей повторит чтение.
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
     * Проверяет имена и применяет настройки только для переданных таблиц.
     * При ошибке сохраняет предыдущие настройки всего набора.
     * @param tables Описание таблиц из DB_TABLES_SCHEMA и appConfig.dbTables
     * @returns false, если хотя бы одно имя таблицы недопустимо
     */
    public ensureSchema(tables: readonly IDbTableSchema[]): boolean {
        const policies = new Map<string, TablePolicy>();
        for (const { tableName, ttl, primaryKeyName, uniqueKeys } of tables) {
            if (!this.#tablePolicies.has(tableName) && !this.#isSafeTableName(tableName)) {
                return false;
            }
            policies.set(tableName, {
                ttl: ttl ? { field: ttl.field, seconds: ttl.seconds } : null,
                compoundKey: uniqueKeys.length
                    ? { primaryKeyName, uniqueKeys: [...uniqueKeys] }
                    : null,
            });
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
    #tablePolicy(name: string): TablePolicy | null | undefined {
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

    /** Схема задаёт ключ для запросов без собственных полей составного ключа. */
    #keyFields(query: IQuery, policy: TablePolicy | null): RowKeyFields {
        return query.uniqueKeys?.length ? query : (policy?.compoundKey ?? query);
    }

    /** Экранирует компонент составного ключа: «:» разделитель, «%» — escape-символ. */
    #encodeKeyPart(value: unknown): string {
        return String(value).replace(/%/g, '%25').replace(/:/g, '%3A');
    }

    /**
     * Ключ строки в JSON-файле. Без uniqueKeys — значение первичного ключа
     * (формат прежних версий). С uniqueKeys — значения полей составного ключа
     * и первичного ключа через «:», например `telegram:42` для UsersData.
     * Компоненты с «:» и «%» экранируются, чтобы разные пары не давали один ключ:
     * `('a:b', 1)` и `('a', 'b:1')` хранятся под разными ключами.
     * При неполном составном ключе вставка использует формат по ID. Выборка,
     * обновление и удаление отдельно решают, как обработать неполный ключ.
     * @returns Ключ строки или null, если для операции не хватает полей
     */
    #getStorageKey(
        query: RowKeyFields,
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
                const part = this.#encodeKeyPart(value);
                prefix = prefix === undefined ? part : `${prefix}:${part}`;
            }
        }
        return prefix === undefined ? String(idVal) : `${prefix}:${this.#encodeKeyPart(idVal)}`;
    }

    /** Ключ прежнего формата без экранирования — для чтения строк до миграции. */
    #getLegacyStorageKey(query: RowKeyFields, values: IQueryData): string | null {
        const keys = query.uniqueKeys;
        if (!keys?.length || query.primaryKeyName === null) {
            return null;
        }
        const idVal = values[query.primaryKeyName];
        if (idVal === undefined || idVal === null || idVal === '') {
            return null;
        }
        let prefix: string | undefined;
        for (const field of keys) {
            if (field === query.primaryKeyName) {
                continue;
            }
            const value = values[field];
            if (value == null) {
                return null;
            }
            prefix = prefix === undefined ? String(value) : `${prefix}:${String(value)}`;
        }
        return prefix === undefined ? String(idVal) : `${prefix}:${String(idVal)}`;
    }

    /** Проверяет, что строка прежнего ключа относится к тем же значениям ключевых полей. */
    #matchesKeyValues(query: RowKeyFields, row: IQueryData, values: IQueryData): boolean {
        const primaryKey = query.primaryKeyName;
        if (primaryKey !== null) {
            const stored = row[primaryKey];
            if (stored !== undefined && String(stored) !== String(values[primaryKey])) {
                return false;
            }
        }
        for (const field of query.uniqueKeys ?? []) {
            if (field !== primaryKey && row[field] !== values[field]) {
                return false;
            }
        }
        return true;
    }

    /** Для update/remove принимает неполный ключ только для строки под её ID. */
    #getMutationKey(query: RowKeyFields, filter: IQueryData, data: TFileData): string | null {
        const field = query.primaryKeyName;
        if (field === null) {
            return null;
        }
        const id = filter[field];
        if ((typeof id !== 'string' && typeof id !== 'number') || id === '') {
            return null;
        }
        if (typeof id === 'string' && this.#isForbiddenKey(id)) {
            this._appContext?.logError(`Попытка использовать запрещённый ключ: ${id}`);
            return null;
        }
        const key = this.#getStorageKey(query, filter, id, true);
        // Простой строковый ID с разделителем может совпасть с составным ключом файла.
        if (key !== null && (key !== id || !key.includes(':'))) {
            return key;
        }
        const legacyKey = String(id);
        const row = Object.hasOwn(data, legacyKey) ? data[legacyKey] : undefined;
        if (!row) {
            return key;
        }
        return this.#matchesLegacyId(row, field, legacyKey) ? legacyKey : null;
    }

    #matchesLegacyId(row: IQueryData, field: string | number, key: string): boolean {
        // Если ID хранится и в строке, он отличает старый ключ от готового составного ключа.
        const storedId = row[field];
        return (
            storedId === undefined ||
            ((typeof storedId === 'string' || typeof storedId === 'number') &&
                String(storedId) === key)
        );
    }

    /**
     * Находит существующую строку по полному ключу или по ключу прежнего формата.
     * @returns Ключ строки или null, если запись не найдена
     */
    #findRowKey(
        query: RowKeyFields,
        values: IQueryData,
        data: TFileData,
        key: string | null,
    ): string | null {
        if (key === null || this.#isForbiddenKey(key)) {
            return null;
        }
        if (Object.hasOwn(data, key)) {
            return key;
        }
        const uniqueKeys = query.uniqueKeys;
        const primaryKey = query.primaryKeyName;
        if (!uniqueKeys?.length || primaryKey === null) {
            return null;
        }
        const legacyComposite = this.#getLegacyStorageKey(query, values);
        if (
            legacyComposite !== null &&
            legacyComposite !== key &&
            !this.#isForbiddenKey(legacyComposite) &&
            Object.hasOwn(data, legacyComposite)
        ) {
            const legacyRow = data[legacyComposite];
            if (legacyRow && this.#matchesKeyValues(query, legacyRow, values)) {
                return legacyComposite;
            }
        }
        const legacyKey = String(values[primaryKey]);
        if (legacyKey === key || !Object.hasOwn(data, legacyKey)) {
            return null;
        }
        const legacyRow = data[legacyKey];
        if (!legacyRow || !this.#matchesLegacyId(legacyRow, primaryKey, legacyKey)) {
            return null;
        }
        for (const field of uniqueKeys) {
            if (field !== query.primaryKeyName && legacyRow[field] !== values[field]) {
                return null;
            }
        }
        return legacyKey;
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

    /** Фиксирует результат нестандартной сериализации до изменения таблицы. */
    #prepareRow(fields: RowKeyFields, key: string, row: IQueryData): IQueryData | null {
        const db = this._appContext.database;
        const primaryKey = String(fields.primaryKeyName);
        const id = row[primaryKey];
        const uniqueKeys = fields.uniqueKeys ?? [];
        const identity = uniqueKeys.map((field) => row[field]);
        const table = Object.create(null) as TFileData;
        table[key] = row;
        try {
            const prepared = (JSON.parse(serializeTable(table)) as TFileData)[key];
            if (
                prepared &&
                this._appContext.database === db &&
                prepared[primaryKey] === id &&
                uniqueKeys.every((field, index) => prepared[field] === identity[index])
            ) {
                return prepared;
            }
        } catch {
            // Ошибка пользовательского toJSON может содержать значения строки.
        }
        this._appContext.logError('FileAdapter: сериализация строки отклонена.');
        return null;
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
            Object.hasOwn(Object.prototype, 'toJSON') ||
            Object.hasOwn(Array.prototype, 'toJSON')
        ) {
            return save(serializeTable(data));
        }
        const keys = Object.keys(data);
        if (keys.length <= SAVE_CHUNK_ROWS) {
            // Частные строки происходят из проверенного JSON или состоят из скалярных данных.
            const shared = keys.some((key) => this.#sharedRows.has(data[key]!));
            return save(shared ? serializeTable(data) : JSON.stringify(data));
        }

        const exposure = this.#rowExposure.get(data);
        // Записи адаптера заменяют строку целиком. Ссылки, переданные приложению,
        // копируем до первой уступки event loop.
        const rows: IQueryData[] = [];
        for (const key of keys) {
            const row = data[key]!;
            const snapshot = this.#sharedRows.has(row) ? this.#snapshotSharedRow(row) : row;
            if (!snapshot) {
                return save(serializeTable(data));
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
                const row = JSON.stringify(rows[index]);
                if (!row?.startsWith('{')) {
                    throw new TypeError('Строка таблицы должна сериализоваться в объект.');
                }
                chunk += `${JSON.stringify(keys[index])}:${row}`;
            }
            chunks.push(chunk);
            if (end < keys.length) {
                await yieldToLoop();
                if (this.#sharedTables.has(data) || exposure !== this.#rowExposure.get(data)) {
                    return save(serializeTable(data));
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
        const cache = this.getCachedFileData(tableName);
        const data = this.#unreadableTables.has(cache) ? undefined : this.#getRows(cache);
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
    #isKeyField(query: RowKeyFields, field: string): boolean {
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
     * @param keyFields Ключевые поля из запроса или схемы
     */
    #applyRules(query: IQuery, element: IQueryData | null, keyFields: RowKeyFields): void {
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
                if (this.#isKeyField(keyFields, field)) {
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
     * @param keyFields Ключевые поля из запроса или схемы
     * @returns Имя превышающего лимит ключевого поля или null
     */
    #findOversizedKeyField(
        query: IQuery,
        element: IQueryData | null,
        keyFields: RowKeyFields,
    ): string | null {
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
                if (!this.#isKeyField(keyFields, field)) {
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
    #pruneExpired(tableName: string, data: TFileData, ttl: TableTtl | null): void {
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
     * Применяет все поля фильтра. Для составной записи нужен полный ключ.
     * К строке, сохранённой под своим ID, можно обратиться по первичному ключу.
     *
     * @param updateData Дополнительная информация о запросе. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true, если операция выполнена без ошибок, в том числе когда по допустимому
     *   фильтру ничего не найдено. false при ошибке, включая неполный ключ составной записи.
     */
    public _update(updateData: IQuery): boolean {
        const { tableName } = updateData;
        const policy = this.#tablePolicy(tableName);
        if (policy === undefined) {
            return false;
        }
        const update = updateData.data;
        const select = updateData.query;
        const data = this.#readTable(tableName);
        if (data === null || !select) {
            return false;
        }
        const fields = this.#keyFields(updateData, policy);
        const key = this.#getMutationKey(fields, select, data);
        if (key === null) {
            return false;
        }
        this.#applyRules(updateData, update, fields);
        // Ключ из фильтра ищем по исходному значению, чтобы обновлять и строки с длинными ID.
        const oversized = this.#findOversizedKeyField(updateData, update, fields);
        if (oversized) {
            this._appContext?.logWarn(
                `FileAdapter: значение ключевого поля "${oversized}" превышает max правил модели — обновление отклонено.`,
            );
            return false;
        }
        const rowKey = this.#findRowKey(fields, select, data, key);
        const row = rowKey === null ? undefined : data[rowKey];
        if (
            rowKey !== null &&
            row !== undefined &&
            this.#matches(row, select, fields.primaryKeyName)
        ) {
            let merged = this.#mergeRow(row, update);
            if ('toJSON' in merged) {
                const prepared = this.#prepareRow(fields, key, merged);
                // Пользовательская сериализация может синхронно обратиться к этой же строке.
                if (
                    !prepared ||
                    data[rowKey] !== row ||
                    (rowKey !== key && Object.hasOwn(data, key))
                ) {
                    return false;
                }
                merged = prepared;
            }
            data[key] = merged;
            if (rowKey !== key) {
                delete data[rowKey];
            }
            this.#trackCopiedRow(merged);
            this.#mediaIndexes.delete(data);
            this.#update(tableName);
        }
        return true;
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
        const insert = insertData.data;
        if (policy === undefined || !isSerializableRow(insert)) {
            return this.insertFailed(insertData);
        }
        const fields = this.#keyFields(insertData, policy);
        this.#applyRules(insertData, insert, fields);
        // Обрезанный ключ нельзя найти по исходному значению при выборке.
        const oversized = this.#findOversizedKeyField(insertData, insert, fields);
        if (oversized) {
            this._appContext?.logWarn(
                `FileAdapter: значение ключевого поля "${oversized}" превышает max правил модели — вставка отклонена.`,
            );
            return this.insertFailed(insertData);
        }
        const idVal = insert[fields.primaryKeyName as string];
        const storageKey = this.#getStorageKey(fields, insert, idVal);
        if (storageKey === null) {
            return this.insertFailed(insertData);
        }
        if (
            (typeof idVal === 'string' && this.#isForbiddenKey(idVal)) ||
            this.#isForbiddenKey(storageKey)
        ) {
            this._appContext?.logError(`Попытка использовать запрещённый ключ: ${idVal}`);
            return this.insertFailed(insertData);
        }
        const prepared = 'toJSON' in insert ? this.#prepareRow(fields, storageKey, insert) : insert;
        if (!prepared) {
            return this.insertFailed(insertData);
        }
        const data = this.#readTable(tableName);
        if (data === null) {
            return this.insertFailed(insertData);
        }
        this.#pruneExpired(tableName, data, policy?.ttl ?? null);
        if (this.#findRowKey(fields, prepared, data, storageKey) !== null) {
            this._appContext?.logWarn(
                `FileAdapter: запись с ключом "${idVal}" в таблице "${tableName}" уже есть — вставка отклонена. Для изменения записи используйте update().`,
            );
            return false;
        }
        if (ownedDbQueries.has(insertData) && MEDIA_TABLES.has(tableName)) {
            data[storageKey] = { ...prepared };
            this.#trackCopiedRow(data[storageKey]);
        } else {
            data[storageKey] = prepared;
            this.#sharedRows.add(prepared);
            if (MEDIA_TABLES.has(tableName)) {
                this.#exposeTable(data);
            }
        }
        this.#mediaIndexes.delete(data);
        this.#update(tableName);
        return true;
    }

    /**
     * Выполняет DELETE-запрос.
     *
     * Применяет все поля фильтра. Для составной записи нужен полный ключ.
     * К строке, сохранённой под своим ID, можно обратиться по первичному ключу.
     *
     * @param removeData Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true, если операция выполнена без ошибок, в том числе когда по допустимому
     *   фильтру ничего не найдено. false при ошибке, включая неполный ключ составной записи.
     */
    public _remove(removeData: IQuery): boolean {
        const { tableName } = removeData;
        const policy = this.#tablePolicy(tableName);
        if (policy === undefined) {
            return false;
        }
        const remove = removeData.query;
        const data = this.#readTable(tableName);
        if (data === null || !remove) {
            return false;
        }
        const fields = this.#keyFields(removeData, policy);
        const key = this.#getMutationKey(fields, remove, data);
        if (key === null) {
            return false;
        }
        const rowKey = this.#findRowKey(fields, remove, data, key);
        const row = rowKey === null ? undefined : data[rowKey];
        if (
            rowKey !== null &&
            row !== undefined &&
            this.#matches(row, remove, fields.primaryKeyName)
        ) {
            this.#mediaIndexes.delete(data);
            delete data[rowKey];
            this.#update(tableName);
        }
        return true;
    }

    /** undefined означает неполный ключ. В этом случае нужен поиск по фильтру. */
    #selectInPrimaryKey(
        tableName: string,
        fields: RowKeyFields,
        where: IQueryData,
        isOne: boolean,
        content: TFileData,
    ): IModelRes | undefined {
        const primaryKey = fields.primaryKeyName;
        if (primaryKey === null) {
            return undefined;
        }
        const id = where[primaryKey];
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
        const key = this.#getStorageKey(fields, where, id, true);
        if (key === null) {
            return undefined;
        }
        const rowKey = this.#findRowKey(fields, where, content, key);
        if (rowKey === null) {
            return { status: false };
        }
        const row = content[rowKey];
        if (
            !row ||
            (key === id && key.includes(':') && !this.#matchesLegacyId(row, primaryKey, key)) ||
            !this.#matches(row, where, primaryKey)
        ) {
            return { status: false };
        }
        if (rowKey !== key) {
            content[key] = row;
            delete content[rowKey];
            this.#mediaIndexes.delete(content);
            this.#update(tableName);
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
     *   не найдено, { status: false, error } при сбое чтения или повреждении файла.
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
        if (content === null) {
            return { status: false, error: TABLE_READ_ERROR };
        }
        this.#pruneExpired(tableName, content, policy?.ttl ?? null);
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
        const fields = this.#keyFields(selectData, policy);
        const byKey = this.#selectInPrimaryKey(tableName, fields, where, isOne, content);
        if (byKey) {
            return this.#exposeSelection(content, tableName, byKey);
        }
        if (
            isOne &&
            MEDIA_TABLES.has(tableName) &&
            ownedDbQueries.has(where) &&
            this.#hasOwnedRows(tableName, content)
        ) {
            return this.#selectMedia(content, where.platform as string, where.path as string);
        }
        return this.#exposeSelection(
            content,
            tableName,
            this.#scan(content, where, isOne, fields.primaryKeyName),
        );
    }

    #scan(
        content: TFileData,
        where: IQueryData,
        isOne: boolean,
        primaryKey: IQuery['primaryKeyName'],
    ): IModelRes {
        const id = primaryKey === null ? undefined : where[primaryKey];
        const legacyKey =
            (typeof id === 'string' && id !== '') || typeof id === 'number'
                ? String(id)
                : undefined;
        const matches: IQueryData[] = [];
        for (const key in content) {
            const row = content[key];
            if (!row) {
                continue;
            }
            // Старая строка может хранить ID только в ключе JSON.
            const resolvedKey =
                key === legacyKey && primaryKey !== null && row[primaryKey] === undefined
                    ? primaryKey
                    : undefined;
            if (!this.#matches(row, where, resolvedKey)) {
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
     * @returns Данные таблицы из кэша либо JSON-файла. При сбое чтения возвращает отдельный пустой объект.
     */
    public getFileData(tableName: string): TFileData {
        if (this.#tablePolicy(tableName) === undefined) {
            throw new TypeError('Недопустимое имя таблицы');
        }
        const data = this.#loadTable(tableName);
        if (data === null) {
            return {};
        }
        this.#exposeTable(data);
        return data;
    }

    #readTable(tableName: string): TFileData | null {
        if (this.getFileData === FileAdapter.prototype.getFileData) {
            return this.#loadTable(tableName);
        }
        const data = this.getFileData(tableName);
        // Переопределённый getFileData может вернуть пустой объект из super.getFileData при сбое.
        return this.#unreadableTables.has(this.#cacheForTable(tableName)) ? null : data;
    }

    #loadTable(tableName: string): TFileData | null {
        const cache = this.#cacheForTable(tableName);
        const cachedRows = this.#getRows(cache);
        if (cache.isFileRead && cachedRows !== undefined) {
            return cachedRows;
        }
        const file = resolve(this.#storageDirectory(), tableName + '.json');
        const pending = writesByContext.get(this._appContext)?.get(file);
        if (pending) {
            // Отдельная запись кэша не наследует таймеры и состояние закрытия предшественника.
            cache.data = pending.data;
            cache.isFileRead = true;
            this.#unreadableTables.delete(cache);
            return pending.data;
        }
        let fileInfo: Stats | undefined;
        try {
            fileInfo = statSync(file, { throwIfNoEntry: false });
        } catch (error) {
            return this.#failTableRead(cache, file, 'Не удалось получить сведения о файле.', error);
        }
        if (!fileInfo) {
            const rows = cachedRows ?? {};
            if (cachedRows === undefined) {
                cache.data = rows;
            }
            cache.isFileRead = true;
            this.#unreadableTables.delete(cache);
            return rows;
        }
        if (!fileInfo.isFile()) {
            return this.#failTableRead(cache, file, 'Путь таблицы указывает не на файл.');
        }

        this.#logTableFileWarnings(file, fileInfo);
        // Нулевая версия обозначает кэш без снимка, даже если mtime файла равен нулю.
        if (
            cachedRows !== undefined &&
            cache.version !== 0 &&
            cache.version >= fileInfo.mtimeMs &&
            !this.#unreadableTables.has(cache)
        ) {
            if (!this.#ownedTables.has(cache)) {
                this.#exposeTable(cachedRows);
            }
            this.setCachedFileData(
                tableName,
                this.#createCache(cachedRows, fileInfo.mtimeMs, true),
            );
            return cachedRows;
        }

        const read = freadSync(file);
        if (!read.success || read.data === undefined) {
            return this.#failTableRead(cache, file, 'Не удалось прочитать файл.', read.error);
        }
        let rows: unknown;
        try {
            rows = JSON.parse(read.data);
        } catch {
            // Сообщение JSON.parse может содержать значения из таблицы.
            return this.#failTableRead(cache, file, 'Некорректный JSON.');
        }
        if (!isFileData(rows)) {
            return this.#failTableRead(cache, file, 'Ожидался объект с записями таблицы.');
        }
        this.setCachedFileData(tableName, this.#createCache(rows, fileInfo.mtimeMs, true));
        return rows;
    }

    #failTableRead(cache: IDBFileInfo, file: string, reason: string, error?: unknown): null {
        // Даже непустой снимок старой версии нельзя записывать поверх непрочитанного файла.
        this.#unreadableTables.add(cache);
        this._appContext.logError(TABLE_READ_ERROR, { file, reason, error });
        return null;
    }

    #logTableFileWarnings(file: string, fileInfo: Stats): void {
        // Порог учитывает гранулярность mtime и запись файлов при инициализации.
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
     * При повторном close, отсутствии данных или сбое чтения метод только
     * дожидается уже запущенной записи.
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
