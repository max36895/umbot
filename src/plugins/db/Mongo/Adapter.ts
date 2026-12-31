import { Base } from '../Base/Base';
import { AppContext } from '../../../core/AppContext';
import { IAppDB } from '../../../core/interfaces/IAppContext';
import { IDatabaseInfo } from '../../../core/interfaces/IBot';
import { IQuery, IQueryData } from '../../../models/db/QueryData';
import { IDbTableSchema } from '../../../models/db/schema';
import { IModelRes, TQueryCb } from '../../../models/interface/IModel';
import { Text } from '../../../utils/standard/Text';
import type { MongoClient, MongoClientOptions, Db, Document, Filter, OptionalId } from 'mongodb';

/**
 * Тип модуля mongodb, получаемого через ленивую загрузку (`import('mongodb')`).
 */
type TMongoModule = typeof import('mongodb');

/**
 * Приводит хост из конфигурации к виду, который принимает драйвер MongoDB:
 * `localhost:27017` → `mongodb://localhost:27017`. Строки со схемой
 * `mongodb://` и `mongodb+srv://` возвращаются как есть.
 * @param host Хост из appConfig.db.host
 * @returns Строка подключения MongoDB
 */
function normalizeMongoHost(host: string): string {
    const value = (host || '').trim();
    if (!value) {
        return 'mongodb://localhost:27017';
    }
    if (/^mongodb(?:\+srv)?:\/\//i.test(value)) {
        return value;
    }
    return `mongodb://${value}`;
}

/**
 * Интерфейс для сохранения информации работы базы данных
 */
export interface IMongoDbInfo extends IDatabaseInfo {
    /**
     * Клиент подключения
     */
    mongoClient: MongoClient | null;
    /**
     * Само подключение
     */
    mongoConnect: MongoClient | null;
}

/**
 * Адаптер для работы с базой данных MongoDB.
 *
 * Пакет `mongodb` — опциональная peer-зависимость: адаптер загружает его лениво
 * при первом подключении (`import('mongodb')`), поэтому проектам без MongoDB
 * устанавливать драйвер не нужно. Установка: `npm install mongodb@^7.9.1`.
 *
 * TTL из `ensureSchema` обслуживает сам MongoDB: адаптер создаёт TTL-индекс,
 * а документы удаляет сервер, без фонового таймера в приложении. Повторный
 * `ensureSchema` с частью таблиц не сбрасывает TTL-политики остальных таблиц.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { MongoAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot();
 * // Хост можно указывать без схемы — адаптер добавит mongodb:// сам.
 * bot.use(new MongoAdapter({ host: 'localhost', user: 'root', pass: 'secret', database: 'bot' }));
 * ```
 *
 * @group Адаптеры баз данных
 */
export class MongoAdapter extends Base<IMongoDbInfo> {
    /**
     * Формат базы данных
     */
    dbFormat: string = 'mongodb';

    constructor(options?: IAppDB) {
        super(options);
    }

    /**
     * Кэш лениво загруженного модуля mongodb.
     * Загружается только при реальном подключении, чтобы пользователи,
     * которым Mongo не нужен, не устанавливали его.
     */
    #mongoModule: TMongoModule | null = null;

    // Соединение принадлежит экземпляру дольше, чем его регистрация в контексте.
    readonly #connection: IMongoDbInfo = { mongoClient: null, mongoConnect: null };

    /** Общий промис идущего connect(): дедуп конкурентных вызовов. */
    #connectInFlight: Promise<boolean> | null = null;

    /**
     * TTL-поля таблиц из `ensureSchema`. MongoDB удаляет документы только по
     * BSON Date, поэтому строку/epoch из модели адаптер приводит к Date.
     */
    #ttlFields = new Map<string, string>();

    /**
     * Лениво загружает модуль mongodb (один раз) и кэширует его.
     *
     * `mongodb` объявлен как опциональная peer-зависимость: он нужен только тем,
     * кто реально использует `MongoAdapter`. Статический `import` в шапке файла
     * заставил бы Node требовать пакет у всех, кто импортирует `umbot/plugins`,
     * даже при использовании только `FileAdapter`. Поэтому модуль подгружается
     * динамически в момент первого подключения.
     *
     * @returns Загруженный модуль mongodb
     * @throws Если пакет не установлен — понятная ошибка с инструкцией по установке
     * @protected
     */
    protected async _loadMongo(): Promise<TMongoModule> {
        if (this.#mongoModule) {
            return this.#mongoModule;
        }
        try {
            this.#mongoModule = await import('mongodb');
            return this.#mongoModule;
        } catch (err) {
            throw new Error(
                'MongoAdapter: пакет "mongodb" не установлен. Он является опциональной ' +
                    'peer-зависимостью umbot. Установите его командой npm install mongodb@^7.9.1. ' +
                    `Исходная ошибка: ${(err as Error).message}`,
                { cause: err },
            );
        }
    }

    /**
     * Метод инициализации плагина.
     * Вызывается один раз при подключении через `bot.use()`.
     * @param appContext Контекст приложения
     */
    init(appContext: AppContext): void {
        if (this._dbOptions) {
            const dbConfig = (appContext.appConfig.db ??= {
                host: '',
                user: '',
                pass: '',
                database: '',
            });
            dbConfig.host = this._dbOptions.host || dbConfig.host;
            dbConfig.database = this._dbOptions.database || dbConfig.database;
            // exactOptionalPropertyTypes: опциональные поля заполняем только
            // реальными значениями, не протаскивая undefined в конфиг.
            const dbUser = this._dbOptions.user || dbConfig.user;
            if (dbUser !== undefined) {
                dbConfig.user = dbUser;
            }
            const dbPass = this._dbOptions.pass || dbConfig.pass;
            if (dbPass !== undefined) {
                dbConfig.pass = dbPass;
            }
            const dbOptions = this._dbOptions.options || dbConfig.options;
            if (dbOptions !== undefined) {
                dbConfig.options = dbOptions;
            }
        }
        super.init(appContext);
        this.databaseInfo = this.#connection;
    }

    /**
     * Формирует опции подключения к MongoDB из конфига приложения.
     * @param mongo Лениво загруженный модуль mongodb
     * @returns Опции клиента MongoDB
     * @protected
     */
    protected _buildConnectOptions(mongo: TMongoModule): MongoClientOptions {
        const dbConfig = this._appContext.appConfig.db!;
        const options: MongoClientOptions = {
            timeoutMS: 3000,
            serverSelectionTimeoutMS: 2000,
            connectTimeoutMS: 2000,
            socketTimeoutMS: 2000,
            maxPoolSize: 50,
            ...dbConfig.options,
            serverApi: {
                version: mongo.ServerApiVersion.v1,
                strict: true,
                deprecationErrors: true,
                ...(dbConfig.options?.serverApi as object),
            },
        };

        if (dbConfig.user) {
            const auth: { username: string; password?: string } = {
                username: dbConfig.user,
            };
            // exactOptionalPropertyTypes: без пароля поле не заполняем вовсе.
            if (dbConfig.pass !== undefined) {
                auth.password = dbConfig.pass;
            }
            options.auth = auth;
        }
        return options;
    }

    /**
     * Закрывает предыдущее соединение, если оно было сохранено в databaseInfo.
     * Это предотвращает утечку соединений при повторных вызовах connect().
     * @protected
     */
    protected async _closePreviousClient(): Promise<void> {
        const databaseInfo = this.databaseInfo;
        const oldClient = databaseInfo?.mongoClient;
        if (oldClient) {
            await oldClient.close(true).catch(() => {});
            if (databaseInfo) {
                databaseInfo.mongoClient = null;
                databaseInfo.mongoConnect = null;
            }
        }
    }

    /**
     * Выполняет до двух попыток подключения с проверкой живучести соединения.
     * Каждая попытка создаёт НОВЫЙ клиент — после неудачного connect() MongoClient
     * переходит в состояние "closed" и его нельзя переиспользовать.
     * @param mongo Лениво загруженный модуль mongodb
     * @param options Опции подключения
     * @returns Пара {client, connect} при успехе
     * @throws Последняя ошибка, если все попытки провалились
     * @protected
     */
    protected async _attemptConnect(
        mongo: TMongoModule,
        options: MongoClientOptions,
    ): Promise<{ client: MongoClient; connect: MongoClient }> {
        let lastError: Error | null = null;
        for (let tryNum = 0; tryNum < 2; tryNum++) {
            const client = new mongo.MongoClient(
                normalizeMongoHost(this._appContext.appConfig.db!.host),
                options,
            );
            try {
                const connected = await client.connect();
                // Проверяем подключение сразу после установки
                if (await this.isConnectedWith(client)) {
                    return { client, connect: connected };
                }
                // Соединение видимо "мёртвое" — пробуем ещё раз
                lastError = new Error('Failed to verify database connection');
                await client.close(true).catch(() => {});
            } catch (e) {
                lastError = e as Error;
                await client.close(true).catch(() => {});
                if (tryNum === 0) {
                    // Небольшая пауза перед повторной попыткой; без unref, потому что
                    // connect() ждёт эту паузу.
                    await new Promise((resolve) => {
                        setTimeout(resolve, 2000);
                    });
                }
            }
        }
        throw lastError ?? new Error('Failed to connect to MongoDB');
    }

    /**
     * Подключается к MongoDB.
     *
     * Поведение:
     * - Конкурентные вызовы дедуплицируются: все waiter'ы ждут один общий промис.
     * - При неудачном connect() или «мёртвом» соединении создаёт новый MongoClient
     *   и выполняет до двух попыток подключения.
     * - Живучесть соединения проверяется ping-командой (`isConnectedWith`).
     * - При ошибке пишет причину в error_log и возвращает `false`.
     *
     * @returns `true` — подключение активно, `false` — ошибка подключения.
     */
    public async connect(): Promise<boolean> {
        if (this.#connectInFlight) {
            // Дедуп конкурентных вызовов: каждый waiter ждёт общий промис и получает
            // его результат, лишний MongoClient не создаётся (проигравший клиент
            // без этого оставался открытым навсегда — утечка сокетов).
            return this.#connectInFlight;
        }
        const inFlight = this.#doConnect();
        this.#connectInFlight = inFlight;
        try {
            return await inFlight;
        } finally {
            if (this.#connectInFlight === inFlight) {
                this.#connectInFlight = null;
            }
        }
    }

    /**
     * Тело connect() без дедупликации: один общий промис на все конкурентные вызовы.
     */
    async #doConnect(): Promise<boolean> {
        if (!this._appContext.appConfig.db) {
            this._saveLog(
                'При подключении в базе данных произошли следующие ошибки: ["Отсутствуют данные для подключения!"]',
            );
            return false;
        }
        try {
            const registration = this._appContext.database;
            const mongo = await this._loadMongo();
            const options = this._buildConnectOptions(mongo);
            await this._closePreviousClient();
            const { client, connect } = await this._attemptConnect(mongo, options);
            if (this._appContext.database !== registration) {
                await client.close();
                return false;
            }
            this.#connection.mongoClient = client;
            this.#connection.mongoConnect = connect;
            this.databaseInfo = this.#connection;
            return true;
        } catch (err) {
            this._saveLog('При подключении в базе данных произошла ошибка:', err as Error);
            return false;
        }
    }

    /**
     * Проверяет, установлено ли соединение, для конкретного клиента.
     *
     * @param client Клиент, у которого проверяем соединение
     * @returns Promise<boolean> — true, если команда ping выполнена успешно
     */
    protected async isConnectedWith(client: MongoClient): Promise<boolean> {
        try {
            await client.db(this._appContext.appConfig.db?.database).command({ ping: 1 });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Операторы MongoDB, разрешённые в условиях выборки (`where`).
     *
     * Это документированный API фреймворка (JSDoc `IQueryData`, dbAdapter.md,
     * external-db-adapter-spec.md: «Рекомендуемый минимум операторов: $gt,
     * $gte, $lt, $lte, $ne, $in»). Разрешаем только операторы сравнения и
     * логики — все они не выполняют код на сервере БД.
     */
    static readonly #SAFE_QUERY_OPERATORS = new Set([
        '$eq',
        '$ne',
        '$gt',
        '$gte',
        '$lt',
        '$lte',
        '$in',
        '$nin',
        '$exists',
        '$type',
        '$all',
        '$size',
        '$not',
        '$or',
        '$and',
        '$nor',
        '$elemMatch',
        '$regex',
        '$options',
        '$mod',
        '$comment',
    ]);

    /**
     * Проверяет объект запроса на опасные для MongoDB конструкции.
     *
     * Опасно для `where`:
     * - операторы, исполняющие JavaScript на сервере БД: `$where`, `$function`,
     *   `$accumulator`, `$expr` (с `$function` внутри), — вычисление выполняется
     *   на сервере, и даже «безобидный» `$where: 'this.a === this.b'` открывает
     *   DoS-поверхность и при определённых настройках — больше;
     * - незнакомые `$`-операторы: список разрешённых конечен, всё остальное
     *   (включая будущие серверные операторы) — reject по умолчанию;
     * - ключи прототипа (`__proto__`, `constructor`, `prototype`) — и в ключах,
     *   и внутри dotted-путей (`'a.__proto__.x'`, `'user.$ne'`);
     * - вложенность глубже 10 уровней — не рискнём считать её безопасной.
     *
     * Для `data` (update/insert) `$`-ключи запрещены полностью: фреймворк сам
     * оборачивает данные в `{$set: ...}`, а Mongo не хранит `$`-поля.
     *
     * Стандартный поток фреймворка передаёт в where скалярный `userId`
     * (объекты размываются `escapeString`), но кастомные модели и
     * пользовательские `where` могут пронести объект-оператор в драйвер.
     *
     * @param obj Проверяемый объект (where/select/update-данные)
     * @param mode `where` — разрешить операторы сравнения; `data` — запретить все `$`
     * @param depth Ограничение глубины рекурсии
     * @returns true, если объект безопасен
     */
    #isSafeMongoQuery(obj: unknown, mode: 'where' | 'data', depth = 0): boolean {
        if (obj === null || typeof obj !== 'object') {
            return true;
        }
        if (depth > 10) {
            this.#logRejectedQuery('слишком глубокая вложенность (>10)');
            return false;
        }
        if (Array.isArray(obj)) {
            return obj.every((item) => this.#isSafeMongoQuery(item, mode, depth + 1));
        }
        for (const key of Object.keys(obj)) {
            const isPrototypeKey =
                key === '__proto__' ||
                key === 'constructor' ||
                key === 'prototype' ||
                /(?:^|\.)(?:__proto__|constructor|prototype)(?:\.|$)/.test(key);
            if (isPrototypeKey) {
                this.#logRejectedQuery(`ключ "${key}" (прототип)`);
                return false;
            }
            if (key.includes('.$')) {
                this.#logRejectedQuery(`оператор внутри пути "${key}"`);
                return false;
            }
            if (key.startsWith('$')) {
                if (mode === 'data') {
                    this.#logRejectedQuery(`ключ "${key}" в данных записи`);
                    return false;
                }
                if (!MongoAdapter.#SAFE_QUERY_OPERATORS.has(key)) {
                    // $where/$function/$accumulator/$expr и всё незнакомое:
                    // либо исполнение кода на сервере, либо неизвестный оператор
                    this.#logRejectedQuery(`оператор "${key}" вне разрешённого списка`);
                    return false;
                }
            }
            if (!this.#isSafeMongoQuery((obj as Record<string, unknown>)[key], mode, depth + 1)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Логирует отклонённый запрос без раскрытия самих данных запроса.
     */
    #logRejectedQuery(reason: string): void {
        this._appContext?.logError(
            `MongoAdapter: запрос отклонён — ${reason}. ` +
                'Документированные операторы сравнения ($gt, $in, $ne и др.) разрешены; ' +
                'исполняемые на сервере ($where, $function) и ключи прототипа — нет.',
        );
    }

    /**
     * Приводит значение TTL-поля к BSON Date: Mongo удаляет документы только
     * по дате, а модель хранит ISO-строку, совместимую с SQL-адаптерами.
     * @param tableName Таблица запроса
     * @param data Данные вставки или обновления
     */
    #applyTtlField(tableName: string, data: IQueryData | null | undefined): void {
        const field = this.#ttlFields.get(tableName);
        if (!field || !data) {
            return;
        }
        const value = data[field];
        if (value === undefined || value === null || value instanceof Date) {
            return;
        }
        const time =
            typeof value === 'number'
                ? value
                : typeof value === 'string'
                  ? Date.parse(value)
                  : Number.NaN;
        if (Number.isFinite(time)) {
            data[field] = new Date(time);
        }
    }

    /**
     * Выполняет UPDATE-запрос.
     * @param updateData Дополнительная информация о запросе. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true при успешном обновлении, иначе false (нет данных/первичного ключа, запрещённый запрос, ошибка драйвера)
     */
    public async _update(updateData: IQuery): Promise<boolean> {
        let update = updateData.data;
        let select = updateData.query;
        if (this.databaseInfo) {
            update = this.validate(updateData, update);
            select = this.validate(updateData, select);
            if (!this.#hasWriteFilter(select)) {
                return false;
            }
            const oversized = this.#findOversizedKeyField(updateData, update);
            if (oversized) {
                this._appContext.logWarn(
                    `MongoAdapter: значение ключевого поля "${oversized}" превышает max правил модели — обновление отклонено.`,
                );
                return false;
            }
            // Драйвер не отклоняет $-операторы сам: $set с инъекцией 'a.b' расползается
            // по вложенным путям, а $ne в where разворачивает фильтр. Отказ до запроса.
            if (
                !this.#isSafeMongoQuery(select, 'where') ||
                !this.#isSafeMongoQuery(update, 'data')
            ) {
                return false;
            }
            // Удаляем ключи со значением undefined — иначе Mongo запишет BSON-undefined и затирает поле.
            if (update && typeof update === 'object') {
                update = Object.fromEntries(
                    Object.entries(update as Record<string, unknown>).filter(
                        ([, v]) => v !== undefined,
                    ),
                ) as IQueryData;
            }
            this.#applyTtlField(updateData.tableName, update);
            if (updateData.primaryKeyName) {
                return !!(await this.query(async (_client, db: Db) => {
                    try {
                        const collection = db.collection(updateData.tableName);
                        const result = await collection.updateOne(select as Filter<Document>, {
                            $set: update as Document,
                        });
                        return {
                            status: true,
                            data: { modifiedCount: result.modifiedCount },
                        };
                    } catch (err) {
                        return {
                            status: false,
                            error: err as Error,
                        };
                    }
                }));
            }
        }
        return false;
    }

    /**
     * Выполняет INSERT-запрос.
     *
     * Занятый ключ — не ошибка: метод возвращает `false` до записи. Проверка
     * перед вставкой нужна старым базам без уникального индекса; в новых его
     * создаёт {@link ensureSchema}, и гонку двух первых запросов закрывает сам Mongo.
     * @param insertData Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true при успешной вставке, иначе false (нет данных/первичного ключа, занятый ключ, запрещённый запрос, ошибка драйвера)
     */
    public async _insert(insertData: IQuery): Promise<boolean> {
        let insert = insertData.data;
        if (this.databaseInfo) {
            insert = this.validate(insertData, insert);
            const oversized = this.#findOversizedKeyField(insertData, insert);
            if (oversized) {
                this._appContext.logWarn(
                    `MongoAdapter: значение ключевого поля "${oversized}" превышает max правил модели — вставка отклонена.`,
                );
                return this.insertFailed(insertData);
            }
            // $-ключи и ключи прототипа — защита от NoSQL-инъекции в драйвер
            if (!this.#isSafeMongoQuery(insert, 'data')) {
                return this.insertFailed(insertData);
            }
            this.#applyTtlField(insertData.tableName, insert);
            if (insertData.primaryKeyName) {
                const client = this.databaseInfo.mongoConnect;
                if (!client) {
                    this._saveLog('Не удалось выполнить запрос.');
                    return this.insertFailed(insertData);
                }
                const keyFilter = this.#insertKeyFilter(insertData, insert);
                if (!keyFilter) {
                    return this.insertFailed(insertData);
                }
                try {
                    const collection = client
                        .db(this._appContext.appConfig.db?.database)
                        .collection(insertData.tableName);
                    if (await collection.findOne(keyFilter, { projection: { _id: 1 } })) {
                        return false;
                    }
                    await collection.insertOne(insert as OptionalId<Document>);
                    return true;
                } catch (err) {
                    // Уникальный индекс мог сработать раньше проверки: это та же гонка.
                    if (this.#isDuplicateKeyError(err)) {
                        return false;
                    }
                    this._saveLog(
                        err instanceof Error ? err.message : String(err),
                        err instanceof Error ? err : undefined,
                    );
                    return this.insertFailed(insertData);
                }
            }
        }
        return this.insertFailed(insertData);
    }

    /**
     * Собирает фильтр по ключу вставляемой строки. Без значения первичного ключа
     * проверять нечего; отсутствующий `uniqueKey` сужает фильтр до первичного —
     * так же выбирает строку `FileAdapter`.
     * @param query Описание таблицы и ключей
     * @param data Данные вставки
     * @returns Фильтр Mongo или null, если ключ не задан
     */
    #insertKeyFilter(query: IQuery, data: IQueryData | null): Filter<Document> | null {
        if (!data || !query.primaryKeyName) {
            return null;
        }
        if (!Object.hasOwn(data, query.primaryKeyName)) {
            return null;
        }
        const id = data[query.primaryKeyName];
        if (id === undefined || id === null || id === '') {
            return null;
        }
        const filter: IQueryData = { [query.primaryKeyName]: id };
        for (const key of query.uniqueKeys ?? []) {
            const value = data[key];
            if (value !== undefined && value !== null) {
                filter[key] = value;
            }
        }
        return filter as Filter<Document>;
    }

    /** Пустой фильтр заставляет updateOne/deleteOne выбрать произвольный документ. */
    #hasWriteFilter(filter: IQueryData): boolean {
        return (
            !Array.isArray(filter) && Object.keys(filter).some((key) => filter[key] !== undefined)
        );
    }

    /**
     * Проверяет ошибку уникального индекса Mongo.
     * @param error Ошибка драйвера
     * @returns true для дубликата ключа (E11000/E11001)
     */
    #isDuplicateKeyError(error: unknown): boolean {
        if (typeof error !== 'object' || error === null) {
            return false;
        }
        const code = (error as { code?: number }).code;
        return code === 11_000 || code === 11_001;
    }

    /**
     * Выполняет DELETE-запрос.
     * @param removeData Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     * @returns true при успешном удалении, иначе false (нет данных, запрещённый запрос, ошибка драйвера)
     */
    public async _remove(removeData: IQuery): Promise<boolean> {
        let remove = removeData.query;
        if (this.databaseInfo) {
            remove = this.validate(removeData, remove);
            if (!this.#hasWriteFilter(remove)) {
                return false;
            }
            // Запрещённые операторы в фильтре ($where и т.п.) — отвергаем до драйвера
            if (!this.#isSafeMongoQuery(remove, 'where')) {
                return false;
            }
            return !!(await this.query(async (_client: MongoClient, db: Db) => {
                try {
                    const collection = db.collection(removeData.tableName);
                    const result = await collection.deleteOne(remove as Filter<Document>);
                    return {
                        status: true,
                        data: { deletedCount: result.deletedCount },
                    };
                } catch (err) {
                    return {
                        status: false,
                        error: err instanceof Error ? err : 'Unknown error',
                    };
                }
            }));
        }
        return false;
    }

    /**
     * Выполняет произвольный запрос через callback.
     *
     * @param callback функция обработчик
     */
    public async _query(callback: TQueryCb<MongoClient, Db>): Promise<unknown | null> {
        const vDB = this.databaseInfo;
        try {
            if (vDB?.mongoConnect) {
                const client = vDB.mongoConnect;
                const db = client.db(this._appContext.appConfig.db?.database);
                const data: IModelRes | boolean = await callback(client, db);
                if (data.status) {
                    return data.data;
                }
                this._saveLog(data.error + '');
                return null;
            } else {
                this._saveLog('Не удалось выполнить запрос.');
                return null;
            }
        } catch (err) {
            // Не-Error исключение приводим к строке явно.
            this._saveLog(
                err instanceof Error ? err.message : String(err),
                err instanceof Error ? err : undefined,
            );
            return null;
        }
    }

    /**
     * Выполняет произвольный запрос через callback.
     *
     * Выполняет this._query напрямую. Метрики времени выполнения не записываются (в отличие от select/insert/update/remove).
     * @param callback функция обработчик
     */
    public async query(callback: TQueryCb<MongoClient, Db>): Promise<unknown | IModelRes> {
        return this._query(callback);
    }

    /**
     * Проверяет, входит ли поле в первичный или составной ключ запроса.
     * @param query Запрос с описанием ключей
     * @param field Имя проверяемого поля
     * @returns true, если поле ключевое
     */
    #isKeyField(query: IQuery, field: string): boolean {
        return field === query.primaryKeyName || (query.uniqueKeys ?? []).includes(field);
    }

    /**
     * Ищет ключевое поле длиннее max. Запись с таким ключом отклоняется:
     * обрезка сделала бы её недоступной для select по исходному значению,
     * а два ключа с общим префиксом столкнулись бы в одной строке.
     * @param query Запрос: источник правил валидации
     * @param element Проверяемый элемент
     * @returns Имя превышающего лимит поля или null
     */
    #findOversizedKeyField(query: IQuery, element: IQueryData | null): string | null {
        if (!element) {
            return null;
        }
        for (const rule of query.rules ?? []) {
            if (rule.max === undefined) {
                continue;
            }
            if (rule.type !== 'string' && rule.type !== 'text') {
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
     * Валидация запросов.
     * Правила валидации (query.rules) применяются к element — метод мутирует
     * и возвращает его. При element === null возвращается {}.
     *
     * Ключевые поля (`primaryKeyName`, `uniqueKeys`) не преобразуются: select
     * ищет по исходному значению, поэтому обрезка или приведение типа сделали
     * бы запись недоступной, а общий префикс длинных ключей — одну строку на
     * двух пользователей. Запись с ключом длиннее max отклоняет адаптер.
     *
     * Строковые правила (`string`/`text`) применяются только к строкам:
     * число, boolean или объект адаптер хранит как есть (как FileAdapter).
     * Иначе `Text.resize` падает на числе (`text.charCodeAt is not a function`),
     * а `escapeString` превращает объект в `"[object Object]"`; кроме того,
     * приведение `123 → "123"` сломало бы `select`/`getOne` по исходному id.
     * @param query - Запрос: источник правил валидации (query.rules)
     * @param element - Валидируемый элемент данных
     * @returns Валидированный элемент; при element === null — {}
     */
    public validate(query: IQuery, element: IQueryData | null): IQueryData {
        if (!element) {
            return {};
        }
        const rules = query.rules;
        if (rules) {
            rules.forEach((rule) => {
                let type: 'string' | 'number' | 'date' | 'bool' = 'string';
                switch (rule.type) {
                    case 'string':
                    case 'text':
                        type = 'string';
                        break;
                    case 'int':
                    case 'integer':
                        type = 'number';
                        break;
                    case 'date':
                        type = 'date';
                        break;
                    case 'bool':
                        type = 'bool';
                        break;
                }
                rule.name.forEach((data) => {
                    if (this.#isKeyField(query, data)) {
                        return;
                    }
                    const value = element[data];
                    if (value === undefined || value === null) {
                        return;
                    }
                    if (type === 'string') {
                        if (typeof value !== 'string') {
                            return;
                        }
                        const text = rule.max !== undefined ? Text.resize(value, rule.max) : value;
                        element[data] = this.escapeString(text);
                    } else if (type === 'number') {
                        element[data] = +(value as number);
                    } else if (type === 'bool') {
                        // Нестроковые/строковые формы Boolean: иначе `+"false"` давал NaN.
                        const normalized =
                            typeof value === 'string' ? value.toLowerCase().trim() : value;
                        if (
                            normalized === true ||
                            normalized === 1 ||
                            normalized === '1' ||
                            normalized === 'true'
                        ) {
                            element[data] = true;
                        } else if (
                            normalized === false ||
                            normalized === 0 ||
                            normalized === '0' ||
                            normalized === 'false'
                        ) {
                            element[data] = false;
                        }
                    }
                    // date: значение (ISO-строка или Date) остаётся как есть — Mongo
                    // и FileAdapter хранят его в одном виде, число из строки не делается.
                });
            });
        }
        return element;
    }

    /**
     * Выполняет SELECT-запрос.
     * @param selectData Дополнительная информация для запроса. Содержит информацию о таблице и структуре.
     * @param where Сам запрос
     * @param isOne Определяет нужно ли вернуть только 1 найденную запись, либо отдать все доступные данные.
     * @returns Promise<IModelRes> — `{ status: true, data }` при успехе; `{ status: false }`, если
     *   запись не найдена (`isOne: true`); для списка пустой результат — `{ status: true, data: [] }`;
     *   `{ status: false, error }` при ошибке или запрещённом запросе
     */
    public async _select(
        selectData: IQuery,
        where: IQueryData | null,
        isOne: boolean = false,
    ): Promise<IModelRes> {
        if (this.databaseInfo) {
            // В _select validate() не применяется вовсе — where идёт в драйвер
            // как есть. Объект-оператор ($ne) или ключ прототипа в условии
            // выборки разворачивал фильтр: защита до обращения к коллекции.
            if (where && !this.#isSafeMongoQuery(where, 'where')) {
                return {
                    status: false,
                    error: 'Запрос содержит запрещённые ключи (NoSQL-инъекция)',
                };
            }
            // Не через query(): он возвращает сам результат драйвера, а не IModelRes,
            // и найденная запись не отличалась бы от «не найдено».
            const client = this.databaseInfo.mongoConnect;
            if (!client) {
                this._saveLog('Не удалось выполнить запрос.');
                return { status: false, error: 'Нет подключения к базе данных' };
            }
            try {
                const collection = client
                    .db(this._appContext.appConfig.db?.database)
                    .collection(selectData.tableName);
                const filter = (where as Filter<Document>) || {};
                const results = isOne
                    ? await collection.findOne(filter)
                    : await collection.find(filter).toArray();
                // findOne без совпадения возвращает null: это «не найдено», а не ошибка.
                if (results === null) {
                    return { status: false };
                }
                return { status: true, data: results as NonNullable<IModelRes['data']> };
            } catch (err) {
                this._saveLog(
                    err instanceof Error ? err.message : String(err),
                    err instanceof Error ? err : undefined,
                );
                return { status: false, error: err instanceof Error ? err : String(err) };
            }
        }
        return {
            status: false,
            error: 'Не удалось получить данные',
        };
    }

    /**
     * Проверяет, установлено ли соединение с БД.
     */
    public async isConnected(): Promise<boolean> {
        if (!this.databaseInfo) {
            return false;
        }
        try {
            if (!this.databaseInfo.mongoClient) {
                return false;
            }
            // Пингуем ту же базу, к которой идут запросы: у пользователя могут
            // быть права только на прикладную БД, а default-база из URI — чужая.
            await this.databaseInfo.mongoClient
                .db(this._appContext.appConfig.db?.database)
                .command({ ping: 1 });
            return true;
        } catch (err) {
            this._appContext.logError((err as Error).message, {
                error: err,
            });
            return false;
        }
    }

    /**
     * Сохранение логов
     * @param errorMsg Текст ошибки
     * @param error Объект ошибки (опционально)
     * @protected
     */
    protected _saveLog(errorMsg: string, error?: Error): void {
        this._appContext?.logError(`MongoDB: ${errorMsg}`, {
            error,
        });
    }

    /**
     * Создаёт индексы для встроенных таблиц: без них поиск пользователя и токенов
     * медиа идёт полным перебором коллекции и замедляется с ростом базы.
     * Коллекции MongoDB создаёт сама при первой записи, поэтому здесь — только индексы.
     *
     * По ключевым полям создаётся уникальный индекс: он не даёт двум параллельным
     * первым запросам записать одного пользователя дважды. Остальные индексы —
     * обычные. Если в базе прежних версий уже есть дубли или у пользователя БД нет
     * прав `createIndex`, адаптер пишет предупреждение и продолжает работу;
     * вставка при этом всё равно проверяет ключ перед записью.
     *
     * Создание существующего индекса — no-op. Повторный вызов с подмножеством
     * таблиц не сбрасывает TTL-политики остальных: TTL-карта обновляется только
     * для переданных таблиц.
     *
     * @param tables Описание встроенных таблиц (`DB_TABLES_SCHEMA`)
     * @returns true, если все индексы (включая уникальный) есть; false, если какой-то создать не удалось
     *
     * @example
     * ```ts
     * // Вызывается фреймворком автоматически после connect(); вручную — например, в миграции:
     * await mongoAdapter.ensureSchema(DB_TABLES_SCHEMA);
     * ```
     */
    public async ensureSchema(tables: readonly IDbTableSchema[]): Promise<boolean> {
        const client = this.databaseInfo?.mongoConnect;
        if (!client) {
            return false;
        }
        const registration = this._appContext.database;
        const db = client.db(this._appContext.appConfig.db?.database);
        let ok = true;
        // Только переданные таблицы: частичный вызов не должен лишать TTL
        // остальные (иначе новые expiresAt пишутся строкой, и индекс их не видит).
        for (const table of tables) {
            if (table.ttl) {
                this.#ttlFields.set(table.tableName, table.ttl.field);
            } else {
                this.#ttlFields.delete(table.tableName);
            }
        }
        for (const table of tables) {
            if (this._appContext.database !== registration) {
                return false;
            }
            const keyFields = [...new Set([table.primaryKeyName, ...table.uniqueKeys])].filter(
                Boolean,
            );
            let uniqueReady = false;
            if (keyFields.length) {
                const name = `umbot_unique_${table.tableName}_${keyFields.join('_')}`;
                try {
                    await db
                        .collection(table.tableName)
                        .createIndex(Object.fromEntries(keyFields.map((field) => [field, 1])), {
                            name,
                            unique: true,
                        });
                    uniqueReady = true;
                } catch (err) {
                    ok = false;
                    // Дубли в старой базе или нет прав: вставка всё равно проверяет ключ,
                    // но без индекса два параллельных первых запроса могут создать дубль.
                    this._appContext.logWarn(
                        `MongoAdapter: не удалось создать уникальный индекс "${name}" для "${table.tableName}" — ` +
                            'в коллекции есть дубли ключей или нет прав createIndex. ' +
                            'Удалите дубли и перезапустите приложение, иначе гонка первых запросов ' +
                            `теоретически может создать повтор. Текст ошибки: ${(err as Error).message}`,
                    );
                }
            }
            for (const fields of table.indexes) {
                if (this._appContext.database !== registration) {
                    return false;
                }
                // Уникальный индекс по тем же полям уже покрывает поиск.
                if (
                    uniqueReady &&
                    fields.length === keyFields.length &&
                    fields.every((field, index) => field === keyFields[index])
                ) {
                    continue;
                }
                const name = `umbot_${fields.join('_')}`;
                try {
                    await db
                        .collection(table.tableName)
                        .createIndex(Object.fromEntries(fields.map((field) => [field, 1])), {
                            name,
                        });
                } catch (err) {
                    ok = false;
                    this._appContext.logWarn(
                        `MongoAdapter: не удалось создать индекс "${name}" для "${table.tableName}" — ` +
                            'поиск будет работать без него, медленнее. Проверьте права пользователя БД ' +
                            `(createIndex). Текст ошибки: ${(err as Error).message}`,
                    );
                }
            }
            if (table.ttl) {
                if (this._appContext.database !== registration) {
                    return false;
                }
                if (!(await this.#ensureTtlIndex(db, table.tableName, table.ttl))) {
                    ok = false;
                }
            }
        }
        return ok;
    }

    async #ensureTtlIndex(
        db: Db,
        table: string,
        ttl: NonNullable<IDbTableSchema['ttl']>,
    ): Promise<boolean> {
        const { field, seconds } = ttl;
        const name = `umbot_${table}_ttl_${field}`;
        if (!Number.isFinite(seconds) || seconds < 0) {
            this._appContext.logWarn(
                `MongoAdapter: TTL для "${table}" не создан — секунды должны быть неотрицательным числом.`,
            );
            return false;
        }
        try {
            await db
                .collection(table)
                .createIndex({ [field]: 1 }, { name, expireAfterSeconds: seconds });
            return true;
        } catch (err) {
            this._appContext.logWarn(
                `MongoAdapter: не удалось создать TTL-индекс "${name}" для "${table}" — ` +
                    'устаревшие записи не будут удаляться автоматически. Проверьте права ' +
                    `пользователя БД (createIndex). Текст ошибки: ${(err as Error).message}`,
            );
            return false;
        }
    }

    /**
     * Закрывает все подключения к БД.
     * Все процессы завершаются; Mongo при закрытии ничего не сохраняет (в отличие от FileAdapter).
     */
    public async destroy(): Promise<void> {
        return this.close('');
    }

    /**
     * Закрывает подключение к определенной таблице.
     * В MongoDB нет концепции "закрытия таблицы". Метод close() закрывает всё соединение с базой.
     * @param tableName - Имя таблицы
     */
    public async close(tableName: string): Promise<void> {
        // connect() можно вызвать напрямую, без Bot.connect().
        const dbInfo = this.databaseInfo ?? this.#connection;
        if (this.#connectInFlight) {
            await this.#connectInFlight;
        }
        await super.close(tableName);
        const client = dbInfo.mongoClient;
        if (client) {
            dbInfo.mongoConnect = null;
            dbInfo.mongoClient = null;
            try {
                await client.close();
            } catch (err) {
                this._appContext.logError((err as Error).message, {
                    error: err,
                });
            }
        }
    }
}
