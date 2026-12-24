import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bot, type IModelRes, type IQuery, type IQueryData } from '../../src';
import { BaseDbAdapter, FileAdapter, MongoAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

function barrier(): { wait: Promise<void>; release: () => void } {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { wait, release };
}

const query = (id: string): IQuery => ({
    tableName: 'Notes',
    primaryKeyName: 'id',
    query: { id },
    data: { id },
    rules: [],
});

class LegacyDbAdapter extends BaseDbAdapter {
    #row: IQueryData | null = null;

    isConnected(): boolean {
        return true;
    }

    _select(): IModelRes {
        return this.#row ? { status: true, data: this.#row } : { status: false };
    }

    _insert(): boolean {
        // Запись появляется между выборкой и вставкой, как при конкурентном запросе.
        this.#row = { id: 'one', oldValue: 1 };
        return false;
    }

    _update(request: IQuery): boolean {
        this.#row = { ...this.#row, ...request.data };
        return true;
    }

    _remove(): boolean {
        this.#row = null;
        return true;
    }
}

describe('Жизненный цикл БД', () => {
    let bot: Bot;
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('db-lifecycle');
        bot = new Bot().setLogger({ error: jest.fn(), warn: jest.fn() });
        bot.setAppConfig({ json: dir });
    });
    afterEach(async () => {
        await bot.close();
        await removeTestDir(dir);
    });

    it.each([true, false])(
        'адаптер контракта 3.1.8 обновляет занятую запись после отказа вставки (isNew=%s)',
        async (isNew) => {
            const db = new LegacyDbAdapter();
            bot.use(db);
            const request = { ...query('one'), data: { newValue: 2 } };

            expect(await db.save(request, isNew)).toBe(true);
            expect(await db.selectOne(request, request.query)).toEqual({
                status: true,
                data: { id: 'one', oldValue: 1, newValue: 2 },
            });
        },
    );

    it('старый destroy не сбрасывает TTL при повторном использовании экземпляра', async () => {
        const db = new FileAdapter();
        bot.setAppConfig({
            dbTables: [
                {
                    tableName: 'Notes',
                    primaryKeyName: 'id',
                    uniqueKeys: [],
                    indexes: [],
                    fields: {
                        id: { type: 'string', maxLength: 20 },
                        expiresAt: { type: 'string', maxLength: 40 },
                    },
                    ttl: { field: 'expiresAt', seconds: 0 },
                },
            ],
        });
        bot.use(db).clearUse().use(db);
        expect(await bot.connect()).toBe(true);
        const request = query('old');
        db._insert({ ...request, data: { id: 'old', expiresAt: 1 } });
        expect(db._select(request, request.query, true).status).toBe(false);
    });

    it.each(['повторное подключение', 'новый экземпляр'])(
        '%s сохраняет обе записи по порядку',
        async (mode) => {
            const db = new FileAdapter();
            bot.use(db);
            const gate = barrier();
            const writes: string[][] = [];
            const save = jest
                .spyOn(bot.getAppContext(), 'saveFileData')
                .mockImplementation(async (_file, data) => {
                    writes.push(Object.keys(data as object));
                    await gate.wait;
                    return true;
                });
            expect(db._insert(query('one'))).toBe(true);
            const reuse = mode === 'повторное подключение';
            if (reuse) {
                bot.clearUse();
            }
            const next = reuse ? db : new FileAdapter();
            bot.use(next);
            expect(next._insert(query('two'))).toBe(true);
            const closing = bot.close();
            await new Promise<void>((resolve) => setImmediate(resolve));
            const firstCount = save.mock.calls.length;
            gate.release();
            await closing;
            expect(firstCount).toBe(1);
            expect(writes).toEqual([['one'], ['one', 'two']]);
        },
    );

    it('не смешивает файлы разных каталогов при смене конфигурации', async () => {
        const first = new FileAdapter();
        bot.use(first);
        first._insert(query('one'));
        const other = createTestDir('db-other');
        try {
            bot.setAppConfig({ json: other });
            const second = new FileAdapter();
            bot.use(second);
            expect(second._select(query('one'), { id: 'one' }, true).status).toBe(false);
            expect(second._insert(query('two'))).toBe(true);
            await bot.close();
            expect(JSON.parse(readFileSync(join(dir, 'Notes.json'), 'utf8'))).toEqual({
                one: { id: 'one' },
            });
            expect(JSON.parse(readFileSync(join(other, 'Notes.json'), 'utf8'))).toEqual({
                two: { id: 'two' },
            });
        } finally {
            await removeTestDir(other);
        }
    });

    it('объединяет повторные закрытия одного файла, сохраняя последние изменения', async () => {
        const db = new FileAdapter();
        const gate = barrier();
        const writes: string[][] = [];
        jest.spyOn(bot.getAppContext(), 'saveFileData').mockImplementation(async (_file, data) => {
            writes.push(Object.keys(data as object));
            await gate.wait;
            return true;
        });
        for (const id of ['one', 'two', 'three']) {
            bot.use(db);
            db._insert(query(id));
            bot.clearUse();
        }
        gate.release();
        await bot.close();
        expect(writes).toEqual([['one'], ['one', 'two', 'three']]);
    });

    it('передаёт новую таблицу при смене БД во время ожидания прошлого закрытия', async () => {
        const db = new FileAdapter();
        const gate = barrier();
        const context = bot.getAppContext();
        const save = context.saveFileData.bind(context);
        jest.spyOn(context, 'saveFileData').mockImplementation(async (...args) => {
            await gate.wait;
            return save(...args);
        });
        bot.use(db);
        db._insert(query('one'));
        bot.clearUse().use(db);
        const waiting = bot.connect();
        const second = { ...query('two'), tableName: 'Other' };
        db._insert(second);
        bot.clearUse().use(db);
        const row = db._select(second, second.query, true);
        db._insert({ ...query('three'), tableName: 'Other' });
        gate.release();
        await expect(waiting).resolves.toBe(false);
        await bot.close();
        expect(row.data).toEqual({ id: 'two' });
        expect(JSON.parse(readFileSync(join(dir, 'Other.json'), 'utf8'))).toEqual({
            two: { id: 'two' },
            three: { id: 'three' },
        });
    });

    it('ошибка закрытия старой БД не мешает подключению новой', async () => {
        const first = new FileAdapter();
        bot.use(first);
        const error = jest.spyOn(bot.getAppContext(), 'logError');
        jest.spyOn(first, 'destroy').mockRejectedValueOnce(new Error('close failed'));
        bot.use(new FileAdapter());
        await expect(bot.connect()).resolves.toBe(true);
        await bot.close();
        expect(error).toHaveBeenCalledWith(
            expect.stringContaining('close failed'),
            expect.anything(),
        );
    });

    it.each(['объект', 'поле', 'поле и кэш'])(
        'адаптер без Base заменяет %s подключения',
        async (mode) => {
            const first = new FileAdapter();
            const destroy = jest.spyOn(first, 'destroy');
            bot.use(first);
            await bot.connect();
            const previous = bot.getAppContext().database;
            first._insert(query('saved'));
            const next = new FileAdapter();
            jest.spyOn(next, 'init').mockImplementation((context) => {
                if (mode === 'объект') {
                    context.database = { adapter: next };
                } else {
                    context.database.adapter = next;
                    if (mode === 'поле и кэш') {
                        context.database.databaseInfo = { Other: undefined };
                    }
                }
            });
            const connect = jest.spyOn(next, 'connect').mockReturnValue(true);
            const close = jest.spyOn(next, 'destroy');
            bot.use(next);
            expect(bot.getAppContext().database.databaseInfo).toStrictEqual(
                mode === 'поле и кэш' ? { Other: undefined } : undefined,
            );
            await expect(bot.connect()).resolves.toBe(true);
            await bot.close();
            expect(previous.adapter).toBe(first);
            expect(JSON.parse(readFileSync(join(dir, 'Notes.json'), 'utf8'))).toEqual({
                saved: { id: 'saved' },
            });
            expect(connect).toHaveBeenCalledTimes(1);
            expect(destroy).toHaveBeenCalledTimes(1);
            expect(close).toHaveBeenCalledTimes(1);
        },
    );

    it('clearUse снимает БД, зарегистрированную другим плагином', async () => {
        const db = new FileAdapter();
        const destroy = jest.spyOn(db, 'destroy');
        const cleanup = jest.fn();
        bot.use({
            init(context) {
                context.database.adapter = db;
            },
            destroy: cleanup,
        });
        bot.clearUse();
        expect(bot.getAppContext().database.adapter).toBeUndefined();
        await bot.close();
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('синхронный connect сразу передаёт строки следующему адаптеру', async () => {
        const first = new FileAdapter();
        bot.use(first);
        const connecting = bot.connect();
        first._insert(query('one'));
        const next = new FileAdapter();
        bot.use(next);
        expect(next._select(query('one'), { id: 'one' }, true).data).toEqual({ id: 'one' });
        await connecting;
    });

    it.each(['select', 'insert', 'проверка дубликата'])(
        'save не продолжает запись в новой регистрации того же адаптера после %s',
        async (stage) => {
            const db = new FileAdapter();
            bot.use(db);
            const update = jest.spyOn(db, 'update');
            const realInsert = db.insert.bind(db);
            if (stage === 'проверка дубликата') {
                expect(db._insert(query('one'))).toBe(true);
            }
            const insert = jest.spyOn(db, 'insert').mockImplementation(async (request) => {
                if (stage === 'проверка дубликата') {
                    return realInsert(request);
                }
                if (stage === 'insert') {
                    bot.clearUse().use(db);
                }
                return false;
            });
            const select = jest.spyOn(db, 'selectOne').mockImplementation(async () => {
                if (stage !== 'insert') {
                    bot.clearUse().use(db);
                }
                return { status: true, data: { id: 'one' } };
            });
            const saving = db.save(query('one'), stage !== 'select');
            expect(await saving).toBe(false);
            expect(update).not.toHaveBeenCalled();
            expect(insert).toHaveBeenCalledTimes(stage === 'select' ? 0 : 1);
            expect(select).toHaveBeenCalledTimes(stage === 'insert' ? 0 : 1);
        },
    );

    it('close дожидается сохранения заменённого адаптера', async () => {
        const first = new FileAdapter();
        const gate = barrier();
        jest.spyOn(bot.getAppContext(), 'saveFileData').mockImplementation(async () => {
            await gate.wait;
            return true;
        });
        bot.use(first);
        first._insert(query('one'));
        bot.use(new FileAdapter());
        const done = jest.fn();
        const closing = bot.close().then(done);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const early = done.mock.calls.length;
        gate.release();
        await closing;
        expect(early).toBe(0);
    });

    it.each(['connect', 'ensureSchema', 'прямой connect'])(
        'закрывает клиент ровно один раз при отключении во время %s',
        async (stage) => {
            const gate = barrier();
            const started = barrier();
            const close = jest.fn(async () => undefined);
            const createIndex = jest.fn(async () => {
                if (stage === 'ensureSchema') {
                    started.release();
                    await gate.wait;
                }
            });
            const collection = { createIndex };
            const database = {
                command: async (): Promise<boolean> => true,
                collection: (): typeof collection => collection,
            };
            const client = { close, db: (): typeof database => database };
            class TestMongo extends MongoAdapter {
                protected override async _loadMongo(): Promise<typeof import('mongodb')> {
                    return {
                        ServerApiVersion: { v1: '1' },
                        MongoClient: class {
                            async connect(): Promise<unknown> {
                                if (stage !== 'ensureSchema') {
                                    started.release();
                                    await gate.wait;
                                }
                                return client;
                            }
                            db(): unknown {
                                return client.db();
                            }
                            close = close;
                        },
                    } as unknown as typeof import('mongodb');
                }
            }
            const db = new TestMongo({ host: 'localhost', database: 'example' });
            bot.use(db);
            const direct = stage === 'прямой connect';
            const pending = direct ? db.connect() : bot.connect();
            const waiter = direct ? db.connect() : bot.connect();
            await started.wait;
            bot.clearUse();
            if (stage === 'ensureSchema') {
                bot.use(db);
            }
            const closing = bot.close();
            await new Promise<void>((resolve) => setImmediate(resolve));
            gate.release();
            const results = await Promise.all([pending, waiter]);
            await closing;
            expect(results).toEqual([false, false]);
            expect(createIndex).toHaveBeenCalledTimes(stage === 'ensureSchema' ? 1 : 0);
            expect(close).toHaveBeenCalledTimes(1);
            expect(await db.isConnected()).toBe(false);
        },
    );
});
