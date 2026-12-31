/**
 * Изменение и удаление строки применяют полный фильтр по её области.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

    it('принимает нулевой ключ и отдаёт массив строк без фильтра', () => {
        const request = query({ id: 0 });
        expect(adapter._insert({ ...request, data: { id: 0 } })).toBe(true);
        expect(adapter._select(request, null).data).toEqual([{ id: 0 }]);
        expect(adapter._remove(request)).toBe(true);
    });

    it.each([{ uniqueKeys: [] }, { uniqueKeys: ['platform'] }])(
        'сохраняет доступ к строке с двоеточием в ключе JSON (uniqueKeys=$uniqueKeys)',
        async ({ uniqueKeys }) => {
            adapter.ensureSchema([
                {
                    tableName: 'MessageHistory',
                    primaryKeyName: 'id',
                    uniqueKeys,
                    fields: {},
                    indexes: [],
                },
            ]);
            writeFileSync(
                join(dir, 'MessageHistory.json'),
                JSON.stringify({ 'stock:7': { qty: 1 } }),
            );
            const request = query({ id: 'stock:7' });

            expect(await adapter.update({ ...request, data: { qty: 2 } })).toBe(true);
            expect(await adapter.select(request, request.query, true)).toEqual({
                status: true,
                data: { qty: 2 },
            });
            expect(await adapter.remove(request)).toBe(true);
            expect(await adapter.select(request, request.query, true)).toEqual({ status: false });
        },
    );

    it('сопоставляет числовое имя поля с ключом JSON и учитывает остальные условия', () => {
        const request = { ...query({ 0: 7 }), primaryKeyName: 0 };
        const row = { 0: '7', name: 'A' };
        expect(adapter._insert({ ...request, data: row })).toBe(true);
        expect(adapter._select(request, request.query, true).data).toEqual(row);
        expect(adapter._select(request, { 0: 7, name: 'A' }, true).status).toBe(false);
        expect(adapter._select(request, { 0: '7', name: 'A' }, true).data).toEqual(row);
    });

    it.each([0, 7])('обращается по ключу %i одинаково при чтении, изменении и удалении', (id) => {
        const request = query({ id });
        const row = { id: String(id), name: 'A' };
        expect(adapter._insert({ ...request, data: row })).toBe(true);
        expect(adapter._select(request, request.query, true).data).toEqual(row);
        const filtered = query({ name: 'A', id });
        expect(adapter._select(filtered, filtered.query, true).status).toBe(false);
        adapter._update({ ...filtered, data: { name: 'B' } });
        adapter._remove(filtered);
        expect(adapter._select(request, request.query, true).data).toEqual({
            id: String(id),
            name: 'A',
        });
        adapter._update({ ...request, data: { name: 'C' } });
        expect(adapter._select(request, request.query, true).data).toEqual({
            id: String(id),
            name: 'C',
        });
        adapter._remove(request);
        expect(adapter._select(request, request.query, true).status).toBe(false);
    });

    it('изолирует таблицы при чередовании, закрытии и повторном открытии', async () => {
        const names = ['UsersData', 'CustomA', 'CustomB'];
        for (const tableName of names) {
            expect(
                adapter._insert({ ...query({ id: 1 }), tableName, data: { id: 1, tableName } }),
            ).toBe(true);
        }
        await adapter.close('CustomA');
        for (const tableName of names) {
            const request = { ...query({ id: 1 }), tableName };
            expect(adapter._select(request, request.query, true).data).toEqual({
                id: 1,
                tableName,
            });
        }
    });

    it('читает имя из запроса один раз для поиска и отложенной записи', () => {
        const name = jest.fn(() => 'Orders').mockReturnValueOnce('Customers');
        const request = {
            ...query({ id: 1 }),
            get tableName(): string {
                return name();
            },
            data: { id: 1 },
        };
        expect(adapter._insert(request)).toBe(true);
        expect(name).toHaveBeenCalledTimes(1);
        expect(adapter.getFileData('Customers')['1']).toEqual({ id: 1 });
        expect(adapter.getFileData('Orders')).toEqual({});
    });

    it('оставляет один таймер при смене кэша и отменяет его при закрытии', async () => {
        jest.useFakeTimers();
        try {
            const before = jest.getTimerCount();
            const request = query({ id: 1 });
            adapter._insert({ ...request, data: { id: 1 } });
            const cache = adapter.getCachedFileData(request.tableName);
            adapter.setCachedFileData(request.tableName, {
                version: 1,
                data: {},
                isFileRead: true,
            });
            const next = adapter.getCachedFileData(request.tableName);
            expect(next.timeOutId).toBeDefined();
            expect(next.timeOutId).toBe(cache.timeOutId);
            expect(next.forceTimeOutId).toBeUndefined();
            expect(jest.getTimerCount()).toBe(before + 1);
            await adapter.close(request.tableName);
            expect(jest.getTimerCount()).toBe(before);
        } finally {
            jest.useRealTimers();
        }
    });

    it('учитывает переопределённый кэш и не передаёт в него ошибочные имена', () => {
        const cache = { version: 1, data: { a: { id: 'a' } }, isFileRead: true };
        const read = jest.spyOn(adapter, 'getCachedFileData').mockReturnValue(cache);
        const request = query({ id: 'a' });
        try {
            expect(adapter._select(request, request.query, true).data).toEqual({ id: 'a' });
            expect(() => adapter.getFileData('../bad')).toThrow();
            expect(read).toHaveBeenCalledTimes(1);
        } finally {
            read.mockRestore();
        }
    });

    it('отменяет заменённые таймеры и освобождает кэш таблицы', () => {
        jest.useFakeTimers();
        try {
            const before = jest.getTimerCount();
            const request = query({ id: 1 });
            adapter._insert({ ...request, data: { id: 1 } });
            const previous = adapter.getCachedFileData(request.tableName);
            previous.forceTimeOutId = setTimeout(() => undefined, 5000);
            expect(jest.getTimerCount()).toBe(before + 2);
            const cache = {
                version: 1,
                data: {},
                isFileRead: true,
                timeOutId: null,
                forceTimeOutId: null,
            };
            adapter.setCachedFileData(request.tableName, cache);
            expect(jest.getTimerCount()).toBe(before);
            adapter.setCachedFileData(request.tableName, undefined);
            expect(adapter.getCachedFileData(request.tableName).isFileRead).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    it('при переопределённом чтении передаёт только проверенные имена', () => {
        const read = jest.spyOn(adapter, 'getFileData').mockReturnValue({ a: { id: 'a' } });
        const request = query({ id: 'a' });
        expect(adapter._select(request, request.query, true).status).toBe(true);
        expect(adapter._select({ ...request, tableName: '../bad' }, null).status).toBe(false);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it.each([
        '',
        '../outside',
        '..\\outside',
        'C:outside',
        '__proto__',
        'prototype',
        'constructor',
        'toString',
        'a\0b',
    ])('отклоняет имя таблицы %s', (tableName) => {
        const request = { ...query({ id: 1 }), tableName, data: { id: 1 } };
        expect(adapter._select(request, null).status).toBe(false);
        expect(adapter._insert(request)).toBe(false);
        expect(adapter._update(request)).toBe(false);
        expect(adapter._remove(request)).toBe(false);
        expect(() => adapter.getFileData(tableName)).toThrow();
        expect(() => adapter.getCachedFileData(tableName)).toThrow();
        expect(() => adapter.setCachedFileData(tableName, undefined)).toThrow();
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
