/**
 * Регресс: userId уникален только в пределах платформы.
 *
 * Раньше UsersData искалась и обновлялась только по userId: пользователь
 * Telegram 42 и пользователь VK 42 (разные люди) делили одну запись userData —
 * мультиплатформенный бот с БД отдавал одному пользователю данные другого.
 */
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AppContext, Bot, BotController, IQuery, UsersData } from '../../src';
import { FileAdapter, TelegramAdapter, VkAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const noopLogger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

it('UsersData сохраняет прежние данные, если новое состояние нельзя сериализовать', async () => {
    const dir = createTestDir('usersDataSerialize');
    const appContext = new AppContext();
    appContext.setLogger(noopLogger);
    appContext.appConfig.json = dir;
    const adapter = new FileAdapter();
    adapter.init(appContext);
    try {
        const update = jest.spyOn(adapter, 'update');
        const userData = new UsersData(appContext);
        const readOptional = jest.fn(() => {
            throw new Error('поле недоступно');
        });
        userData.data = Object.defineProperty({ visits: 12 }, 'optional', {
            enumerable: true,
            get: readOptional,
        });

        await expect(userData.update()).rejects.toThrow('поле недоступно');
        expect(update).not.toHaveBeenCalled();
        expect(readOptional).toHaveBeenCalledTimes(1);
        expect(userData.data.visits).toBe(12);
    } finally {
        await adapter.destroy();
        await removeTestDir(dir);
    }
});

it('UsersData хранит общие ссылки как значения и заменяет только циклы', () => {
    const userData = new UsersData(new AppContext());
    const shared = { visits: 12n };
    const state: Record<string, unknown> = { first: shared, second: shared };
    state.self = state;
    userData.data = state;
    userData.validate();

    expect(JSON.parse(String(userData.data))).toEqual({
        first: { visits: '12n' },
        second: { visits: '12n' },
        self: '[Circular]',
    });
});

it('UsersData читает геттер и вызывает toJSON один раз даже при наличии bigint', () => {
    const model = new UsersData(new AppContext());
    const read = jest.fn(() => 'значение');
    const toJSON = jest.fn(() => ({ value: 42n }));
    model.data = {
        get field(): string {
            return read();
        },
        nested: { toJSON },
    };
    model.validate();
    expect(JSON.parse(String(model.data))).toEqual({ field: 'значение', nested: { value: '42n' } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(toJSON).toHaveBeenCalledTimes(1);
});

it('при публичной загрузке meta можно изменять и дополнять циклическими ссылками', () => {
    const model = new UsersData(new AppContext());
    model.init({ meta: '{"value":1}' });
    const meta = model.meta as Record<string, unknown>;
    meta.value = 42n;
    meta.self = meta;
    model.validate();
    expect(model.meta).toBe('{"value":"42n","self":"[Circular]"}');
});

it('объекты из драйвера и замена meta после загрузки сохраняют обработку bigint', () => {
    const model = new UsersData(new AppContext());
    model.initForTurn({ meta: { id: 42n } });
    model.validate();
    expect(model.meta).toBe('{"id":"42n"}');
    model.initForTurn({ meta: '[1,2]' });
    model.meta = { id: 43n };
    model.validate();
    expect(model.meta).toBe('{"id":"43n"}');
});

it('для унаследованного toJSON в массиве meta использует безопасную сериализацию', () => {
    const model = new UsersData(new AppContext());
    model.initForTurn({ meta: '{"items":[1]}' });
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON');
    try {
        Object.defineProperty(Array.prototype, 'toJSON', { configurable: true, value: () => 42n });
        model.validate();
    } finally {
        if (descriptor) {
            Object.defineProperty(Array.prototype, 'toJSON', descriptor);
        } else {
            Reflect.deleteProperty(Array.prototype, 'toJSON');
        }
    }
    expect(model.meta).toBe('{"items":"42n"}');
});

class SecretController extends BotController {
    action(): void {
        if (this.userCommand === 'запомни') {
            this.userData.secret = `секрет ${this.appType}`;
            this.text = 'запомнил';
        } else {
            this.text = `вижу: ${(this.userData.secret as string | undefined) ?? 'пусто'}`;
        }
    }
}

const tgUpdate = (text: string): Record<string, unknown> => ({
    update_id: 1,
    message: { message_id: 1, chat: { id: 42 }, from: { id: 42 }, text },
});
const vkUpdate = (text: string): Record<string, unknown> => ({
    type: 'message_new',
    group_id: 1,
    object: { message: { from_id: 42, peer_id: 42, id: 1, text } },
});

describe('UsersData: ключ записи — userId + platform', () => {
    let dir: string;
    let bot: Bot;
    let sentBodies: string[];

    beforeEach(() => {
        dir = createTestDir('userskey');
        sentBodies = [];
        bot = new Bot();
        bot.setLogger(noopLogger);
        bot.setAppConfig({
            json: dir,
            error_log: dir,
            tokens: { telegram: { token: '1:x' }, vk: { token: 'x' } },
        });
        bot.use(new TelegramAdapter())
            .use(new VkAdapter(undefined, { vk_load_user_info: false }))
            .use(new FileAdapter());
        bot.initBotController(SecretController);
        bot.getAppContext().httpClient = (async (_url: string, init?: RequestInit) => {
            sentBodies.push(String(init?.body ?? ''));
            return new Response(JSON.stringify({ ok: true, result: {}, response: 1 }), {
                status: 200,
            });
        }) as typeof fetch;
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(dir);
    });

    it('при обновлении через Bot сохраняет результат разбора JSON в meta и изменения data', async () => {
        const adapter = bot.getAppContext().database.adapter as FileAdapter;
        const table = adapter.getFileData('UsersData');
        table['telegram:42'] = {
            userId: '42',
            platform: 'telegram',
            meta: '{ "a":1,"a":2,"n":1e309 }',
            data: '{}',
        };
        await bot.run('telegram', tgUpdate('запомни'));
        const row = table['telegram:42']!;
        expect(row.meta).toBe('{"a":2,"n":null}');
        expect(JSON.parse(String(row.data))).toMatchObject({ secret: 'секрет telegram' });
    });

    it('пользователь VK 42 не видит данные пользователя Telegram 42', async () => {
        await bot.webhookEvent(JSON.stringify(tgUpdate('запомни')), {});
        sentBodies.length = 0;
        await bot.webhookEvent(JSON.stringify(vkUpdate('покажи')), {});
        const vkBody = decodeURIComponent(sentBodies.join('&')).replace(/\+/g, ' ');
        expect(vkBody).toContain('вижу: пусто');
        expect(vkBody).not.toContain('секрет telegram');
    });

    it('каждая платформа сохраняет и читает свою запись', async () => {
        await bot.webhookEvent(JSON.stringify(tgUpdate('запомни')), {});
        await bot.webhookEvent(JSON.stringify(vkUpdate('запомни')), {});
        sentBodies.length = 0;
        await bot.webhookEvent(JSON.stringify(tgUpdate('покажи')), {});
        expect(sentBodies.join('\n')).toContain('вижу: секрет telegram');
        sentBodies.length = 0;
        await bot.webhookEvent(JSON.stringify(vkUpdate('покажи')), {});
        const vkBody = decodeURIComponent(sentBodies.join('&')).replace(/\+/g, ' ');
        expect(vkBody).toContain('вижу: секрет vk');
    });
});

describe('FileAdapter: составной ключ (IQuery.uniqueKeys)', () => {
    let dir: string;
    let adapter: FileAdapter;
    const query = (values: Record<string, unknown>): IQuery => ({
        query: values,
        data: null,
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        rules: [],
    });

    beforeEach(() => {
        dir = createTestDir('userskey');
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

    it('записи с одинаковым userId на разных платформах не перезаписывают друг друга', () => {
        adapter._insert({ ...query({}), data: { userId: '42', platform: 'telegram', data: 'tg' } });
        adapter._insert({ ...query({}), data: { userId: '42', platform: 'vk', data: 'vk' } });
        const tg = adapter._select(query({}), { userId: '42', platform: 'telegram' }, true);
        const vk = adapter._select(query({}), { userId: '42', platform: 'vk' }, true);
        expect((tg.data as Record<string, unknown>).data).toBe('tg');
        expect((vk.data as Record<string, unknown>).data).toBe('vk');
    });

    it('запись прежнего формата (ключ = userId) переносится под составной ключ', async () => {
        writeFileSync(
            join(dir, 'UsersData.json'),
            JSON.stringify({ '42': { userId: '42', platform: 'telegram', data: 'old' } }),
            'utf8',
        );
        const found = adapter._select(query({}), { userId: '42', platform: 'telegram' }, true);
        expect(found.status).toBe(true);
        expect((found.data as Record<string, unknown>).data).toBe('old');

        adapter._update({
            ...query({ userId: '42', platform: 'telegram' }),
            data: { data: 'new' },
        });
        await adapter.destroy();
        const saved = JSON.parse(readFileSync(join(dir, 'UsersData.json'), 'utf8'));
        expect(saved['42']).toBeUndefined();
        expect(saved['telegram:42'].data).toBe('new');
    });

    it('запись прежнего формата другой платформы не считается найденной', () => {
        writeFileSync(
            join(dir, 'UsersData.json'),
            JSON.stringify({ '42': { userId: '42', platform: 'telegram', data: 'tg' } }),
            'utf8',
        );
        const res = adapter._select(query({}), { userId: '42', platform: 'vk' }, true);
        expect(res.status).toBe(false);
    });

    it('не приводит объект к строке при поиске по первичному ключу', () => {
        const toString = jest.fn(() => '42');
        const where = { userId: { toString }, platform: 'telegram' };
        expect(adapter._select(query(where), where, true).status).toBe(false);
        expect(toString).not.toHaveBeenCalled();
    });

    it('без поля составного ключа в условии запись ищется перебором', () => {
        adapter._insert({ ...query({}), data: { userId: '42', platform: 'vk', data: 'vk' } });
        const res = adapter._select(query({}), { userId: '42' }, true);
        expect(res.status).toBe(true);
        expect((res.data as Record<string, unknown>).platform).toBe('vk');
    });

    it('отклоняет update/remove по неполному составному ключу', async () => {
        const telegram = { userId: '42', platform: 'telegram', data: 'tg' };
        const vk = { userId: '42', platform: 'vk', data: 'vk' };
        expect(await adapter.insert({ ...query({}), data: telegram })).toBe(true);
        expect(await adapter.insert({ ...query({}), data: vk })).toBe(true);

        const incomplete = query({ userId: '42' });
        expect(await adapter.update({ ...incomplete, data: { platform: 'vk', data: 'new' } })).toBe(
            false,
        );
        expect(await adapter.remove(incomplete)).toBe(false);

        await adapter.close('UsersData');
        expect(JSON.parse(readFileSync(join(dir, 'UsersData.json'), 'utf8'))).toEqual({
            'telegram:42': telegram,
            'vk:42': vk,
        });
    });

    it('составной ключ из файла нельзя передать вместо первичного ключа', () => {
        const row = { userId: '42', platform: 'vk', data: 'old' };
        expect(adapter._insert({ ...query({}), data: row })).toBe(true);

        const incomplete = query({ userId: 'vk:42' });
        expect(adapter._update({ ...incomplete, data: { data: 'new' } })).toBe(false);
        expect(adapter._remove(incomplete)).toBe(false);
        expect(adapter.getFileData('UsersData')).toEqual({ 'vk:42': row });
    });

    it('отклоняет внутренний ключ при запросе без uniqueKeys', async () => {
        const row = { userId: '42', platform: 'vk', data: 'old' };
        expect(await adapter.insert({ ...query({}), data: row })).toBe(true);
        const { uniqueKeys: _uniqueKeys, ...byStorageKey } = query({ userId: 'vk:42' });

        expect(await adapter.update({ ...byStorageKey, data: { data: 'new' } })).toBe(false);
        expect(await adapter.remove(byStorageKey)).toBe(false);
        expect(await adapter.select(byStorageKey, byStorageKey.query, true)).toEqual({
            status: false,
        });
        expect(adapter.getFileData('UsersData')).toEqual({ 'vk:42': row });
    });

    it('использует составной ключ из схемы при запросе без uniqueKeys', async () => {
        const row = { userId: '42', platform: 'vk', data: 'old' };
        expect(
            adapter.ensureSchema([
                {
                    tableName: 'UsersData',
                    primaryKeyName: 'userId',
                    uniqueKeys: ['platform'],
                    fields: {},
                    indexes: [],
                },
            ]),
        ).toBe(true);
        const { uniqueKeys: _uniqueKeys, ...withoutMetadata } = query({ userId: '42' });

        expect(await adapter.remove(withoutMetadata)).toBe(false);
        const fullKey = { ...withoutMetadata, query: { userId: '42', platform: 'vk' } };
        expect(await adapter.insert({ ...fullKey, data: row })).toBe(true);
        expect(await adapter.update({ ...fullKey, data: { data: 'new' } })).toBe(true);
        expect(await adapter.select(fullKey, fullKey.query, true)).toEqual({
            status: true,
            data: { ...row, data: 'new' },
        });
        const telegram = { userId: '42', platform: 'telegram', data: 'tg' };
        expect(await adapter.insert({ ...withoutMetadata, data: telegram })).toBe(true);
        expect(await adapter.remove(fullKey)).toBe(true);
        expect(adapter.getFileData('UsersData')).toEqual({ 'telegram:42': telegram });
    });

    it('несовпадение дополнительного фильтра не переносит запись старого формата', async () => {
        const row = { userId: '42', platform: 'vk', data: 'old' };
        writeFileSync(join(dir, 'UsersData.json'), JSON.stringify({ '42': row }));
        const noMatch = query({ userId: '42', platform: 'vk', data: 'other' });

        expect(await adapter.update({ ...noMatch, data: { data: 'new' } })).toBe(true);
        expect(await adapter.remove(noMatch)).toBe(true);
        expect(adapter.getFileData('UsersData')).toEqual({ '42': row });
    });

    it.each([
        ['42', { userId: 42, data: 'legacy' }],
        ['legacy:42', { userId: 'legacy:42', data: 'legacy' }],
        ['43', { data: 'legacy' }],
    ])('сохраняет update/remove старой записи по ID %s при наличии составной', (id, legacy) => {
        const vk = { userId: id, platform: 'vk', data: 'vk' };
        const file = join(dir, 'UsersData.json');
        writeFileSync(file, JSON.stringify({ [id]: legacy, [`vk:${id}`]: vk }));

        const byId = query({ userId: id });
        expect(adapter._update({ ...byId, data: { data: 'new' } })).toBe(true);
        expect(adapter.getFileData('UsersData')).toEqual({
            [id]: { ...legacy, data: 'new' },
            [`vk:${id}`]: vk,
        });
        expect(adapter._remove(byId)).toBe(true);
        expect(adapter.getFileData('UsersData')).toEqual({ [`vk:${id}`]: vk });
    });

    it('удаление находит запись по составному ключу', () => {
        adapter._insert({ ...query({}), data: { userId: '42', platform: 'vk', data: 'vk' } });
        expect(adapter._remove(query({ userId: '42', platform: 'vk' }))).toBe(true);
        expect(adapter._select(query({}), { userId: '42', platform: 'vk' }, true).status).toBe(
            false,
        );
    });

    it('uniqueKeys с первичным ключом внутри не меняет формат ключа', async () => {
        const withPrimary: IQuery = {
            ...query({}),
            uniqueKeys: ['userId', 'platform'],
        };
        adapter._insert({
            ...withPrimary,
            data: { userId: '42', platform: 'telegram', data: 'tg' },
        });
        const found = adapter._select(query({}), { userId: '42', platform: 'telegram' }, true);
        expect(found.status).toBe(true);
        expect((found.data as Record<string, unknown>).data).toBe('tg');
        await adapter.destroy();
        const saved = JSON.parse(readFileSync(join(dir, 'UsersData.json'), 'utf8'));
        expect(saved['telegram:42'].data).toBe('tg');
    });

    it('обновляет только собственные поля и сохраняет значения при пустом обновлении', () => {
        const key = { userId: '42', platform: 'telegram' };
        const row = { ...key, data: 'old' };
        adapter._insert({ ...query(key), data: row });
        const update = Object.assign(
            Object.create({ platform: 'other' }) as Record<string, unknown>,
            {
                data: 'new',
            },
        );
        expect(adapter._update({ ...query(key), data: update })).toBe(true);
        expect(adapter._update(query(key))).toBe(true);
        expect(adapter._select(query(key), key, true).data).toEqual({ ...key, data: 'new' });
    });

    it('без uniqueKeys ключ остаётся значением первичного ключа', () => {
        const single: IQuery = {
            query: { userId: '7' },
            data: null,
            tableName: 'UsersData',
            primaryKeyName: 'userId',
            uniqueKeys: [],
            rules: [],
        };
        adapter._insert({ ...single, data: { userId: '7', data: 'single' } });
        const found = adapter._select(single, { userId: '7' }, true);
        expect(found.status).toBe(true);
        expect((found.data as Record<string, unknown>).data).toBe('single');
    });

    it('несколько полей uniqueKeys собираются через двоеточие', async () => {
        const composite: IQuery = {
            ...query({}),
            uniqueKeys: ['platform', 'tenant'],
        };
        adapter._insert({
            ...composite,
            data: { userId: '42', platform: 'telegram', tenant: 'acme', data: 'multi' },
        });
        const partial = { ...composite, query: { userId: '42', platform: 'telegram' } };
        expect(adapter._update({ ...partial, data: { data: 'new' } })).toBe(false);
        expect(adapter._remove(partial)).toBe(false);

        const found = adapter._select(
            composite,
            { userId: '42', platform: 'telegram', tenant: 'acme' },
            true,
        );
        expect(found.status).toBe(true);
        expect((found.data as Record<string, unknown>).data).toBe('multi');
        await adapter.destroy();
        const saved = JSON.parse(readFileSync(join(dir, 'UsersData.json'), 'utf8'));
        expect(saved['telegram:acme:42'].data).toBe('multi');
    });

    it('без поля составного ключа строка падает на первичный ключ', async () => {
        const composite: IQuery = {
            ...query({}),
            uniqueKeys: ['platform', 'tenant'],
        };
        adapter._insert({
            ...composite,
            data: { userId: '43', platform: 'vk', data: 'no-tenant' },
        });
        await adapter.destroy();
        const saved = JSON.parse(readFileSync(join(dir, 'UsersData.json'), 'utf8'));
        expect(saved['43'].data).toBe('no-tenant');
    });
});
