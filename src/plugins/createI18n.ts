/**
 * Готовый плагин локализации над стандартным слотом `plugins.i18n`: каталоги
 * переводов, формы множественного числа через встроенный `Intl.PluralRules`
 * и предсказуемый fallback локалей. Внешних зависимостей нет.
 *
 * Ядро вызывает слот `plugins.i18n` с единственным аргументом — текстом ответа —
 * и без контекста запроса, поэтому автоматический перевод ответов работает
 * в одной локали по умолчанию. Переводы под конкретного пользователя (его язык
 * в `userData`, язык платформенного запроса) берите через `t()` с явной локалью:
 * у плагина нет изменяемого состояния на пользователя — локаль между диалогами
 * утечь не может.
 */
import { createPlugin } from '../core';
import type { AppContext, IPluginFn } from '../core';

/**
 * Запись каталога: готовая строка либо формы множественного числа.
 *
 * @example
 * ```ts
 * const catalog = {
 *     ru: { 'apples.count': { one: '{count} яблоко', few: '{count} яблока', many: '{count} яблок' } },
 * } satisfies TI18nCatalog;
 * ```
 */
export type TI18nEntry = string | II18nPluralForms;

/**
 * Формы множественного числа для `Intl.PluralRules.select(count)`
 * (`one`/`few`/`many`/`other` и остальные категории стандарта CLDR).
 * Обязательна только `other` — форма по умолчанию для любой категории.
 */
export interface II18nPluralForms {
    /** Единственное число (для русского — 1, 21, 101…). */
    one?: string;
    /** Двойственное число. */
    two?: string;
    /** Малое множество (для русского — 2–4). */
    few?: string;
    /** Большое множество (для русского — 5–20). */
    many?: string;
    /** Нулевое число. */
    zero?: string;
    /** Форма по умолчанию: используется, когда у локали нет отдельной категории. */
    other: string;
}

/**
 * Каталог переводов: код локали → ключ → запись.
 * Код может быть полным (`ru-RU`) или базовым (`ru`) — fallback разберёт оба.
 * Ключи плоские: строка-идентификатор (`'menu.start'`) или исходный текст
 * ответа, если каталог служит и авто-переводу (`translateResponses`).
 */
export type TI18nCatalog = Record<string, Record<string, TI18nEntry>>;

/**
 * Опции плагина {@link createI18n}.
 *
 * @example
 * ```ts
 * const i18n = createI18n({
 *     catalogs: { ru: { greeting: 'Привет!' }, en: { greeting: 'Hello!' } },
 *     defaultLocale: 'ru',
 * });
 * bot.use(i18n);
 * i18n.t('greeting', {}, 'en'); // 'Hello!'
 * ```
 */
export interface II18nOptions {
    /** Каталоги переводов по локалям. */
    catalogs: TI18nCatalog;
    /** Локаль по умолчанию: для `t()` без явной локали и для авто-перевода ответов. */
    defaultLocale: string;
    /**
     * Локаль, в которую уходим при отсутствии ключа или локали в каталоге.
     * По умолчанию — `defaultLocale`.
     */
    fallbackLocale?: string;
    /**
     * Автоматический перевод текста ответа через слот `plugins.i18n`
     * (переводит `controller.text` по `defaultLocale` — контекста запроса у слота нет).
     * По умолчанию `false`.
     */
    translateResponses?: boolean;
}

/**
 * Плагин локализации: функция для `bot.use()` с методом {@link II18nPlugin.t}.
 */
export interface II18nPlugin extends IPluginFn {
    /**
     * Переводит ключ каталога на локаль.
     * @param key Ключ каталога (или исходный текст, если каталог ведётся по текстам)
     * @param params Подстановки `{имя}`; `count` также выбирает форму множественного числа
     * @param locale Локаль перевода; без неё — `defaultLocale`
     * @returns Перевод; ключа нет в каталоге — сам ключ (без исключений)
     *
     * @example
     * ```ts
     * i18n.t('apples.count', { count: 5 });          // «5 яблок» (форма many для ru)
     * i18n.t('menu.title', {}, ctx.userData.locale); // локаль пользователя
     * ```
     */
    t(key: string, params?: Record<string, unknown>, locale?: string): string;
}

/**
 * Подстановки `{имя}` в переводе. Регулярное выражение собрано один раз:
 * `t()` вызывается на каждый запрос, и компиляция на месте была бы заметной
 * долей времени обработки. Отсутствующий параметр остаётся `{имя}` — пропажа
 * данных видна в сообщении, а не тихо заменяется пустотой.
 */
const PLACEHOLDER_PATTERN = /\{([a-zA-Z0-9_]+)\}/gu;

/**
 * Создаёт плагин локализации: каталоги, формы множественного числа, fallback локалей.
 *
 * Плагин подключается через `bot.use()`; сам переводчик `t()` доступен сразу
 * после создания и не требует ожидания старта бота. С опцией `translateResponses`
 * плагин ставит хук `plugins.i18n` и убирает его при уничтожении (`bot.close()`,
 * `bot.clearUse()`); существующий хук не перезаписывается — об этом печатается
 * предупреждение.
 *
 * Цепочка поиска перевода: явная локаль (или `defaultLocale`) → её базовый код
 * (`ru-RU` → `ru`) → `fallbackLocale` → `defaultLocale`. Ни одна ступень не
 * бросает исключений: нет ключа — возвращается сам ключ.
 *
 * @param options Каталоги и настройки локалей
 * @returns Плагин для `bot.use()` с методом `t()`
 *
 * @example
 * ```ts
 * import { Bot, BaseBotController } from 'umbot';
 * import { createI18n } from 'umbot/plugins';
 *
 * const i18n = createI18n({
 *     catalogs: {
 *         ru: { 'menu.profile': 'Профиль', 'apples.count': { one: '{count} яблоко', few: '{count} яблока', many: '{count} яблок', other: '{count} яблок' } },
 *         en: { 'menu.profile': 'Profile', 'apples.count': { one: '{count} apple', other: '{count} apples' } },
 *     },
 *     defaultLocale: 'ru',
 * });
 *
 * const bot = new Bot().use(i18n);
 *
 * bot.addCommand('profile', ['профиль'], (_, ctx) => {
 *     const locale = String(ctx.userData.locale ?? 'ru');
 *     ctx.text = i18n.t('menu.profile', {}, locale); // перевод под язык пользователя
 * });
 * ```
 */
export function createI18n(options: II18nOptions): II18nPlugin {
    // PluralRules строится по локали один раз: запросы приходят потоком, и
    // создание объекта Intl на каждый перевод было бы лишней работой.
    const pluralRules = new Map<string, Intl.PluralRules>();
    const fallbackLocale = options.fallbackLocale ?? options.defaultLocale;

    /** Формы множественного числа локали (кэш конструктора Intl по коду локали). */
    const pluralCategory = (locale: string, count: number): string => {
        let rules = pluralRules.get(locale);
        if (!rules) {
            rules = new Intl.PluralRules(locale);
            pluralRules.set(locale, rules);
        }
        return rules.select(count);
    };

    /**
     * Перевод одной записи: строка — подстановка, объект — выбор формы
     * по `count` из параметров (без числа — форма `other`).
     */
    const renderEntry = (
        locale: string,
        entry: TI18nEntry,
        params: Record<string, unknown> | undefined,
    ): string => {
        if (typeof entry === 'string') {
            return interpolate(entry, params);
        }
        const forms = entry;
        const count = params && Object.hasOwn(params, 'count') ? Number(params.count) : Number.NaN;
        const category = Number.isFinite(count) ? pluralCategory(locale, count) : 'other';
        // Выбранной категории в каталоге может не быть (автор описал только
        // основные формы) — всегда остаётся обязательная `other`.
        const template = forms[category as keyof II18nPluralForms] ?? forms.other;
        return interpolate(template, params);
    };

    /** Перевод ключа по цепочке локалей; ключа нет — сам ключ. */
    const translate = (
        key: string,
        params: Record<string, unknown> | undefined,
        locale: string | undefined,
    ): string => {
        for (const candidate of localeChain(
            locale ?? options.defaultLocale,
            options.defaultLocale,
            fallbackLocale,
        )) {
            // Object.hasOwn, а не прямой доступ: ключи и локали могут прийти
            // извне, а каталог — обычный объект; `__proto__`/`toString` должны
            // считаться отсутствующими записями, а не находкой на прототипе.
            if (!Object.hasOwn(options.catalogs, candidate)) {
                continue;
            }
            const entries = options.catalogs[candidate];
            if (entries !== undefined && Object.hasOwn(entries, key)) {
                return renderEntry(candidate, entries[key] as TI18nEntry, params);
            }
        }
        return key;
    };

    const plugin = createPlugin((appContext: AppContext) => {
        validateCatalog(appContext, options.catalogs);
        if (options.translateResponses !== true) {
            return undefined;
        }
        if (appContext.plugins['i18n']) {
            appContext.logWarn(
                'createI18n: слот plugins.i18n уже занят другим плагином — автоматический ' +
                    'перевод ответов не установлен (t() плагина работает как раньше).',
            );
            return undefined;
        }
        appContext.plugins['i18n'] = (text: string): string =>
            translate(text, undefined, options.defaultLocale);
        return (): void => {
            delete appContext.plugins['i18n'];
        };
    });

    const i18n = plugin as II18nPlugin;
    i18n.t = translate;
    return i18n;
}

/**
 * Подставляет `{имя}` в шаблон перевода. Параметр отсутствует — подстановка
 * остаётся в тексте (потеря данных видна, а не замаскирована пустотой).
 */
function interpolate(template: string, params: Record<string, unknown> | undefined): string {
    if (!params || !template.includes('{')) {
        return template;
    }
    // Object.hasOwn, а не `in`: ключи прототипа (toString и др.) не подстановки.
    return template.replace(PLACEHOLDER_PATTERN, (placeholder, name: string) =>
        Object.hasOwn(params, name) && params[name] !== undefined
            ? String(params[name])
            : placeholder,
    );
}

/**
 * Цепочка локалей для поиска перевода: полная локаль → базовый код → fallback →
 * локаль по умолчанию, без повторов. `undefined`-ступени (fallbackLocale не задан)
 * пропускаются.
 */
function localeChain(locale: string, defaultLocale: string, fallbackLocale: string): string[] {
    const chain = [locale];
    // split всегда даёт хотя бы один элемент; ?? для типов без noUncheckedIndexedAccess.
    const base = locale.split('-')[0] ?? locale;
    if (base !== locale) {
        chain.push(base);
    }
    for (const candidate of [fallbackLocale, defaultLocale]) {
        if (!chain.includes(candidate)) {
            chain.push(candidate);
        }
    }
    return chain;
}

/**
 * Проверяет каталог при подключении: запись должна быть строкой или объектом
 * с обязательной строковой формой `other`. Некорректная запись не роняет бот —
 * предупреждает с локалью и ключом, чтобы опечатку нашли до первого запроса.
 */
function validateCatalog(appContext: AppContext, catalogs: TI18nCatalog): void {
    for (const [locale, entries] of Object.entries(catalogs)) {
        for (const [key, entry] of Object.entries(entries)) {
            const isPlural =
                typeof entry === 'object' && entry !== null && typeof entry.other === 'string';
            if (typeof entry !== 'string' && !isPlural) {
                appContext.logWarn(
                    `createI18n: запись каталога "${key}" в локали "${locale}" не строка ` +
                        'и не формы множественного числа (нет строковой other) — перевод вернёт сам ключ.',
                );
            }
        }
    }
}
