import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { defaultSaveFileData, saveJsonFile } from '../../../core/AppContext';
import { Base } from '../Base/Base';
import type { IDbTableSchema } from '../../../models/db/schema';
import { AppContext } from '../../../core/AppContext';
import { IDatabaseInfo } from '../../../core/interfaces/IBot';
import { IQuery, IQueryData } from '../../../models/db/QueryData';
import { IModelRes } from '../../../models/interface/IModel';
import { isPromise } from '../../../utils/isPromise';
import { Text } from '../../../utils/standard/Text';
import { freadSync, getFileInfoSync, keysCount } from '../../../utils/standard/util';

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
     * Идентификатор тайм-аута для принудительного (force) сохранения (не реже 1 раза в 3 минуты).
     * Страхует отложенное сохранение: записывает таблицу, если его окно не закрылось из-за
     * долго блокирующего цикл событий кода.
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
// Принудительное сохранение — через 3 минуты, если отложенное окно не закрылось (цикл событий был занят).
const FORCE_DELAY_SAVE_TIME = 60 * 1000 * 3;
// Порог детекции внешних изменений файла (multi-process доступ): перекрывает
// гранулярность mtime файловой системы и запись «своих» таблиц в момент
// инициализации приложения — без него warn ложно срабатывал на файлы,
// созданные за секунды до запуска адаптера.
const EXTERNAL_CHANGE_GRACE_MS = 5000;

const SAVE_CHUNK_ROWS = 500;
const MEDIA_TABLES = new Set(['ImageTokens', 'SoundTokens']);

const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype'];
const EMPTY_UNIQUE_KEYS: readonly string[] = [];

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
 * - записи отложенные: таблица сохраняется через 500 мс после первой записи (под нагрузкой —
 *   каждые 500 мс), принудительно — не реже раза в 3 минуты;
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

    /**
     * Незавершённые (in-flight) записи по таблицам.
     *
     * `#update()` пишет файл на диск асинхронно (fire-and-forget), и `close()`
     * должен дождаться выполняемых записей — иначе graceful shutdown убьёт
     * процесс раньше, и последние изменения потеряются.
     * Ключ — имя таблицы, значение — промис выполняемой записи.
     * @private
     */
    #inFlightSaves = new Map<string, Promise<boolean>>();
    #queuedSaves = new Set<string>();

    #mediaIndexes = new WeakMap<TFileData, Map<string, Map<string, IQueryData>>>();
    #ownedTables = new WeakMap<IDBFileInfo, TFileData>();
    #sharedTables = new WeakSet<TFileData>();
    #sharedRows = new WeakSet<IQueryData>();
    #rowExposure = new WeakMap<TFileData, number>();
    /** TTL-политики из `ensureSchema`: устаревшие строки удаляются при обращении. */
    #ttlTables = new Map<string, { field: string; seconds: number }>();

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
        this.#adapterStartedAtMs = Date.now();
        super.init(appContext);
    }

    /**
     * Подключение к файловой БД с side-effect: предзагрузка таблиц
     * UsersData/SoundTokens/ImageTokens (override), чтобы избежать
     * одновременного чтения одного файла под нагрузкой.
     * @returns true — файловая БД всегда доступна
     */
    connect(): Promise<boolean> | boolean {
        // Предварительная загрузка данных из файлов при подключении,
        // чтобы избежать одновременного чтения одного файла под нагрузкой
        this.#readTable('UsersData');
        this.#readTable('SoundTokens');
        this.#readTable('ImageTokens');
        return true;
    }

    /**
     * Сохраняет TTL-политики таблиц: FileAdapter удаляет устаревшие строки сам
     * при чтении и записи, как TTL-индекс MongoDB.
     *
     * Обновляются только переданные таблицы: частичный вызов (например, store
     * истории передаёт одну свою таблицу) не сбрасывает политики остальных.
     * @param tables Описание таблиц из `DB_TABLES_SCHEMA` и `appConfig.dbTables`
     * @returns `true` — файловой БД схема не нужна
     */
    public ensureSchema(tables: readonly IDbTableSchema[]): boolean {
        for (const table of tables) {
            if (table.ttl) {
                this.#ttlTables.set(table.tableName, {
                    field: table.ttl.field,
                    seconds: table.ttl.seconds,
                });
            } else {
                this.#ttlTables.delete(table.tableName);
            }
        }
        return true;
    }

    /**
     * Сохранение данных в кэш (в памяти)
     * @param tableName Имя таблицы
     * @param data Сохраняемые данные
     */
    setCachedFileData(tableName: string, data: IDBFileInfo | undefined): void {
        const databaseInfo = this.databaseInfo;
        if (databaseInfo) {
            if (data === undefined) {
                databaseInfo[tableName] = undefined;
            } else {
                const timeOutId = databaseInfo[tableName]?.timeOutId;
                databaseInfo[tableName] = data;
                // Из-за асинхронности data может не содержать timeOutId, хотя он уже
                // установлен предыдущим вызовом #update(): перезапись затерла бы
                // идентификатор таймера, и lazy-сохранение перестало бы сбрасываться
                // (утечка отложенных таймеров). Восстанавливаем его поверх новых данных.
                if (data.timeOutId === undefined && timeOutId !== undefined) {
                    databaseInfo[tableName].timeOutId = timeOutId;
                }
            }
        } else if (data === undefined) {
            this.#cachedFileData[tableName] = undefined;
        } else {
            this.#cachedFileData[tableName] = data;
        }
    }

    /**
     * Получение данных из кэша (в памяти)
     * @param tableName Имя таблицы
     */
    getCachedFileData(tableName: string): IDBFileInfo {
        const databaseInfo = this.databaseInfo;
        if (databaseInfo) {
            if (!databaseInfo[tableName]) {
                databaseInfo[tableName] = this.#createCache({}, 0, false);
            }
            return databaseInfo[tableName];
        }
        this.#cachedFileData ??= {};
        return (this.#cachedFileData[tableName] ??= this.#createCache({}, 0, false));
    }

    /**
     * Сохраняет значение поля в кэш таблицы (в памяти)
     * @param tableName Имя таблицы
     * @param field Поле, в которое происходит сохранение
     * @param data Данные для сохранения
     * @private
     */
    #setCachedFileData<T extends keyof IDBFileInfo = keyof IDBFileInfo>(
        tableName: string,
        field: T,
        data: IDBFileInfo[T],
    ): void {
        const cachedData = this.getCachedFileData(tableName);
        cachedData[field] = data;
        this.setCachedFileData(tableName, cachedData);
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
        return FORBIDDEN_KEYS.includes(key);
    }

    /**
     * Поля составного ключа запроса (без самого первичного ключа).
     * Если первичного ключа среди них нет, возвращается исходный массив запроса
     * без копии; пустой список — общая константа.
     * @param query Запрос: источник схемы ключа
     * @returns Поля составного ключа
     */
    #getUniqueKeys(query: IQuery): readonly string[] {
        const uniqueKeys = query.uniqueKeys;
        if (!uniqueKeys || uniqueKeys.length === 0) {
            return EMPTY_UNIQUE_KEYS;
        }
        const primaryKeyName = query.primaryKeyName;
        if (typeof primaryKeyName !== 'string' || !uniqueKeys.includes(primaryKeyName)) {
            return uniqueKeys;
        }
        return uniqueKeys.filter((key) => key !== primaryKeyName);
    }

    /**
     * Ключ строки в JSON-файле. Без uniqueKeys — значение первичного ключа
     * (формат прежних версий). С uniqueKeys — значения полей составного ключа
     * и первичного ключа через «:», например `telegram:42` для UsersData.
     * @returns Ключ строки или null, если значения первичного ключа нет
     */
    #getStorageKey(query: IQuery, values: IQueryData | null): string | null {
        if (!values) {
            return null;
        }
        const idVal = values[query.primaryKeyName as string];
        if (idVal === undefined || idVal === null || idVal === '') {
            return null;
        }
        const uniqueKeys = this.#getUniqueKeys(query);
        if (uniqueKeys.length === 0) {
            return String(idVal);
        }
        const firstValue = values[uniqueKeys[0]!];
        if (firstValue === undefined || firstValue === null) {
            // Без значения составного поля ключ однозначно не построить —
            // работаем по первичному ключу, как в прежних версиях.
            return String(idVal);
        }
        let compositeKey = String(firstValue);
        for (let i = 1; i < uniqueKeys.length; i++) {
            const value = values[uniqueKeys[i]!];
            if (value === undefined || value === null) {
                return String(idVal);
            }
            compositeKey += `:${String(value)}`;
        }
        return `${compositeKey}:${String(idVal)}`;
    }

    /**
     * Находит ключ существующей строки. Строки, записанные до появления
     * составного ключа, лежат под значением первичного ключа (`42`): если такая
     * строка принадлежит той же записи (совпадают поля составного ключа), она
     * переносится под новый ключ (`telegram:42`) — данные пользователей
     * сохраняются при обновлении без ручной миграции.
     * @returns Ключ строки или null, если запись не найдена
     */
    #resolveRowKey(query: IQuery, values: IQueryData | null, data: TFileData): string | null {
        const key = this.#getStorageKey(query, values);
        if (key === null || this.#isForbiddenKey(key)) {
            return null;
        }
        if (Object.hasOwn(data, key)) {
            return key;
        }
        const uniqueKeys = this.#getUniqueKeys(query);
        const legacyKey = String(values?.[query.primaryKeyName as string]);
        if (!uniqueKeys.length || legacyKey === key || !Object.hasOwn(data, legacyKey)) {
            return null;
        }
        const legacyRow = data[legacyKey];
        if (!legacyRow || uniqueKeys.some((field) => legacyRow[field] !== values?.[field])) {
            // Строка принадлежит другой записи (другой платформе) — это не наша запись.
            return null;
        }
        data[key] = legacyRow;
        delete data[legacyKey];
        this.#mediaIndexes.delete(data);
        this.#update(query.tableName);
        return key;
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
            if (
                !Object.hasOwn(descriptor, 'value') ||
                (value !== null && typeof value === 'object') ||
                typeof value === 'function' ||
                typeof value === 'bigint'
            ) {
                return null;
            }
            if (descriptor.enumerable) {
                copy[field] = value;
            }
        }
        return copy;
    }

    async #saveTable(tableName: string, data: TFileData): Promise<boolean> {
        const context = this._appContext;
        const fileName = `${tableName}.json`;
        if (
            context.saveFileData !== defaultSaveFileData ||
            !this.#hasOwnedRows(tableName, data) ||
            Array.isArray(data) ||
            Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON')
        ) {
            return context.saveFileData(fileName, data);
        }
        const keys = Object.keys(data);
        if (keys.length <= SAVE_CHUNK_ROWS) {
            return context.saveFileData(fileName, data);
        }

        const exposure = this.#rowExposure.get(data);
        // Записи адаптера заменяют строку целиком. Ссылки, переданные приложению,
        // копируем до первой уступки event loop.
        const rows: IQueryData[] = [];
        for (const key of keys) {
            const row = data[key]!;
            const snapshot = this.#sharedRows.has(row) ? this.#snapshotSharedRow(row) : row;
            if (!snapshot) {
                return context.saveFileData(fileName, data);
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
                    return context.saveFileData(fileName, data);
                }
            }
        }
        chunks.push('}');
        return saveJsonFile(context.appConfig, fileName, chunks.join(''), (message, meta) => {
            context.logError(message, meta);
        });
    }

    #queueSave(tableName: string): void {
        if (this.#queuedSaves.has(tableName)) {
            return;
        }
        const save = async (): Promise<boolean> => {
            this.#queuedSaves.delete(tableName);
            const data = this.#getRows(this.getCachedFileData(tableName));
            return data ? this.#saveTable(tableName, data) : false;
        };
        const previous = this.#inFlightSaves.get(tableName);
        if (previous) {
            this.#queuedSaves.add(tableName);
        }
        const write = (previous ? previous.then(save, save) : save())
            .catch((error: unknown) => {
                this._appContext.logError('Произошла ошибка при записи таблицы FileAdapter.', {
                    tableName,
                    error,
                });
                return false;
            })
            .finally(() => {
                if (this.#inFlightSaves.get(tableName) === write) {
                    this.#inFlightSaves.delete(tableName);
                }
            });
        this.#inFlightSaves.set(tableName, write);
    }

    /**
     * Сохраняет данные
     * @param tableName Название таблицы
     * @param force Флаг принудительного сохранения
     * @private
     */
    #update(tableName: string, force: boolean = false): void {
        // data не нужен, так как все данные редактируются в объекте по ссылке
        const cb = (): void => {
            this.#queueSave(tableName);
            this.#setCachedFileData(tableName, 'timeOutId', null);
            const forceTimeOutId = this.getCachedFileData(tableName).forceTimeOutId;
            if (forceTimeOutId) {
                clearTimeout(forceTimeOutId);
                this.#setCachedFileData(tableName, 'forceTimeOutId', null);
            }
        };
        if (force) {
            const timeOutId = this.getCachedFileData(tableName).timeOutId;
            if (timeOutId) {
                clearTimeout(timeOutId);
            }
            cb();
            return;
        }
        // Окно не переносится новыми записями: под непрерывной нагрузкой таблица уходит
        // на диск каждые 500 мс. Перенос окна каждой записью откладывал бы сохранение
        // до принудительного таймера — на 3 минуты.
        if (!this.getCachedFileData(tableName).timeOutId) {
            this.#setCachedFileData(
                tableName,
                'timeOutId',
                setTimeout(cb, LAZY_DELAY_SAVE_TIME).unref(),
            );
        }
        if (!this.getCachedFileData(tableName).forceTimeOutId) {
            this.#setCachedFileData(
                tableName,
                'forceTimeOutId',
                setTimeout(cb, FORCE_DELAY_SAVE_TIME).unref(),
            );
        }
    }

    #clearTimeOutFileData(tableName: string): {
        timeOutId?: ReturnType<typeof setTimeout> | null;
        forceTimeOutId?: ReturnType<typeof setTimeout> | null;
    } {
        const timeOutId = this.getCachedFileData(tableName).timeOutId;
        if (timeOutId) {
            clearTimeout(timeOutId);
            this.#setCachedFileData(tableName, 'timeOutId', null);
        }
        const forceTimeOutId = this.getCachedFileData(tableName).forceTimeOutId;
        if (forceTimeOutId) {
            clearTimeout(forceTimeOutId);
            this.#setCachedFileData(tableName, 'forceTimeOutId', null);
        }
        // exactOptionalPropertyTypes: поля возвращаемого объекта заполняем только
        // теми таймерами, которые реально были установлены.
        const result: {
            timeOutId?: ReturnType<typeof setTimeout> | null;
            forceTimeOutId?: ReturnType<typeof setTimeout> | null;
        } = {};
        if (timeOutId !== undefined) {
            result.timeOutId = timeOutId;
        }
        if (forceTimeOutId !== undefined) {
            result.forceTimeOutId = forceTimeOutId;
        }
        return result;
    }

    /**
     * Принудительно сохраняет данные таблицы в файл и дожидается завершения записи.
     * @param tableName Имя таблицы
     * @private
     */
    async #forceSave(tableName: string): Promise<void> {
        this.#clearTimeOutFileData(tableName);
        this.#queueSave(tableName);
        const write = this.#inFlightSaves.get(tableName);
        if (write) {
            await write;
        }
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
        for (const [field, value] of Object.entries(update ?? {})) {
            // Прототипные ключи не мержим: update.data может нести значения из
            // payload, а подмена прототипа строки в кэше читается всеми select-ами
            // (симметрично защите Mongo-адаптера в #isSafeMongoQuery).
            if (value !== undefined && !this.#isForbiddenKey(field)) {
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
     */
    #pruneExpired(tableName: string, data: TFileData): void {
        const ttl = this.#ttlTables.get(tableName);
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
        const update = updateData.data;
        const select = updateData.query;
        const data = this.#readTable(updateData.tableName);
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
                const rowKey = this.#resolveRowKey(updateData, select, data);
                const row = rowKey === null ? undefined : data[rowKey];
                if (rowKey !== null && row !== undefined) {
                    // Одиночный ключ сохраняет прежнюю семантику: запись ищется
                    // по нему без проверки типов/полей. Дополнительные поля
                    // условия обязаны совпасть — как в `_select`.
                    if (keysCount(select) > 1 && !this.#matches(row, select)) {
                        return true;
                    }
                    const merged = this.#mergeRow(row, update);
                    data[rowKey] = merged;
                    this.#sharedRows.add(merged);
                    this.#mediaIndexes.delete(data);
                    this.#update(updateData.tableName);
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
        const insert = insertData.data;
        const data = this.#readTable(insertData.tableName);
        this.#pruneExpired(insertData.tableName, data);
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
            const idVal = insert[insertData.primaryKeyName as string] as string;
            if (idVal) {
                if (this.#isForbiddenKey(idVal)) {
                    this._appContext?.logError(`Попытка использовать запрещённый ключ: ${idVal}`);
                    return false;
                }
                // Как SQL при занятом первичном ключе: add() не перезаписывает запись молча.
                if (this.#resolveRowKey(insertData, insert, data) !== null) {
                    this._appContext?.logWarn(
                        `FileAdapter: запись с ключом "${idVal}" в таблице "${insertData.tableName}" уже есть — вставка отклонена. Для изменения записи используйте update().`,
                    );
                    return false;
                }
                const storageKey = this.#getStorageKey(insertData, insert) ?? idVal;
                if (fileMediaQueries.has(insertData) && MEDIA_TABLES.has(insertData.tableName)) {
                    data[storageKey] = { ...insert };
                    this.#sharedRows.add(data[storageKey]);
                } else {
                    data[storageKey] = insert;
                    this.#sharedRows.add(insert);
                    if (MEDIA_TABLES.has(insertData.tableName)) {
                        this.#exposeTable(data);
                    }
                }
                this.#mediaIndexes.delete(data);
                this.#update(insertData.tableName);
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
        const remove = removeData.query;
        const data = this.#readTable(removeData.tableName);
        if (remove) {
            const idVal = remove[removeData.primaryKeyName as string] as string;
            if (idVal !== undefined) {
                if (this.#isForbiddenKey(idVal)) {
                    this._appContext?.logError(`Попытка использовать запрещённый ключ: ${idVal}`);
                    return false;
                }
                const rowKey = this.#resolveRowKey(removeData, remove, data);
                const row = rowKey === null ? undefined : data[rowKey];
                if (rowKey !== null && row !== undefined) {
                    if (keysCount(remove) > 1 && !this.#matches(row, remove)) {
                        return true;
                    }
                    this.#mediaIndexes.delete(data);
                    delete data[rowKey];
                    this.#update(removeData.tableName);
                }
                return true;
            }
        }
        return false;
    }

    /**
     * Получение данных по уникальному ключу
     * @param selectData Информация о запросе: название таблицы и имя первичного ключа
     * @param where Условие выборки — объект с полями, среди которых ищется первичный ключ
     * @param isOne Определяет, нужно ли вернуть только 1 найденную запись (объект), либо массив с ней
     * @param content Данные таблицы (ключ — первичный ключ записи), среди которых идёт поиск
     * @private
     */
    #selectInPrimaryKey(
        selectData: IQuery,
        where: IQueryData,
        isOne: boolean = false,
        content: TFileData = {},
    ): IModelRes {
        const whereKey = where[selectData.primaryKeyName as string];
        // Запись и удаление по зарезервированным ключам уже защищены #isForbiddenKey;
        // чтение защищаем тоже: content['__proto__'] возвращает Object.prototype,
        // и пользователь с таким platform-id ошибочно считался «найденным»,
        // из-за чего его данные потом молча не сохранялись.
        if (typeof whereKey === 'string' && this.#isForbiddenKey(whereKey)) {
            this._appContext?.logError(`Попытка использовать запрещённый ключ: ${whereKey}`);
            return { status: false };
        }
        const rowKey =
            typeof whereKey === 'string' || typeof whereKey === 'number'
                ? this.#resolveRowKey(selectData, where, content)
                : null;
        const row = rowKey === null ? undefined : content[rowKey];
        if (!row) {
            return {
                status: false,
            };
        }
        if (keysCount(where) > 1 && !this.#matches(row, where)) {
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
     * Файловый адаптер поддерживает только точное совпадение значений. Условия с операторами
     * (например, $gt, $in) не поддерживаются: значение-объект не совпадёт с полем, выборка будет пустой.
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
        const content = this.#readTable(tableName);
        this.#pruneExpired(tableName, content);
        if (!where) {
            if (!isOne) {
                this.#exposeTable(content);
                return { status: true, data: content };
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
        const whereKey = where[selectData.primaryKeyName as string];
        if (whereKey && this.#getUniqueKeys(selectData).every((key) => where[key] != null)) {
            return this.#exposeSelection(
                content,
                tableName,
                this.#selectInPrimaryKey(selectData, where, isOne, content),
            );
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

    #matches(row: IQueryData, where: IQueryData): boolean {
        for (const field in where) {
            const value = where[field];
            // undefined в фильтре — незаполненное условие; строка с отсутствующим
            // полем ему не соответствует (иначе selectOne по пустому ключу читал бы
            // первую строку таблицы). Легаси-строки ищутся без этого поля: Model
            // не добавляет undefined в условие.
            if (!Object.hasOwn(row, field) || row[field] !== value) {
                return false;
            }
        }
        return true;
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
        const cache = this.getCachedFileData(tableName);
        if (cache.isFileRead) {
            return this.#getRows(cache) as TFileData;
        }
        const path = this._appContext?.appConfig.json;
        const file = `${path}/${tableName}.json`;
        // Так как именно модель управляет файлом, то не нужно постоянно обращаться к файлу, так как извне никто не может поменять содержимое. По крайней мере не должен!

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
            this.#setCachedFileData(tableName, 'isFileRead', true);
            return this.#getRows(this.getCachedFileData(tableName)) as TFileData;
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
        const result = super.destroy();
        if (isPromise(result)) {
            await result.catch((e: Error) => {
                this._appContext?.logError(`FileAdapter:destroy(): ${e.message}`, { error: e });
            });
        }
        // databaseInfo адаптера не сбрасывается в Base.destroy(); при замене
        // адаптера используется захваченный старый объект (this.databaseInfo),
        // поэтому таблицы собираем из обоих хранилищ кэша. Запись
        // форсируется для всех таблиц, а не только с живыми таймерами: иначе
        // изменения между окнами дебаунса потерялись бы при завершении процесса.
        const databaseInfo = this.databaseInfo;
        const tableNames = new Set<string>([
            ...Object.keys(this.#cachedFileData),
            ...(databaseInfo ? Object.keys(databaseInfo) : []),
        ]);
        await Promise.all([...tableNames].map((tableName) => this.close(tableName)));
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
        const cached = this.getCachedFileData(tableName);
        const hasData = Object.keys(this.#getRows(cached) ?? {}).length > 0;
        if (cached.isFileRead || hasData) {
            await this.#forceSave(tableName);
        } else {
            const inFlight = this.#inFlightSaves.get(tableName);
            if (inFlight) {
                await inFlight;
            }
        }
        this.setCachedFileData(tableName, undefined);
    }
}
