/**
 * Регресс: `_update`/`_remove` обязаны применять полный фильтр, как `_select`.
 * Иначе запись с тем же первичным ключом можно изменить или удалить условием
 * из чужой области (`platform` + `conversationId` у истории сообщений).
 */
import { AppContext, IQuery } from '../../src';
import { FileAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const noopLogger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

describe('FileAdapter: полный фильтр update/remove', () => {
    let dir = '';
    let adapter: FileAdapter;

    /** Таблица истории: первичный ключ `id`, область — два обычных поля. */
    const query = (values: Record<string, unknown>): IQuery => ({
        query: values,
        data: null,
        tableName: 'MessageHistory',
        primaryKeyName: 'id',
        rules: [],
    });

    beforeEach(() => {
        dir = createTestDir('fileScope');
        const appContext = new AppContext();
        appContext.setLogger(noopLogger);
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(appContext);
    });

    afterEach(async () => {
        await adapter.destroy();
        await removeTestDir(dir);
    });

    it('update с чужим значением области не меняет строку', () => {
        adapter._insert({
            ...query({ id: 'a' }),
            data: { id: 'a', platform: 'telegram', conversationId: 'cA', text: 'A' },
        });

        expect(
            adapter._update({
                ...query({ id: 'a', platform: 'telegram', conversationId: 'cB' }),
                data: { text: 'hacked' },
            }),
        ).toBe(true);

        const row = adapter._select(query({}), { id: 'a' }, true);
        expect(row.status).toBe(true);
        expect((row.data as Record<string, unknown>).text).toBe('A');
    });

    it('remove с чужим значением области не удаляет строку', () => {
        adapter._insert({
            ...query({ id: 'b' }),
            data: { id: 'b', platform: 'telegram', conversationId: 'cB', text: 'B' },
        });

        expect(
            adapter._remove(query({ id: 'b', platform: 'telegram', conversationId: 'cA' })),
        ).toBe(true);

        expect(adapter._select(query({}), { id: 'b' }, true).status).toBe(true);
    });

    it('update/remove по совпавшей области работают как раньше', () => {
        adapter._insert({
            ...query({ id: 'c' }),
            data: { id: 'c', platform: 'telegram', conversationId: 'cC', text: 'old' },
        });

        expect(
            adapter._update({
                ...query({ id: 'c', platform: 'telegram', conversationId: 'cC' }),
                data: { text: 'new' },
            }),
        ).toBe(true);
        expect(
            (adapter._select(query({}), { id: 'c' }, true).data as Record<string, unknown>).text,
        ).toBe('new');

        expect(
            adapter._remove(query({ id: 'c', platform: 'telegram', conversationId: 'cC' })),
        ).toBe(true);
        expect(adapter._select(query({}), { id: 'c' }, true).status).toBe(false);
    });
});
