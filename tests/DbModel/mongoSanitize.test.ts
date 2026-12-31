/**
 * Тесты санитизации NoSQL-инъекций в MongoAdapter (#isSafeMongoQuery).
 *
 * Стандартный поток фреймворка передаёт в where скалярный userId (объекты
 * размываются escapeString), но кастомные модели и пользовательские where
 * могут пронести в драйвер объект-оператор. Защита стоит до обращения к
 * коллекции — поэтому тестируется без реального соединения.
 *
 * Баланс регрессии: операторы сравнения ($gt, $in, $ne, $or…) — ДОКУМЕНТИРОВАННЫЙ
 * API фреймворка (JSDoc IQueryData, dbAdapter.md), они обязаны работать.
 * Запрещены только исполняющие на сервере БД ($where, $function, $accumulator,
 * $expr), незнакомые $-операторы и ключи прототипа (в т.ч. внутри dotted-путей).
 */
import { AppContext } from '../../src';
import { MongoAdapter } from '../../src/plugins';
import { DocumentTokens } from '../../src/models/DocumentTokens';
import type { IQuery } from '../../src/models/db';

describe('MongoAdapter: санитизация NoSQL-инъекций', () => {
    let appContext: AppContext;
    let adapter: MongoAdapter;
    let collectionCalls: string[];
    let collections: Record<string, Record<string, jest.Mock>>;

    beforeEach(() => {
        appContext = new AppContext();
        appContext.setLogger({
            error: () => {},
            warn: () => {},
            log: () => {},
        });
        adapter = new MongoAdapter();
        adapter.init(appContext);
        collectionCalls = [];
        collections = {};
        // Имитируем подключённое состояние: методы-обёртки (query/_query) работают,
        // а перехват db.collection() фиксирует любые попытки добраться до драйвера.
        // Коллекции кэшируются по имени — как реальный Db, чтобы mock'и не терялись.
        const makeCollection = (name: string): Record<string, jest.Mock> => {
            collections[name] ??= {
                findOne: jest.fn().mockResolvedValue(null),
                find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) }),
                insertOne: jest.fn().mockResolvedValue({ insertedId: 'x' }),
                updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
                deleteOne: jest.fn().mockResolvedValue({ deletedCount: 0 }),
            };
            return collections[name];
        };
        const fakeDb = {
            collection: (name: string): Record<string, jest.Mock> => {
                collectionCalls.push(name);
                return makeCollection(name);
            },
        };
        (appContext.database as { databaseInfo: unknown }).databaseInfo = {
            mongoClient: {},
            mongoConnect: {
                db: (): unknown => fakeDb,
            },
        };
        (appContext.database as { isSendConnect?: boolean }).isSendConnect = true;
    });

    const queryOf = (where: Record<string, unknown>): IQuery =>
        ({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: where,
            data: {},
        }) as unknown as IQuery;

    it('сравнивает прочитанный срок токена документа как BSON Date при удалении', async () => {
        appContext.database.adapter = adapter;
        const model = new DocumentTokens(appContext, 'document-key');
        const expiresAt = new Date('2030-01-01T00:00:00.000Z');

        await expect(model.removeIfUnchanged('file-id', expiresAt)).resolves.toBe(true);
        expect(collections.DocumentTokens?.deleteOne).toHaveBeenCalledWith({
            id: 'document-key',
            token: 'file-id',
            expiresAt,
        });
    });

    it('сохраняет запись документа, срок которой отсутствует или не поддаётся сравнению', async () => {
        appContext.database.adapter = adapter;
        const model = new DocumentTokens(appContext, 'document-key');
        for (const expiresAt of [undefined, null, {}, new Date(Number.NaN)]) {
            expect(await model.removeIfUnchanged('file-id', expiresAt)).toBeUndefined();
        }
        expect(collectionCalls).toEqual([]);
    });

    it('не передаёт драйверу пустые условия записи и строки без ключа', async () => {
        for (const query of [null, {}, { userId: undefined }]) {
            const request = { ...queryOf({}), query, data: { name: 'new' } };
            expect(await adapter._update(request)).toBe(false);
            expect(await adapter._remove(request)).toBe(false);
            expect(await adapter._insert({ ...request, data: query })).toBe(false);
        }
        expect((await adapter._select(queryOf({}), { 'user.$ne': 'x' }, true)).status).toBe(false);
        expect(collectionCalls).toEqual([]);
        expect(await adapter._insert({ ...queryOf({}), data: { userId: 0 } })).toBe(true);
    });

    it.each(['ключ уже занят', 'дубликат при вставке', 'ошибка вставки'] as const)(
        'save учитывает причину отказа MongoDB: %s',
        async (cause) => {
            const row = { userId: '42', age: 30 };
            const findOne = jest.fn().mockResolvedValue(row);
            const insertOne = jest.fn();
            const updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
            if (cause !== 'ключ уже занят') {
                findOne.mockResolvedValueOnce(null);
                const error = new Error('Вставка отклонена');
                insertOne.mockRejectedValue(
                    cause === 'дубликат при вставке'
                        ? Object.assign(error, { code: 11_000 })
                        : error,
                );
            }
            collections.UsersData = { findOne, insertOne, updateOne };

            const saved = await adapter.save(
                { ...queryOf({ userId: '42' }), data: { age: 31 } },
                true,
            );

            const recovered = cause !== 'ошибка вставки';
            expect(saved).toBe(recovered);
            expect(findOne).toHaveBeenCalledTimes(recovered ? 2 : 1);
            expect(updateOne).toHaveBeenCalledTimes(recovered ? 1 : 0);
        },
    );

    describe('запрещено (NoSQL-инъекция)', () => {
        it('_select отвергает $where в where до обращения к коллекции', async () => {
            const res = await adapter._select(
                { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                { $where: 'sleep(1000)' } as never,
                true,
            );
            expect(res).toEqual({
                status: false,
                error: 'Запрос содержит запрещённые ключи (NoSQL-инъекция)',
            });
            expect(collectionCalls).toHaveLength(0);
        });

        it('_select отвергает $function и незнакомые операторы', async () => {
            for (const op of ['$function', '$accumulator', '$expr', '$randomFuture']) {
                const res = await adapter._select(
                    { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                    { age: { [op]: {} } } as never,
                    true,
                );
                expect(res.status).toBe(false);
            }
            expect(collectionCalls).toHaveLength(0);
        });

        it('_select отвергает __proto__ из JSON.parse (own property)', async () => {
            // __proto__ через литерал объекта не создаёт own-ключ, поэтому инъекцию
            // эмулируем JSON.parse — реальный путь входящих данных
            const where = JSON.parse('{"userId": "ok", "__proto__": {"polluted": true}}');
            const res = await adapter._select(
                { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                where,
                true,
            );
            expect(res).toEqual({
                status: false,
                error: 'Запрос содержит запрещённые ключи (NoSQL-инъекция)',
            });
            expect(collectionCalls).toHaveLength(0);
        });

        it('_select отвергает ключи прототипа в dotted-путях', async () => {
            const res = await adapter._select(
                { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                { 'a.__proto__.x': 1 } as never,
                true,
            );
            expect(res.status).toBe(false);
            expect(collectionCalls).toHaveLength(0);
        });

        it('_select отвергает вложенность глубже 10 уровней', async () => {
            // Лист безопасный — отказ обязан дать именно предел глубины, а не $where.
            let where: Record<string, unknown> = { safe: 1 };
            for (let i = 0; i < 12; i++) {
                where = { nested: where };
            }
            const res = await adapter._select(
                { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                where as never,
                true,
            );
            expect(res).toEqual({
                status: false,
                error: 'Запрос содержит запрещённые ключи (NoSQL-инъекция)',
            });
            expect(collectionCalls).toHaveLength(0);
        });

        it('_remove отвергает $where в where', async () => {
            const res = await adapter._remove(queryOf({ $where: 'true' }));
            expect(res).toBe(false);
            expect(collectionCalls).toHaveLength(0);
        });

        it('_update отвергает $-ключи в данных (фреймворк сам добавляет $set)', async () => {
            const res = await adapter._update({
                ...queryOf({ userId: 'ok' }),
                data: { $set: { evil: 1 } },
            } as unknown as IQuery);
            expect(res).toBe(false);
            expect(collectionCalls).toHaveLength(0);
        });

        it('_insert отвергает $-ключи в данных', async () => {
            const res = await adapter._insert({
                ...queryOf({}),
                data: { userId: 'ok', $ne: 1 },
            } as unknown as IQuery);
            expect(res).toBe(false);
            expect(collectionCalls).toHaveLength(0);
        });
    });

    describe('разрешено (документированный API: операторы сравнения в where)', () => {
        it('_select пропускает {age: {$gt: 18}} — без обращения к фильтру защиты', async () => {
            collections.UsersData = {
                findOne: jest.fn().mockResolvedValue({ userId: 'user-1', age: 25 }),
                find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) }),
                insertOne: jest.fn(),
                updateOne: jest.fn(),
                deleteOne: jest.fn(),
            };
            const res = await adapter._select(
                { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                { age: { $gt: 18 } } as never,
                true,
            );
            expect(res).toEqual({ status: true, data: { userId: 'user-1', age: 25 } });
            expect(collectionCalls).toEqual(['UsersData']);
        });

        it.each([
            ['$in', { city: { $in: ['Moscow', 'Sochi'] } }],
            ['$nin', { city: { $nin: ['Moscow'] } }],
            ['$or', { $or: [{ a: 1 }, { b: 2 }] }],
            ['$and', { $and: [{ a: 1 }, { b: 2 }] }],
            ['$elemMatch', { tags: { $elemMatch: { $gt: 5 } } }],
        ])('_select пропускает оператор %s', async (_operator, where) => {
            const res = await adapter._select(
                { tableName: 'UsersData', primaryKeyName: 'userId' } as unknown as IQuery,
                where as never,
                true,
            );
            // Запрос дошёл до драйвера (пустая коллекция — «не найдено», не ошибка защиты).
            expect(collectionCalls).toEqual(['UsersData']);
            expect(res).toEqual({ status: false });
        });

        it('_remove пропускает оператор сравнения в where', async () => {
            const res = await adapter._remove(queryOf({ age: { $lt: 18 } }));
            expect(res).toBe(true);
        });
    });
});
