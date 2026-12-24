/**
 * Тесты сохранности данных FileAdapter при завершении работы (close/destroy).
 *
 * Раньше close() форсил запись только при живых таймерах: если debounce-таймер
 * уже отработал, а асинхронная запись (tmp+rename) ещё была в полёте, graceful
 * shutdown убивал процесс до её завершения — последние изменения терялись.
 * Также повторный close() после сброса кэша мог перезаписать файл пустым объектом.
 */
import { mkdirSync, writeFileSync, readFileSync, utimesSync } from 'fs';
import fs from 'node:fs';
import { join } from 'path';
import { AppContext, type IQuery } from '../../src';
import { FileAdapter } from '../../src/plugins';
import * as fileUtils from '../../src/utils/standard/util';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

function readTable(dir: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(dir, 'UsersData.json'), 'utf8')) as Record<string, unknown>;
}

describe('FileAdapter: сохранность данных при close/destroy', () => {
    let dir: string;
    let appContext: AppContext;
    let adapter: FileAdapter;

    beforeEach(() => {
        dir = createTestDir('filedb-shutdown');
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify({}), 'utf8');
        appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(appContext);
    });

    afterEach(async () => {
        // Тесты закрывают только UsersData, а init() предзагружает ещё
        // SoundTokens/ImageTokens: их debounce-таймеры переживают removeTestDir
        // и пересоздают папку с пустыми таблицами. destroy() чистит все.
        await adapter.destroy();
        await removeTestDir(dir);
    });

    const request: IQuery = {
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        query: { userId: '42' },
        data: { userId: '42', score: 2 },
        rules: [],
    };

    it.each(['{"42":', '[]', 'null', '42', '{"42":null}'])(
        'сообщает об ошибке повреждённой таблицы %s и сохраняет исходный файл',
        async (contents) => {
            const file = join(dir, 'UsersData.json');
            writeFileSync(file, contents);
            const selected = await adapter.selectOne(request, request.query);
            const inserted = await adapter.insert(request);
            const updated = await adapter.update(request);
            const removed = await adapter.remove(request);

            await adapter.close(request.tableName);

            expect(readFileSync(file, 'utf8')).toBe(contents);
            expect(selected).toEqual({ status: false, error: expect.any(String) });
            expect(inserted).toBe(false);
            expect(updated).toBe(false);
            expect(removed).toBe(false);
        },
    );

    it.each(['statSync', 'freadSync'] as const)(
        'при сбое %s не сбрасывает таблицу на диск и повторяет чтение после восстановления',
        async (method) => {
            const file = join(dir, 'UsersData.json');
            const rows = { '42': { userId: '42', score: 1 }, '99': { userId: '99', score: 9 } };
            writeFileSync(file, JSON.stringify(rows));
            const error = Object.assign(new Error('Нет доступа к файлу'), { code: 'EACCES' });
            const stat = fs.statSync;
            const failure =
                method === 'statSync'
                    ? jest.spyOn(fs, 'statSync').mockImplementation((path, options) => {
                          if (path === file) {
                              throw error;
                          }
                          return stat(path, options);
                      })
                    : jest.spyOn(fileUtils, 'freadSync').mockReturnValue({ success: false, error });
            let selected;
            let inserted;
            try {
                selected = await adapter.selectOne(request, request.query);
                inserted = await adapter.insert({ ...request, data: { userId: '7' } });
                await adapter.close(request.tableName);
            } finally {
                failure.mockRestore();
            }

            expect(readTable(dir)).toEqual(rows);
            expect(selected).toEqual({ status: false, error: expect.any(String) });
            expect(inserted).toBe(false);
            expect(await adapter.update(request)).toBe(true);
            await adapter.close(request.tableName);
            expect(readTable(dir)).toEqual({ ...rows, '42': request.data });
        },
    );

    it('считает каталог на месте файла таблицы ошибкой чтения', async () => {
        mkdirSync(join(dir, 'Custom.json'));
        const custom = { ...request, tableName: 'Custom' };
        expect(await adapter.selectOne(custom, custom.query)).toEqual({
            status: false,
            error: expect.any(String),
        });
        expect(await adapter.insert(custom)).toBe(false);
    });

    it('повторно читает восстановленную таблицу на открытом адаптере', async () => {
        const file = join(dir, 'UsersData.json');
        writeFileSync(file, '{');
        expect(await adapter.selectOne(request, request.query)).toEqual({
            status: false,
            error: expect.any(String),
        });
        const row = { userId: '42', score: 1 };
        writeFileSync(file, JSON.stringify({ '42': row }));
        expect(await adapter.selectOne(request, request.query)).toEqual({
            status: true,
            data: row,
        });
    });

    it('не записывает устаревший кэш при закрытии после сбоя чтения', async () => {
        const contents = '{"42":{"userId":"42","score":9}}';
        const file = join(dir, 'UsersData.json');
        writeFileSync(file, contents);
        adapter.setCachedFileData(request.tableName, {
            data: { '42': { userId: '42', score: 1 } },
            isFileRead: false,
            version: 1,
        });
        const failure = jest.spyOn(fileUtils, 'freadSync').mockReturnValueOnce({
            success: false,
            error: new Error('Временный сбой'),
        });
        try {
            expect(await adapter.selectOne(request, request.query)).toEqual({
                status: false,
                error: expect.any(String),
            });
            await adapter.close(request.tableName);
            expect(readFileSync(file, 'utf8')).toBe(contents);
        } finally {
            failure.mockRestore();
        }
    });

    it('сохраняет ошибку выборки при обёртке над getFileData', async () => {
        writeFileSync(join(dir, 'UsersData.json'), '{');
        const read = jest.spyOn(adapter, 'getFileData');
        expect(adapter.getFileData(request.tableName)).toEqual({});
        expect(await adapter.selectOne(request, request.query)).toEqual({
            status: false,
            error: expect.any(String),
        });
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('читает существующую таблицу с нулевым временем изменения', async () => {
        const file = join(dir, 'UsersData.json');
        const row = { userId: '42', score: 1 };
        writeFileSync(file, JSON.stringify({ '42': row }));
        utimesSync(file, 0, 0);

        expect((await adapter.selectOne(request, request.query))?.data).toEqual(row);
    });

    it('save(true) после сбоя чтения не обновляет существующую строку', async () => {
        const file = join(dir, 'UsersData.json');
        const rows = { '42': { userId: '42', score: 9 }, '99': { userId: '99', score: 1 } };
        writeFileSync(file, JSON.stringify(rows));
        const read = jest.spyOn(fileUtils, 'freadSync').mockReturnValueOnce({
            success: false,
            error: new Error('Временный сбой чтения'),
        });
        let saved;
        try {
            saved = await adapter.save({ ...request, data: { score: null } }, true);
            expect(read).toHaveBeenCalledTimes(1);
        } finally {
            read.mockRestore();
        }
        await adapter.close(request.tableName);

        expect(saved).toBe(false);
        expect(readTable(dir)).toEqual(rows);
    });

    it('отклоняет вставку и обновление строки с сериализацией в null', async () => {
        const rows = { '42': { userId: '42', score: 9 } };
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify(rows));
        const toJSON = (): null => null;

        const inserted = await adapter.insert({ ...request, data: { userId: '7', toJSON } });
        const updated = await adapter.update({ ...request, data: { toJSON } });
        await adapter.close(request.tableName);

        expect(inserted).toBe(false);
        expect(updated).toBe(false);
        expect(readTable(dir)).toEqual(rows);
        expect((await adapter.selectOne(request, request.query))?.data).toEqual(rows['42']);
    });

    it('сохраняет объект из toJSON с тем же ключом и вызывает сериализацию один раз', async () => {
        const row = { userId: '42', score: 9 };
        const toJSON = jest.fn((_key: string) => row);
        expect(await adapter.insert({ ...request, data: { userId: '42', toJSON } })).toBe(true);
        expect((await adapter.selectOne(request, request.query))?.data).toEqual(row);
        await adapter.close(request.tableName);

        expect(readTable(dir)).toEqual({ '42': row });
        expect(toJSON).toHaveBeenCalledTimes(1);
        expect(toJSON).toHaveBeenCalledWith('42');
    });

    it('отклоняет результат toJSON, меняющий идентификатор строки', async () => {
        const toJSON = (): { userId: string } => ({ userId: '7' });
        expect(await adapter.insert({ ...request, data: { userId: '42', toJSON } })).toBe(false);
        await adapter.close(request.tableName);

        expect(readTable(dir)).toEqual({});
    });

    it.each([1, 501])(
        'сохраняет прежний снимок, если открытая строка повреждена (%i строк)',
        async (size) => {
            const file = join(dir, 'UsersData.json');
            const rows = Object.fromEntries(
                Array.from({ length: size }, (_, i) => [
                    String(i + 42),
                    { userId: String(i + 42) },
                ]),
            );
            const original = JSON.stringify(rows, null, 2);
            writeFileSync(file, original);
            const selected = await adapter.selectOne(request, request.query);
            const row = selected?.data as Record<string, unknown>;
            row.toJSON = (): null => null;
            await adapter.close(request.tableName);

            expect(readFileSync(file, 'utf8') === original).toBe(true);
            expect((await adapter.selectOne(request, request.query))?.data).toEqual(rows['42']);
        },
    );

    it('close() сохраняет данные таблицы без живых таймеров', async () => {
        // Запись через _insert создаёт debounce-таймер 500 мс; close() обязан
        // форсить запись, а не проверять «есть ли таймер».
        adapter._insert({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: null,
            data: { userId: '42', score: 1 },
            rules: [],
        });

        await adapter.close('UsersData');

        expect(readTable(dir)).toEqual({ '42': { userId: '42', score: 1 } });
    });

    it('пишет согласованный снимок при изменении строк между чанками', async () => {
        const rows = Object.fromEntries(
            Array.from({ length: 20_000 }, (_, i) => [String(i + 1), { revision: 0 }]),
        );
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify(rows));
        const query = {
            tableName: 'UsersData',
            primaryKeyName: 'id',
            query: null,
            data: null,
            rules: [],
        };
        const first = adapter._select(query, { id: '1' }, true).data as { revision: number };
        const last = adapter._select(query, { id: '20000' }, true).data as { revision: number };
        const closed = adapter.close('UsersData');
        first.revision = 1;
        last.revision = 1;
        await closed;
        // Снимок согласован: изменения, сделанные между чанками, не потеряны.
        expect(readTable(dir)).toEqual(rows);
    });

    it('сохраняет вложенные значения обновлённой строки на момент начала записи', async () => {
        const rows = Object.fromEntries(
            Array.from({ length: 501 }, (_, i) => [String(i + 1), { revision: 0 }]),
        );
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify(rows));
        const nested = { revision: 1 };
        const query = {
            tableName: 'UsersData',
            primaryKeyName: 'id',
            query: { id: '501' },
            data: { nested },
            rules: [],
        };
        expect(adapter._update(query)).toBe(true);
        const closed = adapter.close('UsersData');
        nested.revision++;
        await closed;
        expect(readTable(dir)['501']).toEqual({ revision: 0, nested: { revision: 1 } });
    });

    it('передаёт исходную таблицу переопределённому saveFileData', async () => {
        const rows = Object.fromEntries(
            Array.from({ length: 501 }, (_, i) => [String(i + 1), { revision: i }]),
        );
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify(rows));
        adapter.connect();
        const save = jest.spyOn(AppContext.prototype, 'saveFileData').mockResolvedValue(true);
        try {
            await adapter.close('UsersData');
            expect(save).toHaveBeenCalledWith('UsersData.json', rows);
        } finally {
            save.mockRestore();
        }
    });

    it('destroy() сохраняет данные всех таблиц и дожидается in-flight записи', async () => {
        jest.useFakeTimers();
        const originalSave = AppContext.prototype.saveFileData;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started = false;
        const save = jest
            .spyOn(AppContext.prototype, 'saveFileData')
            .mockImplementation(async function (this: AppContext, fileName, data) {
                started = true;
                await gate;
                return originalSave.call(this, fileName, data);
            });
        try {
            adapter._insert({
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: { userId: '42', score: 1 },
                rules: [],
            });
            // Debounce-таймер отработал, а запись (tmp+rename) ещё в полёте.
            await jest.advanceTimersByTimeAsync(500);
            expect(started).toBe(true);

            const destroyed = adapter.destroy();
            // destroy() не завершается, пока in-flight запись не дождётся gate.
            await Promise.resolve();
            expect(readTable(dir)).toEqual({});

            release();
            await destroyed;

            expect(readTable(dir)).toEqual({ '42': { userId: '42', score: 1 } });
        } finally {
            save.mockRestore();
            jest.useRealTimers();
        }
    });

    it('повторный close() не перезаписывает файл пустым объектом', async () => {
        adapter._insert({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: null,
            data: { userId: '42', score: 1 },
            rules: [],
        });
        await adapter.close('UsersData');

        // Второй close: кэш сброшен, данных в памяти нет — запись «пустышки»
        // затёрла бы файл.
        await adapter.close('UsersData');

        expect(readTable(dir)).toEqual({ '42': { userId: '42', score: 1 } });
    });

    it('запись, начатая до close(), дожидается в destroy()', async () => {
        // _insert → #update(force=false) ставит lazy-таймер 500 мс.
        // destroy() чистит таймеры и пишет синхронно- awaited — данные должны
        // оказаться на диске.
        adapter._insert({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: null,
            data: { userId: '7', visits: 3 },
            rules: [],
        });

        await adapter.destroy();

        expect(readTable(dir)).toEqual({ '7': { userId: '7', visits: 3 } });
    });

    it('финальная запись close() стартует только после завершения in-flight записи', async () => {
        // Две параллельные записи одного файла могут завершиться в обратном
        // порядке: старый снимок перезаписал бы итоговый при graceful shutdown.
        const events: string[] = [];
        let releaseFirst = (): void => {};
        let calls = 0;
        const realSave = appContext.saveFileData.bind(appContext);
        appContext.saveFileData = jest.fn((fileName: string, data: unknown) => {
            if (fileName !== 'UsersData.json') {
                return realSave(fileName, data);
            }
            const n = ++calls;
            events.push(`start-${n}`);
            if (n === 1) {
                return new Promise<boolean>((resolve) => {
                    releaseFirst = (): void => {
                        events.push('end-1');
                        resolve(true);
                    };
                });
            }
            events.push(`end-${n}`);
            return Promise.resolve(true);
        });

        jest.useFakeTimers();
        try {
            adapter._insert({
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: { userId: '42', score: 1 },
                rules: [],
            });
            // debounce-таймер срабатывает — запись уходит «в полёт».
            jest.advanceTimersByTime(1000);
        } finally {
            jest.useRealTimers();
        }
        expect(events).toEqual(['start-1']);

        const closing = adapter.close('UsersData');
        await new Promise((resolve) => setImmediate(resolve));
        // Пока первая запись не завершилась, финальная не начинается.
        expect(events).toEqual(['start-1']);

        releaseFirst();
        await closing;
        expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    });
});

describe('FileAdapter: детекция многопроцессного доступа', () => {
    let dir: string;
    let appContext: AppContext;
    let adapter: FileAdapter;

    beforeEach(() => {
        dir = createTestDir('filedb-multiproc');
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify({}), 'utf8');
        appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
    });

    afterEach(async () => {
        // init() в теле теста ставит debounce-таймеры записи; без close они
        // стреляют уже после removeTestDir и пересоздают папку с пустой
        // таблицей (fwrite делает mkdir recursive). В изолированном прогоне
        // воркер Jest умирает раньше таймера, в полном — живёт, пока соседние
        // сьюты дорабатывают, и осиротевшая папка остаётся в tests/.tmp.
        await adapter.destroy();
        await removeTestDir(dir);
    });

    it('warn при файле, изменённом после запуска адаптера', () => {
        const logWarn = jest.fn();
        appContext.logWarn = logWarn;

        adapter.init(appContext);
        // Файл меняет «второй воркер»: mtime на 10 с новее старта адаптера —
        // за пределами grace-порога (5 с), который отсекает гранулярность ФС
        // и собственную запись таблиц при инициализации.
        const future = Date.now() + 10000;
        const filePath = join(dir, 'UsersData.json');
        writeFileSync(filePath, JSON.stringify({ evil: { userId: 'evil' } }));
        // Подменяем mtime на будущее — надёжнее реального ожидания
        const { utimesSync } = require('fs') as {
            utimesSync: (p: string, a: Date, m: Date) => void;
        };
        utimesSync(filePath, new Date(future), new Date(future));

        adapter.getFileData('UsersData');

        expect(logWarn).toHaveBeenCalledWith(
            expect.stringContaining('изменён после запуска FileAdapter'),
            expect.anything(),
        );
    });

    it('не warn для файла, созданного в момент инициализации (grace-порог)', () => {
        const logWarn = jest.fn();
        appContext.logWarn = logWarn;

        // mtime внутри grace-порога после init (startedAt + 1 с < 5 с):
        // это нормальный сценарий старта приложения, а не второй воркер.
        const inGrace = Date.now() + 1000;
        const filePath = join(dir, 'UsersData.json');
        utimesSync(filePath, new Date(inGrace), new Date(inGrace));
        adapter.init(appContext);

        adapter.getFileData('UsersData');

        expect(logWarn).not.toHaveBeenCalled();
    });
});
