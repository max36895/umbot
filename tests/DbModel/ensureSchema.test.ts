/**
 * Подготовка схемы БД (ensureSchema).
 *
 * Раньше нигде не было зафиксировано, кто создаёт таблицы: FileAdapter и MongoDB
 * создают хранилище сами, а SQL-адаптер падал на первом же запросе («таблица не
 * существует»), и у MongoDB не было индексов — поиск шёл полным перебором.
 * Теперь фреймворк после подключения передаёт адаптеру описание встроенных
 * таблиц (DB_TABLES_SCHEMA), а адаптер создаёт недостающее.
 */
import {
    AppContext,
    Bot,
    BaseBotController,
    DB_TABLES_SCHEMA,
    IDbTableSchema,
    IQuery,
    ImageTokens,
    SoundTokens,
    UsersData,
} from '../../src';
import { DocumentTokens } from '../../src/models/DocumentTokens';
import { MESSAGE_HISTORY_TABLE } from '../../src/extPlugins';
import { AlisaAdapter, FileAdapter, MongoAdapter, T_ALISA } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const request = (id: number): string =>
    JSON.stringify({
        meta: {
            locale: 'ru-RU',
            timezone: 'UTC',
            client_id: 'yandex.searchplugin',
            interfaces: {},
        },
        session: { message_id: id, session_id: 's', skill_id: 'k', user_id: `u${id}`, new: false },
        request: { command: 'привет', original_utterance: 'привет', type: 'SimpleUtterance' },
        version: '1.0',
    });

describe('DB_TABLES_SCHEMA синхронизирована с моделями', () => {
    const appContext = new AppContext();
    const models = [
        new UsersData(appContext),
        new ImageTokens(appContext),
        new SoundTokens(appContext),
        new DocumentTokens(appContext, 'hash'),
    ];

    it.each(models.map((model) => [model.tableName(), model] as const))(
        '%s: имя, ключи, поля и длины совпадают с моделью',
        (_name, model) => {
            const table = DB_TABLES_SCHEMA.find((t) => t.tableName === model.tableName());
            expect(table).toBeDefined();
            expect(table?.primaryKeyName).toBe(model.queryData.primaryKeyName);
            expect([...(table?.uniqueKeys ?? [])]).toEqual(model.queryData.uniqueKeys ?? []);
            expect(Object.keys(table?.fields ?? {}).sort()).toEqual(
                Object.keys(model.attributeLabels()).sort(),
            );
            for (const rule of model.rules()) {
                for (const field of rule.name) {
                    expect(table?.fields[field]?.maxLength).toBe(rule.max);
                }
            }
        },
    );
});

describe('Bot: ensureSchema после подключения', () => {
    class SchemaAdapter extends FileAdapter {
        public received: readonly IDbTableSchema[] | null = null;
        public calls = 0;
        public result: boolean | Error = true;

        /**
         * FileAdapter объявляет ensureSchema синхронным, а тест проверяет
         * асинхронную подготовку схемы: промис возвращаем приведением типа.
         */
        ensureSchema(tables: readonly IDbTableSchema[]): boolean {
            this.calls++;
            this.received = tables;
            if (this.result instanceof Error) {
                return Promise.reject(this.result) as unknown as boolean;
            }
            return Promise.resolve(this.result) as unknown as boolean;
        }
    }

    function makeBot(adapter: SchemaAdapter): { bot: Bot; errors: string[] } {
        const errors: string[] = [];
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: (m) => errors.push(String(m)), warn: () => {} });
        bot.use(new AlisaAdapter()).use(adapter);
        bot.initBotController(BaseBotController);
        return { bot, errors };
    }

    it('передаёт адаптеру описание таблиц один раз на подключение', async () => {
        const adapter = new SchemaAdapter();
        const { bot } = makeBot(adapter);
        await bot.run(T_ALISA, request(1));
        await bot.run(T_ALISA, request(2));
        expect(adapter.calls).toBe(1);
        expect(adapter.received).toBe(DB_TABLES_SCHEMA);
        await bot.close();
    });

    it('таблицы приложения (dbTables) передаются вместе со встроенными', async () => {
        const adapter = new SchemaAdapter();
        const { bot } = makeBot(adapter);
        const rooms: IDbTableSchema = {
            tableName: 'Rooms',
            primaryKeyName: 'roomId',
            uniqueKeys: [],
            fields: { roomId: { type: 'string', maxLength: 32 }, data: { type: 'text' } },
            indexes: [['roomId']],
        };
        bot.setAppConfig({ dbTables: [rooms] });
        await bot.run(T_ALISA, request(1));
        expect(adapter.received).toEqual([...DB_TABLES_SCHEMA, rooms]);
        await bot.close();
    });

    it('bot.connect() подключает и готовит схему без запроса; первый запрос не подключается повторно', async () => {
        const adapter = new SchemaAdapter();
        const connectSpy = jest.spyOn(adapter, 'connect');
        const destroySpy = jest.spyOn(adapter, 'destroy');
        const { bot } = makeBot(adapter);
        await expect(bot.connect()).resolves.toBe(true);
        expect(adapter.calls).toBe(1);
        await bot.run(T_ALISA, request(1));
        expect(connectSpy).toHaveBeenCalledTimes(1);
        expect(adapter.calls).toBe(1);
        await bot.close();
        expect(destroySpy).toHaveBeenCalled();
    });

    it('bot.connect() без DB-адаптера — false', async () => {
        const bot = new Bot();
        await expect(bot.connect()).resolves.toBe(false);
    });

    it('параллельные запросы ждут подготовки схемы', async () => {
        const adapter = new SchemaAdapter();
        const order: string[] = [];
        const originalSelect = adapter._select.bind(adapter);
        adapter._select = (...args): ReturnType<FileAdapter['_select']> => {
            order.push('select');
            return originalSelect(...args);
        };
        const originalEnsure = adapter.ensureSchema.bind(adapter);
        let releaseSchema!: () => void;
        const schemaGate = new Promise<void>((resolve) => {
            releaseSchema = resolve;
        });
        let markSchemaStarted!: () => void;
        const schemaStarted = new Promise<void>((resolve) => {
            markSchemaStarted = resolve;
        });
        adapter.ensureSchema = (async (tables: readonly IDbTableSchema[]): Promise<boolean> => {
            markSchemaStarted();
            await schemaGate;
            order.push('schema');
            return originalEnsure(tables);
        }) as unknown as typeof adapter.ensureSchema;
        const { bot } = makeBot(adapter);
        const runs = Promise.all([bot.run(T_ALISA, request(1)), bot.run(T_ALISA, request(2))]);
        try {
            await schemaStarted;
            // Второй запрос обязан ждать общую подготовку, а не идти к select параллельно.
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(order).toEqual([]);
            releaseSchema();
            await runs;
            // Схема готовится один раз и до первого select; оба запроса дошли до БД.
            expect(order[0]).toBe('schema');
            expect(order.filter((item) => item === 'schema')).toHaveLength(1);
            expect(order.filter((item) => item === 'select').length).toBeGreaterThanOrEqual(2);
        } finally {
            releaseSchema();
            await runs.catch(() => undefined);
            await bot.close();
        }
    });

    it('сбой подготовки схемы логируется, но работа с БД продолжается', async () => {
        const adapter = new SchemaAdapter();
        adapter.result = new Error('нет прав');
        const { bot, errors } = makeBot(adapter);
        await bot.run(T_ALISA, request(1));
        expect(errors.some((e) => e.includes('нет прав'))).toBe(true);
        expect(bot.getAppContext().database.isSendConnect).toBe(true);
        await bot.close();
    });

    it('false из ensureSchema логируется', async () => {
        const adapter = new SchemaAdapter();
        adapter.result = false;
        const { bot, errors } = makeBot(adapter);
        await bot.run(T_ALISA, request(1));
        expect(errors.some((e) => e.includes('ensureSchema вернул false'))).toBe(true);
        await bot.close();
    });
});

describe('FileAdapter: TTL из описания таблицы', () => {
    let dir: string;
    let adapter: FileAdapter;
    let appContext: AppContext;

    const table: IDbTableSchema = {
        tableName: 'TtlRows',
        primaryKeyName: 'id',
        uniqueKeys: [],
        fields: {
            id: { type: 'string', maxLength: 20 },
            expiresAt: { type: 'string', maxLength: 40 },
        },
        indexes: [],
        ttl: { field: 'expiresAt', seconds: 0 },
    };

    const query = (data: Record<string, unknown> | null): IQuery => ({
        tableName: 'TtlRows',
        primaryKeyName: 'id',
        uniqueKeys: [],
        rules: [],
        query: null,
        data,
    });

    beforeEach(() => {
        dir = createTestDir('filettl');
        appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(appContext);
        expect(adapter.ensureSchema([table])).toBe(true);
    });

    afterEach(async () => {
        await adapter.destroy();
        await removeTestDir(dir);
    });

    it('не отдаёт просроченную строку и удаляет её при обращении', async () => {
        adapter._insert(query({ id: 'old', expiresAt: new Date(Date.now() - 1000) }));

        const found = adapter._select(query(null), { id: 'old' }, true);
        expect(found.status).toBe(false);
    });

    it('отклоняет всю схему с недопустимым именем, сохраняя прежний TTL', () => {
        const { ttl: _ttl, ...withoutTtl } = table;
        expect(adapter.ensureSchema([withoutTtl, { ...table, tableName: '../other' }])).toBe(false);
        expect(adapter._insert(query({ id: 'expired', expiresAt: 1 }))).toBe(true);
        expect(adapter._select(query(null), { id: 'expired' }, true).status).toBe(false);
    });

    it('оставляет строку с будущим сроком', async () => {
        adapter._insert(query({ id: 'new', expiresAt: new Date(Date.now() + 60_000) }));

        const found = adapter._select(query(null), { id: 'new' }, true);
        expect(found.status).toBe(true);
    });
});

/**
 * Ленивое создание таблицы истории сохраняет настройки TTL для DocumentTokens.
 */
describe('FileAdapter: частичный ensureSchema сохраняет TTL остальных таблиц', () => {
    let dir: string;
    let adapter: FileAdapter;

    const documentQuery = (data: Record<string, unknown> | null): IQuery => ({
        tableName: 'DocumentTokens',
        primaryKeyName: 'id',
        uniqueKeys: [],
        rules: [],
        query: null,
        data,
    });

    beforeEach(() => {
        dir = createTestDir('filettl-partial');
        const appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(appContext);
        expect(adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
    });

    afterEach(async () => {
        await adapter.destroy();
        await removeTestDir(dir);
    });

    it('после ensureSchema([MESSAGE_HISTORY_TABLE]) просроченная строка DocumentTokens удаляется', () => {
        expect(adapter.ensureSchema([MESSAGE_HISTORY_TABLE])).toBe(true);
        expect(
            adapter._insert(
                documentQuery({
                    id: 'doc',
                    token: 'token',
                    expiresAt: new Date(Date.now() - 1000),
                }),
            ),
        ).toBe(true);

        expect(adapter._select(documentQuery(null), { id: 'doc' }, true).status).toBe(false);
    });

    it('повторные полные вызовы идемпотентны: просроченная строка по-прежнему удаляется', () => {
        adapter.ensureSchema(DB_TABLES_SCHEMA);
        expect(
            adapter._insert(
                documentQuery({
                    id: 'doc',
                    token: 'token',
                    expiresAt: new Date(Date.now() - 1000),
                }),
            ),
        ).toBe(true);

        expect(adapter._select(documentQuery(null), { id: 'doc' }, true).status).toBe(false);
    });

    it('таблица, переданная без ttl, снимает только свою политику', () => {
        // Явное описание DocumentTokens без ttl: адаптер перестаёт удалять строки.
        const { ttl: _ttl, ...documentWithoutTtl } = DB_TABLES_SCHEMA.find(
            (table) => table.tableName === 'DocumentTokens',
        )!;
        expect(adapter.ensureSchema([documentWithoutTtl])).toBe(true);
        expect(
            adapter._insert(
                documentQuery({
                    id: 'doc',
                    token: 'token',
                    expiresAt: new Date(Date.now() - 1000),
                }),
            ),
        ).toBe(true);

        expect(adapter._select(documentQuery(null), { id: 'doc' }, true).status).toBe(true);
    });
});

describe('MongoAdapter.ensureSchema', () => {
    function makeAdapter(
        createIndex: jest.Mock,
        insertOne: jest.Mock = jest.fn().mockResolvedValue({ insertedId: 'x' }),
    ): { adapter: MongoAdapter; warns: string[] } {
        const warns: string[] = [];
        const appContext = new AppContext();
        appContext.setLogger({
            log: () => {},
            error: () => {},
            warn: (m) => warns.push(String(m)),
        });
        appContext.setAppConfig({ db: { host: 'mongodb://localhost', database: 'bot' } });
        const adapter = new MongoAdapter();
        adapter.init(appContext);
        const collection = jest.fn().mockReturnValue({
            createIndex,
            insertOne,
            findOne: jest.fn().mockResolvedValue(null),
        });
        appContext.database.databaseInfo = {
            mongoClient: null,
            mongoConnect: { db: jest.fn().mockReturnValue({ collection }) } as never,
        };
        return { adapter, warns };
    }

    it('создаёт индексы по описанию таблиц', async () => {
        const createIndex = jest.fn().mockResolvedValue('ok');
        const { adapter } = makeAdapter(createIndex);
        await expect(adapter.ensureSchema(DB_TABLES_SCHEMA)).resolves.toBe(true);
        expect(createIndex).toHaveBeenCalledWith(
            { userId: 1, platform: 1 },
            { name: 'umbot_unique_UsersData_userId_platform', unique: true },
        );
        // Уникальный индекс по тем же полям покрывает поиск: второй, обычный, не нужен.
        expect(createIndex).not.toHaveBeenCalledWith(
            { userId: 1, platform: 1 },
            { name: 'umbot_userId_platform' },
        );
        expect(createIndex).toHaveBeenCalledWith(
            { platform: 1, path: 1 },
            { name: 'umbot_platform_path' },
        );
        expect(createIndex).toHaveBeenCalledWith(
            { expiresAt: 1 },
            { name: 'umbot_DocumentTokens_ttl_expiresAt', expireAfterSeconds: 0 },
        );
    });

    it('приводит TTL-поле модели к BSON Date при вставке', async () => {
        const createIndex = jest.fn().mockResolvedValue('ok');
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const { adapter } = makeAdapter(createIndex, insertOne);
        await expect(adapter.ensureSchema(DB_TABLES_SCHEMA)).resolves.toBe(true);

        const row: IQuery = {
            tableName: 'DocumentTokens',
            primaryKeyName: 'id',
            uniqueKeys: [],
            rules: [],
            query: null,
            data: { id: 'key', token: 'token', expiresAt: '2030-01-01T00:00:00.000Z' },
        };
        await expect(adapter._insert(row)).resolves.toBe(true);
        expect(insertOne).toHaveBeenCalledWith(
            expect.objectContaining({
                expiresAt: new Date('2030-01-01T00:00:00.000Z'),
            }),
        );
    });

    it('частичный ensureSchema не сбрасывает TTL-политику DocumentTokens', async () => {
        const createIndex = jest.fn().mockResolvedValue('ok');
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const { adapter } = makeAdapter(createIndex, insertOne);
        // Полная схема при подключении и частичный вызов store истории при первой записи.
        await expect(adapter.ensureSchema(DB_TABLES_SCHEMA)).resolves.toBe(true);
        await expect(adapter.ensureSchema([MESSAGE_HISTORY_TABLE])).resolves.toBe(true);

        const row: IQuery = {
            tableName: 'DocumentTokens',
            primaryKeyName: 'id',
            uniqueKeys: [],
            rules: [],
            query: null,
            data: { id: 'key', token: 'token', expiresAt: '2030-01-01T00:00:00.000Z' },
        };
        await expect(adapter._insert(row)).resolves.toBe(true);
        expect(insertOne).toHaveBeenCalledWith(
            expect.objectContaining({
                expiresAt: new Date('2030-01-01T00:00:00.000Z'),
            }),
        );
    });

    it('таблица, переданная без ttl, снимает только свою TTL-политику', async () => {
        const createIndex = jest.fn().mockResolvedValue('ok');
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const { adapter } = makeAdapter(createIndex, insertOne);
        await expect(adapter.ensureSchema(DB_TABLES_SCHEMA)).resolves.toBe(true);
        const { ttl: _ttl, ...documentWithoutTtl } = DB_TABLES_SCHEMA.find(
            (table) => table.tableName === 'DocumentTokens',
        )!;
        await expect(adapter.ensureSchema([documentWithoutTtl])).resolves.toBe(true);

        const row: IQuery = {
            tableName: 'DocumentTokens',
            primaryKeyName: 'id',
            uniqueKeys: [],
            rules: [],
            query: null,
            data: { id: 'key', token: 'token', expiresAt: '2030-01-01T00:00:00.000Z' },
        };
        await expect(adapter._insert(row)).resolves.toBe(true);
        expect(insertOne).toHaveBeenCalledWith(
            expect.objectContaining({ expiresAt: '2030-01-01T00:00:00.000Z' }),
        );
    });

    it('без прав на createIndex предупреждает и возвращает false', async () => {
        const createIndex = jest.fn().mockRejectedValue(new Error('not authorized'));
        const { adapter, warns } = makeAdapter(createIndex);
        await expect(adapter.ensureSchema(DB_TABLES_SCHEMA)).resolves.toBe(false);
        expect(warns.some((w) => w.includes('not authorized'))).toBe(true);
    });

    it('при дублях ключа не создаёт уникальный индекс, но оставляет обычный', async () => {
        const createIndex = jest.fn(async (_spec: unknown, options?: { unique?: boolean }) => {
            if (options?.unique) {
                throw new Error('E11000 duplicate key error');
            }
            return 'ok';
        });
        const users = DB_TABLES_SCHEMA.filter((table) => table.tableName === 'UsersData');
        const { adapter, warns } = makeAdapter(createIndex);

        await expect(adapter.ensureSchema(users)).resolves.toBe(false);
        expect(warns.some((w) => w.includes('уникальный индекс'))).toBe(true);
        expect(createIndex).toHaveBeenCalledWith(
            { userId: 1, platform: 1 },
            { name: 'umbot_userId_platform' },
        );
    });
});
