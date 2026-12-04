/**
 * Тесты защиты файлового адаптера от зарезервированных ключей (__proto__ и др.).
 *
 * Запись и удаление уже были защищены #isForbiddenKey; чтение по первичному
 * ключу `__proto__` возвращало унаследованное Object.prototype как «найденную
 * запись», из-за чего пользователь с таким platform-id ошибочно считался
 * существующим, а его данные потом молча не сохранялись.
 */
import { writeFileSync } from 'fs';
import { join } from 'path';
import { AppContext, BaseBotController } from '../../src';
import { FileAdapter } from '../../src/plugins';
import { cacheMediaToken, getImageToken } from '../../src/plugins/platforms/Base/utils';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

describe('FileAdapter: защита от зарезервированных ключей в select', () => {
    let dir: string;
    let adapter: FileAdapter;
    let appContext: AppContext;

    beforeEach(() => {
        dir = createTestDir('filedb');
        writeFileSync(
            join(dir, 'UsersData.json'),
            JSON.stringify({ '123': { userId: '123', data: '{"score":1}' } }),
            'utf8',
        );
        appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        appContext.appConfig.json = dir;
        adapter = new FileAdapter();
        adapter.init(appContext);
    });

    afterEach(async () => {
        // _insert ставит debounce-таймеры записи: без close они стреляют после
        // removeTestDir и пересоздают папку с пустой таблицей в tests/.tmp.
        await adapter.destroy();
        await removeTestDir(dir);
    });

    it('обычная выборка по первичному ключу работает', () => {
        const res = adapter._select(
            {
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: null,
                rules: [],
            },
            { userId: '123' },
            true,
        );
        expect(res.status).toBe(true);
        expect(res.data).toEqual({ userId: '123', data: '{"score":1}' });
    });

    it('поиск медиатокена повторяет порядок ключей и учитывает изменения открытой строки', async () => {
        const query = {
            tableName: 'ImageTokens',
            primaryKeyName: 'imageToken',
            query: null,
            data: null,
            rules: [],
        };
        writeFileSync(
            join(dir, 'ImageTokens.json'),
            JSON.stringify({
                '10': { imageToken: '10', platform: 'telegram', path: 'cover.png' },
            }),
        );
        const controller = new BaseBotController(appContext);
        const upload = jest.fn(async (): Promise<null> => null);
        const getToken = (path: string): Promise<string | null> =>
            getImageToken(path, 'telegram', controller, upload);
        expect(await getToken('cover.png')).toBe('10');

        await getImageToken('new.png', 'telegram', controller, async (model) => {
            model.path = 'cover.png';
            model.imageToken = '2';
            await cacheMediaToken(model, controller);
            return model.imageToken;
        });
        expect(await getToken('cover.png')).toBe('2');

        const row = adapter._select(query, { imageToken: '2' }, true).data as { path: string };
        row.path = 'moved.png';
        expect(await getToken('moved.png')).toBe('2');
        expect(await getToken('cover.png')).toBe('10');
        expect(upload).not.toHaveBeenCalled();
    });

    it('выборка по ключу __proto__ не возвращает Object.prototype', () => {
        const res = adapter._select(
            {
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: null,
                rules: [],
            },
            { userId: '__proto__' },
            true,
        );
        // Раньше: content['__proto__'] === Object.prototype → status true
        expect(res.status).toBe(false);
    });

    it('выборка по ключу constructor не возвращает функцию-конструктор', () => {
        const res = adapter._select(
            {
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: null,
                rules: [],
            },
            { userId: 'constructor' },
            true,
        );
        expect(res.status).toBe(false);
    });

    it('зарезервированный ключ в не-первичном поле условия тоже отклоняется', () => {
        // JSON.parse создаёт собственное свойство __proto__ — реалистичный вектор,
        // т.к. payload платформы приходит именно через JSON.parse
        const where = JSON.parse('{"platform":"telegram","__proto__":{"polluted":true}}') as Record<
            string,
            unknown
        >;
        const res = adapter._select(
            {
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: null,
                rules: [],
            },
            where,
            false,
        );
        expect(res.status).toBe(false);
    });

    it('insert зарезервированного ключа по-прежнему блокируется', () => {
        const inserted = adapter._insert({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: null,
            data: { userId: '__proto__', data: '{}' },
            rules: [],
        });
        expect(inserted).toBe(false);
    });

    it('пустая выборка сканом (where без уникальных ключей) — без error: «не найдено», а не сбой', () => {
        // Контракт _select: error означает «данные не загрузились», по нему ядро
        // прекращает сохранение userData. Обычный промах сканом раньше возвращал
        // error и валил загрузку пользователя наравне с реальным сбоем БД
        const res = adapter._select(
            {
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: null,
                rules: [],
            },
            { platform: 'telegram' },
            true,
        );
        expect(res.status).toBe(false);
        expect(res.error).toBeUndefined();
    });

    it('пустая таблица с where=null — без error (isOne: не найдено, select-all: пустой результат)', () => {
        // Таблица, которой нет в файле: адаптер создаёт её пустой при первом обращении
        const resOne = adapter._select(
            { tableName: 'EmptyTable', primaryKeyName: 'id', query: null, data: null, rules: [] },
            null,
            true,
        );
        expect(resOne.status).toBe(false);
        expect(resOne.error).toBeUndefined();
        // Выборка всего из пустой таблицы — успешный пустой результат (как у Mongo find().toArray())
        const resAll = adapter._select(
            { tableName: 'EmptyTable', primaryKeyName: 'id', query: null, data: null, rules: [] },
            null,
            false,
        );
        expect(resAll.status).toBe(true);
        expect(resAll.data).toEqual({});
        expect(resAll.error).toBeUndefined();
    });

    it('partial update не затирает отсутствующие поля (паритет с Mongo-адаптером)', () => {
        adapter._insert({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: { userId: 'p1' },
            data: { userId: 'p1', data: '{"a":1}', meta: '{}' },
            rules: [],
        });
        adapter._update({
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            query: { userId: 'p1' },
            data: { data: '{"a":2}' },
            rules: [],
        });
        const res = adapter._select(
            {
                tableName: 'UsersData',
                primaryKeyName: 'userId',
                query: null,
                data: null,
                rules: [],
            },
            { userId: 'p1' },
            true,
        );
        expect(res.status).toBe(true);
        expect(res.data).toEqual({ userId: 'p1', data: '{"a":2}', meta: '{}' });
    });
});
