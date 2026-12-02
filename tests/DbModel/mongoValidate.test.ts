/**
 * Регресс: `MongoAdapter.validate` вызывал `Text.resize(element[data] as string, max)`
 * для строковых правил и падал на числовом значении (`text.charCodeAt is not a
 * function`). Числовой userId — допустимое состояние `UsersData` (VK в 3.1.x),
 * поэтому адаптер обязан вести себя как FileAdapter: строковые правила к
 * нестроковым значениям не применяются, значение сохраняется как есть.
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
    ctx.database.databaseInfo = {
        mongoClient: null,
        mongoConnect: { db: (): unknown => ({ collection: (): unknown => collection }) } as never,
    };
    return adapter;
}

function query(data: Record<string, unknown> | null): IQuery {
    return {
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        rules: RULES,
        query: null,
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

    it('строка по-прежнему обрезается по max', () => {
        const adapter = createAdapter({});
        const result = adapter.validate(query(null), { userId: 'x'.repeat(300) });
        expect(result.userId).toMatch(/^x{247}\.\.\.$/);
    });

    it('_insert сохраняет числовой userId числом, а не строкой', async () => {
        const insertOne = jest.fn().mockResolvedValue({ insertedId: 'x' });
        const adapter = createAdapter({ insertOne });

        await expect(adapter._insert(query({ userId: 123, platform: 'vk' }))).resolves.toBe(true);
        expect(insertOne).toHaveBeenCalledWith(
            expect.objectContaining({ userId: 123, platform: 'vk' }),
        );
    });
});
