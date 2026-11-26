/**
 * F08: плагин локализации createI18n — каталоги, формы множественного числа,
 * fallback локалей, подстановки и авто-перевод ответов через слот plugins.i18n.
 */
import { Bot, BaseBotController } from '../../src';
import { createI18n } from '../../src/plugins';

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
    it('ключ переводится в локали по умолчанию и в явной локали', () => {
        const { i18n } = makeI18n();
        expect(i18n.t('menu.profile')).toBe('Профиль');
        expect(i18n.t('menu.profile', {}, 'en')).toBe('Profile');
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
    it('по умолчанию слот plugins.i18n не заполняется', () => {
        const { bot } = makeI18n({ catalogs: catalog, defaultLocale: 'ru' });
        expect(bot.getAppContext().plugins['i18n']).toBeUndefined();
    });

    it('translateResponses ставит хук, переводящий текст по цепочке локалей', () => {
        const { bot } = makeI18n({
            catalogs: {
                ru: { 'Начать игру': 'Начать игру' },
                en: { 'Начать игру': 'Start the game' },
            },
            defaultLocale: 'ru',
            fallbackLocale: 'en',
            translateResponses: true,
        });
        const hook = bot.getAppContext().plugins['i18n'] as (key: string) => string;
        // Текст как ключ: в ru совпадение — текст остаётся; en-версия — перевод.
        expect(hook('Начать игру')).toBe('Начать игру');
    });

    it('BaseBotController прогоняет текст ответа через хук', () => {
        const { bot } = makeI18n({
            catalogs: { en: { 'Профиль открыт': 'Profile opened' } },
            defaultLocale: 'ru',
            fallbackLocale: 'en',
            translateResponses: true,
        });
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Профиль открыт';
        controller.action(null, true);
        expect(controller.text).toBe('Profile opened');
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
