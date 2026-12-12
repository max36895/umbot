/**
 * Числовые userId сохраняются без применения правил для строк.
 */
import { AppContext, IModelRules, IQuery } from '../../src';
import { MongoAdapter } from '../../src/plugins';

const RULES: IModelRules[] = [{ name: ['userId'], type: 'string', max: 250 }];

function createAdapter(collection: Record<string, unknown>): MongoAdapter {
    const ctx = new AppContext();
    ctx.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    ctx.setAppConfig({ db: { host: 'mongodb://localhost', database: 'test' } });
    const adapter = new MongoAdapter();
    adapter.init(ctx);
    // Проверка занятого ключа перед вставкой: по умолчанию «свободно».
    const collectionMock = { findOne: jest.fn().mockResolvedValue(null), ...collection };
    ctx.database.databaseInfo = {
        mongoClient: null,
        mongoConnect: {
            db: (): unknown => ({ collection: (): unknown => collectionMock }),
        } as never,
    };
    return adapter;
}

function query(
    data: Record<string, unknown> | null,
    where: Record<string, unknown> | null = null,
): IQuery {
    return {
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        rules: RULES,
        query: where,
        data,
    };
}

describe('MongoAdapter.validate: строковые правила и нестроковые значения', () => {
    it('числовое значение остаётся числом и не бросает TypeError', () => {
        const adapter = createAdapter({});
        expect(adapter.validate(query(null), { userId: 123 })).toEqual({ userId: 123 });
    });

    it('boolean и объект сохраняются как есть: "[object Object]" не появляется', () => {
        const adapter = createAdapter({});
        const nested = { value: 1 };
        expect(adapter.validate(query(null), { userId: true })).toEqual({ userId: true });
        expect(adapter.validate(query(null), { userId: nested })).toEqual({ userId: nested });
    });

    it('ключевое поле не обрезается, неключевое — обрезается по max', () => {
        const adapter = createAdapter({});
        const userId = 'x'.repeat(300);
        const request = query(null);
        request.rules = [{ name: ['userId', 'data'], type: 'string', max: 250 }];
        const result = adapter.validate(request, { userId, data: 'y'.repeat(300) });
        expect(result.userId).toBe(userId);
        expect(result.data).toMatch(/^y{247}\.\.\.$/);
    });

    it('_insert отклоняет ключ длиннее max и не обращается к драйверу', async () => {
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const adapter = createAdapter({ insertOne });

        await expect(
            adapter._insert(query({ userId: 'x'.repeat(300), platform: 'vk' })),
        ).resolves.toBe(false);
        expect(insertOne).not.toHaveBeenCalled();
    });

    it('_update отклоняет ключ длиннее max в data', async () => {
        const updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
        const adapter = createAdapter({ updateOne });

        await expect(
            adapter._update(
                query({ userId: 'x'.repeat(300), data: 'state' }, { userId: '42', platform: 'vk' }),
            ),
        ).resolves.toBe(false);
        expect(updateOne).not.toHaveBeenCalled();
    });

    it('_select ищет по исходному ключу, а не по обрезанному', async () => {
        const findOne = jest.fn(async () => null);
        const adapter = createAdapter({ findOne });
        const userId = 'x'.repeat(300);

        await adapter._select(query(null), { userId, platform: 'vk' }, true);

        expect(findOne).toHaveBeenCalledWith({ userId, platform: 'vk' });
    });

    it('_insert сохраняет числовой userId числом, а не строкой', async () => {
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const adapter = createAdapter({ insertOne });

        await expect(adapter._insert(query({ userId: 123, platform: 'vk' }))).resolves.toBe(true);
        expect(insertOne).toHaveBeenCalledWith(
            expect.objectContaining({ userId: 123, platform: 'vk' }),
        );
    });

    it('_insert возвращает false, если ключ уже занят, и не вызывает драйвер вставки', async () => {
        const findOne = jest.fn().mockResolvedValue({ _id: 'existing' });
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const adapter = createAdapter({ findOne, insertOne });

        await expect(adapter._insert(query({ userId: '42', platform: 'vk' }))).resolves.toBe(false);
        expect(findOne).toHaveBeenCalledWith(
            { userId: '42', platform: 'vk' },
            { projection: { _id: 1 } },
        );
        expect(insertOne).not.toHaveBeenCalled();
    });

    it('_insert переводит ошибку уникального индекса в false (гонка запросов)', async () => {
        const insertOne = jest
            .fn()
            .mockRejectedValue(Object.assign(new Error('dup'), { code: 11000 }));
        const adapter = createAdapter({ insertOne });

        await expect(adapter._insert(query({ userId: '42', platform: 'vk' }))).resolves.toBe(false);
    });
});
