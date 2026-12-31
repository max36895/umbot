/**
 * Плагин локализации createI18n — каталоги, формы множественного числа,
 * fallback локалей, подстановки и авто-перевод ответов: через слот plugins.i18n
 * (defaultLocale) и по локали запроса (getLocale, стадия afterHandler).
 */
import { Bot, BotController } from '../../src';
import { AlisaAdapter, IAlisaWebhookResponse, T_ALISA, createI18n } from '../../src/plugins';

/** Минимальный запрос Алисы: конвейер Bot.run должен дойти до контроллера. */
function alisaQuery(
    text: string,
    userId = 'test',
    messageId = 5,
    state: { session?: Record<string, unknown> } = { session: {} },
): string {
    return JSON.stringify({
        meta: { locale: 'ru-Ru', timezone: 'UTC', client_id: 'test', interfaces: { screen: true } },
        session: {
            message_id: messageId,
            session_id: `s-${userId}`,
            skill_id: 'local_test',
            user_id: userId,
            new: messageId === 0,
        },
        request: {
            command: text.toLowerCase(),
            original_utterance: text,
            nlu: {},
            type: 'SimpleUtterance',
        },
        state,
        version: '1.0',
    });
}

const catalog = {
    ru: {
        'menu.profile': 'Профиль',
        'menu.start': 'Начать игру',
        'apples.count': {
            one: '{count} яблоко',
            few: '{count} яблока',
            many: '{count} яблок',
            other: '{count} яблока',
        },
        'hello.user': 'Привет, {name}!',
        plain: 'Без подстановок',
    },
    'ru-RU': { 'menu.start': 'Начать (ru-RU)' },
    en: {
        'menu.profile': 'Profile',
        'apples.count': { one: '{count} apple', other: '{count} apples' },
    },
} as const;

/**
 * Бот с подключённым плагином и мок-логгером; warns возвращает тексты
 * предупреждений на момент вызова (не снимок на момент подключения).
 */
function makeI18n(options?: Parameters<typeof createI18n>[0]): {
    bot: Bot;
    i18n: ReturnType<typeof createI18n>;
    warns: () => string[];
} {
    const warn = jest.fn();
    const bot = new Bot();
    bot.setLogger({ error: jest.fn(), warn });
    const i18n = createI18n(options ?? { catalogs: catalog, defaultLocale: 'ru' });
    bot.use(i18n);
    return {
        bot,
        i18n,
        warns: (): string[] => warn.mock.calls.map((call) => String(call[0])),
    };
}

describe('createI18n: перевод ключей', () => {
    it('раскрывает кириллические имена параметров', () => {
        const { i18n } = makeI18n({
            catalogs: { ru: { hello: 'Привет, {имя}!' } },
            defaultLocale: 'ru',
        });
        expect(i18n.t('hello', { имя: 'Иван' })).toBe('Привет, Иван!');
    });

    it('ключ переводится в локали по умолчанию и в явной локали', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('menu.profile')).toBe('Профиль');
        expect(i18n.t('menu.profile', {}, 'en')).toBe('Profile');
    });

    it('некорректная запись каталога не бросает — перевод возвращает ключ', () => {
        const { i18n } = makeI18n({
            catalogs: {
                ru: { broken: { one: 'одна' }, notEntry: 42 },
            } as unknown as Parameters<typeof createI18n>[0]['catalogs'],
            defaultLocale: 'ru',
        });
        expect(i18n.t('broken')).toBe('broken');
        expect(i18n.t('broken', { count: 2 })).toBe('broken');
        expect(i18n.t('notEntry', { count: 1 })).toBe('notEntry');
    });

    it('код локали с подчёркиванием нормализуется и не роняет Intl', () => {
        const { i18n } = makeI18n({
            catalogs: { ru_RU: { greeting: 'Привет' } },
            defaultLocale: 'ru_RU',
        });
        expect(i18n.t('greeting')).toBe('Привет');
        expect(i18n.t('greeting', {}, 'ru_RU')).toBe('Привет');
    });

    it('некорректный код локали в t() не бросает RangeError', () => {
        const { i18n } = makeI18n({
            catalogs: { ru: { count: { one: 'одно', other: 'много' } } },
            defaultLocale: 'ru',
        });
        expect(i18n.t('count', { count: 5 }, 'not a locale')).toBe('много');
    });

    it('ключа нет в каталоге — возвращается сам ключ без исключений', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('menu.missing')).toBe('menu.missing');
        expect(i18n.t('menu.missing', {}, 'en')).toBe('menu.missing');
    });

    it('полная локаль ru-RU имеет приоритет над базовой ru', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('menu.start', {}, 'ru-RU')).toBe('Начать (ru-RU)');
        expect(i18n.t('menu.start', {}, 'ru')).toBe('Начать игру');
    });

    it('код локали регистронезависим (BCP 47) и не требует Intl на каждом переводе', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('menu.start', {}, 'RU-ru')).toBe('Начать (ru-RU)');
        expect(i18n.t('menu.start', {}, 'ru_ru')).toBe('Начать (ru-RU)');
        expect(i18n.t('menu.start', {}, 'Ru')).toBe('Начать игру');
    });

    it('ключа нет в полной локали — берётся из базовой', () => {
        const { i18n } = makeI18n();
        // 'menu.profile' есть только в ru, но запрошен через ru-RU.
        expect(i18n.t('menu.profile', {}, 'ru-RU')).toBe('Профиль');
    });

    it('fallbackLocale выручает, когда локали нет в каталоге совсем', () => {
        const { i18n } = makeI18n({
            catalogs: catalog,
            defaultLocale: 'ru',
            fallbackLocale: 'en',
        });
        expect(i18n.t('menu.profile', {}, 'de')).toBe('Profile');
    });

    it('базовый код fallbackLocale и defaultLocale участвует в цепочке', () => {
        const { i18n } = makeI18n({
            catalogs: { ru: { k: 'Привет' } },
            defaultLocale: 'ru-RU',
        });
        expect(i18n.t('k', {}, 'en')).toBe('Привет');

        const { i18n: fallbackBase } = makeI18n({
            catalogs: { en: { k: 'Hello' }, ru: {} },
            defaultLocale: 'ru',
            fallbackLocale: 'en-US',
        });
        expect(fallbackBase.t('k', {}, 'de')).toBe('Hello');
    });

    it('локали нет и fallback не задан — цепочка заканчивается defaultLocale', () => {
        const { i18n } = makeI18n({
            catalogs: { en: { 'only.en': 'English' } },
            defaultLocale: 'ru',
        });
        expect(i18n.t('only.en')).toBe('only.en');
        expect(i18n.t('only.en', {}, 'en')).toBe('English');
    });
});

describe('createI18n: множественное число', () => {
    it('русские формы one/few/many выбираются по Intl.PluralRules', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('apples.count', { count: 1 })).toBe('1 яблоко');
        expect(i18n.t('apples.count', { count: 3 })).toBe('3 яблока');
        expect(i18n.t('apples.count', { count: 5 })).toBe('5 яблок');
        // 21 в русской локали — форма one.
        expect(i18n.t('apples.count', { count: 21 })).toBe('21 яблоко');
    });

    it('английские формы one/other', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('apples.count', { count: 1 }, 'en')).toBe('1 apple');
        expect(i18n.t('apples.count', { count: 2 }, 'en')).toBe('2 apples');
    });

    it('выбранной категории нет в записи — используется other', () => {
        const { i18n } = makeI18n();
        // В en-записи нет many: категория many уходит в other.
        expect(i18n.t('apples.count', { count: 5 }, 'en')).toBe('5 apples');
    });

    it('count не передан или не число — форма other без исключений', () => {
        const { i18n } = makeI18n();
        // Без count форма other, а {count} не подставлен — потеря видна в тексте.
        expect(i18n.t('apples.count')).toBe('{count} яблока');
        // Нечисловой count: форма other, значение идёт в текст как есть.
        expect(i18n.t('apples.count', { count: 'много' })).toBe('много яблока');
    });

    it('Symbol и объект с бросающим valueOf/toString в count не роняют t()', () => {
        const { i18n } = makeI18n();
        expect(() => i18n.t('apples.count', { count: Symbol('x') })).not.toThrow();
        const throwing = {
            valueOf(): number {
                throw new Error('boom');
            },
        };
        expect(() => i18n.t('apples.count', { count: throwing })).not.toThrow();
        expect(i18n.t('apples.count', { count: Symbol('x') })).toContain('яблока');
        const throwingToString = {
            toString(): string {
                throw new Error('boom');
            },
        };
        expect(i18n.t('apples.count', { count: throwingToString })).toBe('{count} яблока');
        const throwingName = {
            toString(): string {
                throw new Error('boom');
            },
        };
        expect(i18n.t('hello.user', { name: throwingName })).toBe('Привет, {name}!');
    });
});

describe('createI18n: подстановки', () => {
    it('параметры подставляются в шаблон', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('hello.user', { name: 'Аня' })).toBe('Привет, Аня!');
    });

    it('отсутствующий параметр остаётся {имя} в тексте', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('hello.user')).toBe('Привет, {name}!');
    });

    it('ключи прототипа не подставляются (Object.hasOwn)', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('hello.user', Object.create({ name: 'лево' }))).toBe('Привет, {name}!');
    });

    it('ключ или локаль с именем свойства прототипа — отсутствующая запись, без исключений', () => {
        const { i18n } = makeI18n();
        // Без hasOwn-проверки `__proto__` и `toString` находились бы на прототипе
        // каталога, и t() падал бы или возвращал не строку.
        expect(i18n.t('__proto__', { count: 1 })).toBe('__proto__');
        expect(i18n.t('toString', { name: 'Аня' })).toBe('toString');
        expect(i18n.t('menu.profile', {}, '__proto__')).toBe('Профиль');
        expect(i18n.t('toString', { count: 1 }, '__proto__')).toBe('toString');
    });

    it('числовая подстановка count работает вместе с формой', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('apples.count', { count: 2 })).toBe('2 яблока');
    });

    it('шаблон без скобок не проходит по регулярному выражению', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('plain', { name: 'Аня' })).toBe('Без подстановок');
    });
});

describe('createI18n: авто-перевод ответов', () => {
    it.each([
        ['локаль по умолчанию', undefined],
        ['локаль запроса', (): string => 'en'],
    ] as const)('голосовой ответ звучит на языке текста (%s)', async (_label, getLocale) => {
        const { bot } = makeI18n({
            catalogs: catalog,
            defaultLocale: 'en',
            translateResponses: true,
            ...(getLocale ? { getLocale } : {}),
        });
        bot.use(new AlisaAdapter());
        bot.addCommand('profile', ['profile'], (_, ctx) => {
            ctx.text = 'menu.profile';
        });
        try {
            const result = (await bot.run(T_ALISA, alisaQuery('profile'))) as IAlisaWebhookResponse;
            expect(result.response).toMatchObject({ text: 'Profile', tts: 'Profile' });
        } finally {
            await bot.close();
        }
    });

    it('сохраняет явно заданный голосовой текст при переводе', async () => {
        const { bot } = makeI18n({
            catalogs: catalog,
            defaultLocale: 'en',
            translateResponses: true,
        });
        bot.use(new AlisaAdapter());
        bot.addCommand('profile', ['profile'], (_, ctx) => {
            ctx.text = 'menu.profile';
            ctx.tts = 'Open your profile';
        });
        try {
            const result = (await bot.run(T_ALISA, alisaQuery('profile'))) as IAlisaWebhookResponse;
            expect(result.response).toMatchObject({ text: 'Profile', tts: 'Open your profile' });
        } finally {
            await bot.close();
        }
    });

    it('по умолчанию слот plugins.i18n не заполняется', () => {
        const { bot } = makeI18n({ catalogs: catalog, defaultLocale: 'ru' });
        expect(bot.getAppContext().plugins['i18n']).toBeUndefined();
    });

    it('одноязычный каталог без getLocale не предупреждает о defaultLocale', () => {
        const { warns } = makeI18n({
            // ru и ru-RU — один язык: авто-перевод в defaultLocale не ловушка.
            catalogs: { ru: { 'menu.key': 'Меню' }, 'ru-RU': { 'menu.key': 'Меню (RU)' } },
            defaultLocale: 'ru',
            translateResponses: true,
        });
        expect(warns()).toEqual([]);
    });

    it('авто-перевод применяется в конвейере ответа, а не только в BaseBotController', async () => {
        class ProfileController extends BotController {
            public action(): void {
                this.text = 'Профиль открыт';
            }
        }
        const { bot } = makeI18n({
            catalogs: { en: { 'Профиль открыт': 'Profile opened' } },
            defaultLocale: 'ru',
            fallbackLocale: 'en',
            translateResponses: true,
        });
        bot.use(new AlisaAdapter());
        // Документированный сценарий: свой контроллер вместо BaseBotController.
        bot.initBotController(ProfileController);
        const response = (await bot.run(T_ALISA, alisaQuery('привет'))) as IAlisaWebhookResponse;
        expect(response.response?.text).toBe('Profile opened');
        bot.close();
    });

    it('занятый слот не перезаписывается — предупреждение', () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        bot.getAppContext().plugins['i18n'] = (text: string): string => text;
        bot.use(createI18n({ catalogs: catalog, defaultLocale: 'ru', translateResponses: true }));
        expect(warn.mock.calls.some((call) => String(call[0]).includes('уже занят'))).toBe(true);
    });

    it('destroy убирает установленный хук', () => {
        const { bot } = makeI18n({
            catalogs: catalog,
            defaultLocale: 'ru',
            translateResponses: true,
        });
        expect(bot.getAppContext().plugins['i18n']).toBeDefined();
        bot.clearUse();
        expect(bot.getAppContext().plugins['i18n']).toBeUndefined();
    });
});

describe('createI18n: каталог', () => {
    it('некорректная запись каталога — предупреждение при подключении', () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        bot.use(
            createI18n({
                // Формы без обязательной other — запись некорректна.
                catalogs: { ru: { broken: { one: 'одно' } } } as never,
                defaultLocale: 'ru',
            }),
        );
        expect(warn.mock.calls.some((call) => String(call[0]).includes('"broken"'))).toBe(true);
    });

    it('корректный каталог подключается без предупреждений', () => {
        const { warns } = makeI18n();
        expect(warns()).toEqual([]);
    });

    it('t() доступен до подключения плагина к боту', () => {
        const i18n = createI18n({ catalogs: catalog, defaultLocale: 'ru' });
        expect(i18n.t('menu.profile')).toBe('Профиль');
    });
});

describe('createI18n: локаль запроса (getLocale)', () => {
    const localized = {
        ru: {
            'menu.key': 'Меню',
            'welcome.key': 'Добро пожаловать',
            'help.key': 'Помощь',
            'empty.key': 'Не понял',
            'mw.key': 'Ответ из middleware',
            'form.prompt': 'Как вас зовут?',
        },
        en: {
            'menu.key': 'Menu',
            'welcome.key': 'Welcome',
            'help.key': 'Help',
            'empty.key': 'Not understood',
            'mw.key': 'Middleware reply',
            'form.prompt': 'What is your name?',
        },
    };

    /** Локаль из id пользователя: …-en → en, иначе ru. */
    const localeByUser = (ctx: BotController): string =>
        String(ctx.userId).endsWith('-en') ? 'en' : 'ru';

    it('два пользователя с разными локалями в параллельных turn получают свой язык', async () => {
        const { bot } = makeI18n({
            catalogs: localized,
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: (ctx) => String(ctx.userData.locale ?? 'ru'),
        });
        bot.use(new AlisaAdapter());
        bot.addCommand('menu', ['menu', 'меню'], (text, ctx) => {
            ctx.userData.locale = text === 'menu' ? 'en' : 'ru';
            ctx.text = 'menu.key';
        });

        const [en, ru] = await Promise.all([
            bot.run(null, alisaQuery('menu', 'user-en')),
            bot.run(null, alisaQuery('меню', 'user-ru')),
        ]);

        expect((en as IAlisaWebhookResponse).response?.text).toBe('Menu');
        expect((ru as IAlisaWebhookResponse).response?.text).toBe('Меню');
        await bot.close();
    });

    it('локаль из userData прошлого turn: параллельные пользователи не смешиваются', async () => {
        const { bot } = makeI18n({
            catalogs: localized,
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: (ctx) => String(ctx.userData.locale ?? 'ru'),
        });
        bot.setAppConfig({ isLocalStorage: true });
        bot.use(new AlisaAdapter());
        bot.addCommand('set-en', ['set-en'], (_, ctx) => {
            ctx.userData.locale = 'en';
            ctx.text = 'locale set';
        });
        bot.addCommand('set-ru', ['set-ru'], (_, ctx) => {
            ctx.userData.locale = 'ru';
            ctx.text = 'locale set';
        });
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });

        // Первый turn каждого пользователя: язык сохраняется в userData платформы.
        const firstEn = (await bot.run(
            null,
            alisaQuery('set-en', 'u-en', 1),
        )) as IAlisaWebhookResponse;
        const firstRu = (await bot.run(
            null,
            alisaQuery('set-ru', 'u-ru', 2),
        )) as IAlisaWebhookResponse;
        expect(firstEn.session_state).toEqual({ locale: 'en' });
        expect(firstRu.session_state).toEqual({ locale: 'ru' });

        // Второй turn: состояние из ответа возвращается платформой обратно.
        const [menuEn, menuRu] = await Promise.all([
            bot.run(null, alisaQuery('menu', 'u-en', 3, { session: firstEn.session_state ?? {} })),
            bot.run(null, alisaQuery('menu', 'u-ru', 4, { session: firstRu.session_state ?? {} })),
        ]);

        expect((menuEn as IAlisaWebhookResponse).response?.text).toBe('Menu');
        expect((menuRu as IAlisaWebhookResponse).response?.text).toBe('Меню');
        await bot.close();
    });

    it('не занимает слот plugins.i18n и переводит ровно один раз', async () => {
        const { bot } = makeI18n({
            catalogs: { ru: { a: 'b', b: 'c' } },
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: () => 'ru',
        });
        expect(bot.getAppContext().plugins['i18n']).toBeUndefined();
        bot.use(new AlisaAdapter());
        bot.addCommand('start', ['start'], (_, ctx) => {
            ctx.text = 'a';
        });

        const response = (await bot.run(null, alisaQuery('start'))) as IAlisaWebhookResponse;

        // Двойной проход перевёл бы 'b' → 'c'.
        expect(response.response?.text).toBe('b');
        await bot.close();
    });

    it('без getLocale авто-перевод идёт через слот в defaultLocale', async () => {
        const { bot, warns } = makeI18n({
            catalogs: { ru: { 'menu.key': 'Меню' }, en: { 'menu.key': 'Menu' } },
            defaultLocale: 'ru',
            translateResponses: true,
        });
        expect(bot.getAppContext().plugins['i18n']).toBeDefined();
        // Многоязычный каталог без getLocale — предупреждение о defaultLocale.
        expect(warns().some((message) => message.includes('getLocale'))).toBe(true);
        bot.use(new AlisaAdapter());
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });

        const response = (await bot.run(
            null,
            alisaQuery('menu', 'user-en'),
        )) as IAlisaWebhookResponse;

        expect(response.response?.text).toBe('Меню');
        await bot.close();
    });

    it('getLocale без translateResponses — предупреждение и ответ без перевода', async () => {
        const { bot, warns } = makeI18n({
            catalogs: { en: { 'menu.key': 'Menu' } },
            defaultLocale: 'ru',
            getLocale: () => 'en',
        });
        expect(warns().some((message) => message.includes('translateResponses'))).toBe(true);
        expect(bot.getAppContext().plugins['i18n']).toBeUndefined();
        bot.use(new AlisaAdapter());
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });

        const response = (await bot.run(null, alisaQuery('menu'))) as IAlisaWebhookResponse;

        expect(response.response?.text).toBe('menu.key');
        await bot.close();
    });

    it('getLocale без локали или с неизвестной локалью переводит в defaultLocale', async () => {
        let locale: string | null | undefined = null;
        const { bot } = makeI18n({
            catalogs: { ru: { 'menu.key': 'Меню' }, en: { 'menu.key': 'Menu' } },
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: () => locale,
        });
        bot.use(new AlisaAdapter());
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });

        const none = (await bot.run(null, alisaQuery('menu', 'u-1'))) as IAlisaWebhookResponse;
        locale = undefined;
        const undefinedLocale = (await bot.run(
            null,
            alisaQuery('menu', 'u-2'),
        )) as IAlisaWebhookResponse;
        locale = 'de';
        const unknown = (await bot.run(null, alisaQuery('menu', 'u-3'))) as IAlisaWebhookResponse;

        expect(none.response?.text).toBe('Меню');
        expect(undefinedLocale.response?.text).toBe('Меню');
        expect(unknown.response?.text).toBe('Меню');
        await bot.close();
    });

    it('ошибка getLocale не роняет turn — ответ уходит без перевода', async () => {
        const error = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error, warn: jest.fn() });
        bot.use(new AlisaAdapter());
        bot.use(
            createI18n({
                catalogs: { ru: { 'menu.key': 'Меню' } },
                defaultLocale: 'ru',
                translateResponses: true,
                getLocale: (): string => {
                    throw new Error('locale boom');
                },
            }),
        );
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });

        const response = (await bot.run(null, alisaQuery('menu'))) as IAlisaWebhookResponse;

        expect(response.response?.text).toBe('menu.key');
        expect(error.mock.calls.some((call) => String(call[0]).includes('getLocale'))).toBe(true);
        await bot.close();
    });

    it('при ошибке handler ответ не переводится — getLocale не вызывается', async () => {
        class ThrowingController extends BotController {
            public run(): void {
                throw new Error('handler boom');
            }

            public action(): void {
                // Не вызывается: run() бросает исключение до этого.
            }
        }
        const getLocale = jest.fn(() => 'en');
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn: jest.fn() });
        bot.use(new AlisaAdapter());
        bot.use(
            createI18n({
                catalogs: { en: { k: 'K' } },
                defaultLocale: 'ru',
                translateResponses: true,
                getLocale,
            }),
        );
        bot.initBotController(ThrowingController);

        await expect(bot.run(null, alisaQuery('привет'))).rejects.toThrow('handler boom');
        expect(getLocale).not.toHaveBeenCalled();
        await bot.close();
    });

    it('пустой ответ не вызывает getLocale', async () => {
        const getLocale = jest.fn(() => 'en');
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn: jest.fn() });
        bot.use(new AlisaAdapter());
        // Задаём только текст: недостающие параметры остаются дефолтными.
        bot.setPlatformParams({ empty_text: '' });
        bot.use(
            createI18n({
                catalogs: { en: { k: 'K' } },
                defaultLocale: 'ru',
                translateResponses: true,
                getLocale,
            }),
        );

        await bot.run(null, alisaQuery('абракадабра'));

        expect(getLocale).not.toHaveBeenCalled();
        await bot.close();
    });

    it('переводит welcome/help/empty и ответ middleware без next()', async () => {
        const { bot } = makeI18n({
            catalogs: localized,
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: localeByUser,
        });
        bot.use(new AlisaAdapter());
        bot.setPlatformParams({
            welcome_text: 'welcome.key',
            help_text: 'help.key',
            empty_text: 'empty.key',
        });
        bot.use(async (ctx, next) => {
            if (ctx.userCommand === 'mw') {
                ctx.text = 'mw.key';
                return;
            }
            await next();
        });

        const [welcomeEn, welcomeRu, helpEn, helpRu, emptyEn, emptyRu, mwEn, mwRu] =
            await Promise.all([
                bot.run(null, alisaQuery('привет', 'u-w-en', 0)),
                bot.run(null, alisaQuery('привет', 'u-w-ru', 0)),
                bot.run(null, alisaQuery('помощь', 'u-h-en')),
                bot.run(null, alisaQuery('помощь', 'u-h-ru')),
                bot.run(null, alisaQuery('абракадабра', 'u-e-en')),
                bot.run(null, alisaQuery('абракадабра', 'u-e-ru')),
                bot.run(null, alisaQuery('mw', 'u-m-en')),
                bot.run(null, alisaQuery('mw', 'u-m-ru')),
            ]);
        const text = (result: unknown): string | undefined =>
            (result as IAlisaWebhookResponse).response?.text;

        expect(text(welcomeEn)).toBe('Welcome');
        expect(text(welcomeRu)).toBe('Добро пожаловать');
        expect(text(helpEn)).toBe('Help');
        expect(text(helpRu)).toBe('Помощь');
        expect(text(emptyEn)).toBe('Not understood');
        expect(text(emptyRu)).toBe('Не понял');
        expect(text(mwEn)).toBe('Middleware reply');
        expect(text(mwRu)).toBe('Ответ из middleware');
        await bot.close();
    });

    it('вопрос формы переводится, подписи кнопок — нет', async () => {
        const { bot } = makeI18n({
            catalogs: localized,
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: localeByUser,
        });
        bot.use(new AlisaAdapter());
        bot.addCommand('form', ['form'], (_, ctx) => {
            bot.startForm(ctx, 'signup');
        });
        bot.addForm('signup', {
            fields: [{ name: 'name', prompt: 'form.prompt', options: ['Да', 'Нет'] }],
            onComplete: () => {},
        });

        const response = (await bot.run(
            null,
            alisaQuery('form', 'u-form-en'),
        )) as IAlisaWebhookResponse;

        expect(response.response?.text).toBe('What is your name?');
        expect(response.response?.buttons?.map((button) => button.title)).toEqual(['Да', 'Нет']);
        await bot.close();
    });

    it('повторное подключение того же плагина не создаёт второй хук', async () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        const i18n = createI18n({
            catalogs: { en: { a: 'b', b: 'c' } },
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: () => 'en',
        });
        bot.use(i18n);
        bot.use(i18n);
        expect(warn.mock.calls.some((call) => String(call[0]).includes('уже установлен'))).toBe(
            true,
        );
        bot.use(new AlisaAdapter());
        bot.addCommand('start', ['start'], (_, ctx) => {
            ctx.text = 'a';
        });

        const response = (await bot.run(null, alisaQuery('start'))) as IAlisaWebhookResponse;

        // Второй хук перевёл бы 'b' → 'c'.
        expect(response.response?.text).toBe('b');
        await bot.close();
    });

    it('второй экземпляр плагина на том же боте не создаёт второй хук', async () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        const first = createI18n({
            catalogs: { en: { a: 'b', b: 'c' } },
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: () => 'en',
        });
        const second = createI18n({
            catalogs: { en: { a: 'A!', b: 'c' } },
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: () => 'en',
        });
        bot.use(first);
        bot.use(second);
        expect(warn.mock.calls.some((call) => String(call[0]).includes('уже установлен'))).toBe(
            true,
        );
        bot.use(new AlisaAdapter());
        bot.addCommand('start', ['start'], (_, ctx) => {
            ctx.text = 'a';
        });

        const response = (await bot.run(null, alisaQuery('start'))) as IAlisaWebhookResponse;

        // Второй экземпляр перевёл бы 'b' → 'c'.
        expect(response.response?.text).toBe('b');
        await bot.close();
    });

    it('занятый слот в режиме getLocale — предупреждение, перевод по локали работает', async () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        const foreignSlot = jest.fn((text: string): string => text);
        bot.getAppContext().plugins['i18n'] = foreignSlot;
        bot.use(
            createI18n({
                catalogs: { en: { 'menu.key': 'Menu' } },
                defaultLocale: 'ru',
                translateResponses: true,
                getLocale: () => 'en',
            }),
        );
        expect(warn.mock.calls.some((call) => String(call[0]).includes('не использует слот'))).toBe(
            true,
        );
        bot.use(new AlisaAdapter());
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });

        const response = (await bot.run(null, alisaQuery('menu'))) as IAlisaWebhookResponse;

        // Наш хук перевёл текст; чужой слот получил уже готовую строку.
        expect(response.response?.text).toBe('Menu');
        expect(foreignSlot).toHaveBeenCalledWith('Menu');
        await bot.close();
    });

    it('после clearUse плагин подключается заново и переводит', async () => {
        const { bot, i18n, warns } = makeI18n({
            catalogs: localized,
            defaultLocale: 'ru',
            translateResponses: true,
            getLocale: localeByUser,
        });
        bot.use(new AlisaAdapter());
        bot.addCommand('menu', ['menu'], (_, ctx) => {
            ctx.text = 'menu.key';
        });
        bot.clearUse();
        bot.use(new AlisaAdapter());
        bot.use(i18n);

        const response = (await bot.run(
            null,
            alisaQuery('menu', 'u-re-en'),
        )) as IAlisaWebhookResponse;

        expect(response.response?.text).toBe('Menu');
        expect(warns().some((message) => message.includes('уже установлен'))).toBe(false);
        await bot.close();
    });
});
