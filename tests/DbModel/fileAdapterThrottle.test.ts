/**
 * FileAdapter под непрерывной нагрузкой: окно отложенного сохранения не переносится
 * новыми записями, поэтому изменения уходят на диск не реже чем раз в 500 мс.
 * При переносе окна каждой записью таблица писалась только принудительным таймером —
 * раз в 3 минуты, и аварийное завершение процесса теряло до 3 минут данных.
 */
import { writeFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { AppContext } from '../../src';
import { FileAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

/** Записывает строку в UsersData через отложенное сохранение адаптера. */
function insert(adapter: FileAdapter, userId: string): void {
    adapter._insert({
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        query: null,
        data: { userId },
        rules: [],
    });
}

/**
 * Заменяет запись UsersData на диск памятью: сохранение завершается сразу, поэтому
 * число и размер сохранений не зависят от скорости файловой системы.
 */
function mockDisk(): { sizes: number[]; rows: () => number; restore: () => void } {
    const sizes: number[] = [];
    let stored: Record<string, unknown> = {};
    const realSave = AppContext.prototype.saveFileData;
    const save = jest.spyOn(AppContext.prototype, 'saveFileData').mockImplementation(function (
        this: AppContext,
        fileName,
        data,
    ) {
        if (fileName !== 'UsersData.json') {
            return realSave.call(this, fileName, data);
        }
        const table = data as Record<string, unknown>;
        sizes.push(Object.keys(table).length);
        stored = table;
        return Promise.resolve(true);
    });
    return {
        sizes,
        rows: () => Object.keys(stored).length,
        restore: () => save.mockRestore(),
    };
}

function readRows(directory: string): number {
    const table = JSON.parse(readFileSync(join(directory, 'UsersData.json'), 'utf8')) as object;
    return Object.keys(table).length;
}

describe('FileAdapter: отложенное сохранение под нагрузкой', () => {
    let dir: string;
    let appContext: AppContext;
    let adapter: FileAdapter;

    beforeEach(() => {
        dir = createTestDir('filedb-throttle');
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify({}), 'utf8');
        appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(appContext);
    });

    afterEach(async () => {
        jest.useRealTimers();
        // init() предзагружает SoundTokens/ImageTokens: destroy() чистит их таймеры и кэш.
        await adapter.destroy();
        await removeTestDir(dir);
    });

    it('под непрерывной нагрузкой сохраняет таблицу каждые 500 мс', async () => {
        jest.useFakeTimers();
        const disk = mockDisk();
        try {
            // Нагрузка: запись каждые 100 мс. Каждое окно в 500 мс закрывается сохранением
            // всего, что накопилось к его концу, — пока нагрузка продолжается.
            for (let tick = 0; tick < 20; tick++) {
                insert(adapter, String(tick));
                await jest.advanceTimersByTimeAsync(100);
                if (tick === 9) {
                    expect(disk.sizes).toEqual([5, 10]);
                    expect(disk.rows()).toBe(10);
                }
            }
            expect(disk.sizes).toEqual([5, 10, 15, 20]);
            expect(disk.rows()).toBe(20);
        } finally {
            disk.restore();
        }

        // Состояние, накопленное под нагрузкой, целиком доходит до настоящего файла.
        await adapter.close('UsersData');
        expect(readRows(dir)).toBe(20);
    });

    it('записи одного окна сохраняются одним файлом не раньше конца окна', async () => {
        jest.useFakeTimers();
        const disk = mockDisk();
        try {
            insert(adapter, '1');
            await jest.advanceTimersByTimeAsync(300);
            insert(adapter, '2');
            await jest.advanceTimersByTimeAsync(100);
            expect(disk.sizes).toEqual([]);

            // Вторая запись не отодвинула конец окна: обе уходят одним сохранением.
            await jest.advanceTimersByTimeAsync(100);
            expect(disk.sizes).toEqual([2]);

            // Новых записей нет — новых сохранений нет.
            await jest.advanceTimersByTimeAsync(2000);
            expect(disk.sizes).toEqual([2]);
        } finally {
            disk.restore();
        }
    });
});
