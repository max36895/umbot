/**
 * Регрессии аудита 24.12.2026 по адаптерам БД: коллизия составного ключа
 * FileAdapter и выбор базы для ping в MongoAdapter.
 */
import { writeFileSync } from 'fs';
import { join } from 'path';
import { AppContext } from '../../src';
import { FileAdapter, MongoAdapter } from '../../src/plugins';
import type { IQuery } from '../../src';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

describe('FileAdapter: экранирование составного ключа', () => {
    let dir: string;
    let adapter: FileAdapter;

    beforeEach(() => {
        dir = createTestDir('filedb-key');
        writeFileSync(join(dir, 'UsersData.json'), '{}', 'utf8');
        const ctx = new AppContext();
        ctx.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        ctx.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(ctx);
    });

    afterEach(async () => {
        await adapter.destroy();
        await removeTestDir(dir);
    });

    const query = (data: Record<string, unknown> | null): IQuery => ({
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        query: data ? { platform: data.platform, userId: data.userId } : null,
        data,
        rules: [],
    });

    it('не смешивает строки (a:b, 1) и (a, b:1)', () => {
        expect(adapter._insert(query({ platform: 'a:b', userId: 1, data: 'first' }))).toBe(true);
        expect(adapter._insert(query({ platform: 'a', userId: 'b:1', data: 'second' }))).toBe(true);

        const first = adapter._select(query(null), { platform: 'a:b', userId: 1 }, true);
        const second = adapter._select(query(null), { platform: 'a', userId: 'b:1' }, true);
        expect(first.status).toBe(true);
        expect((first.data as { data: string }).data).toBe('first');
        expect(second.status).toBe(true);
        expect((second.data as { data: string }).data).toBe('second');
    });

    it('читает строку прежнего формата с неэкранированным ключом', () => {
        writeFileSync(
            join(dir, 'UsersData.json'),
            JSON.stringify({
                'a:b:1': { platform: 'a:b', userId: 1, data: 'legacy' },
            }),
            'utf8',
        );
        const found = adapter._select(query(null), { platform: 'a:b', userId: 1 }, true);
        expect(found.status).toBe(true);
        expect((found.data as { data: string }).data).toBe('legacy');
        // Тот же старый ключ не отдаёт строку чужой паре значений.
        const foreign = adapter._select(query(null), { platform: 'a', userId: 'b:1' }, true);
        expect(foreign.status).toBe(false);
    });
});

describe('MongoAdapter: isConnected пингует рабочую базу', () => {
    it('передаёт имя базы из конфигурации в client.db()', async () => {
        const dbNames: string[] = [];
        const fakeClient = {
            db(name?: string): { command: () => Promise<{ ok: number }> } {
                dbNames.push(String(name));
                return { command: async (): Promise<{ ok: number }> => ({ ok: 1 }) };
            },
        };
        const ctx = new AppContext();
        ctx.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        ctx.setAppConfig({ db: { host: 'localhost', database: 'appdb' } });
        const adapter = new MongoAdapter();
        adapter.init(ctx);
        (adapter as unknown as { databaseInfo: Record<string, unknown> }).databaseInfo = {
            mongoClient: fakeClient,
            mongoConnect: (): undefined => undefined,
        };

        await expect(adapter.isConnected()).resolves.toBe(true);
        expect(dbNames).toEqual(['appdb']);
    });
});
