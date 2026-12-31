/**
 * Готовый плагин локализации: каталоги переводов, формы множественного числа
 * через встроенный `Intl.PluralRules` и предсказуемый fallback локалей.
 * Внешних зависимостей нет.
 *
 * Авто-перевод ответов включается `translateResponses`. Без `getLocale` он идёт
 * через слот `plugins.i18n` и всегда в `defaultLocale`: ядро передаёт в слот
 * только текст, контекста запроса у него нет. С `getLocale` плагин переводит
 * ответ в стадии `afterHandler`, где доступен контроллер, — локаль вычисляется
 * на каждый turn, состояния на пользователя нет.
 */
import { createPlugin } from '../core/plugin';
import type { AppContext, IPluginFn } from '../core';
import type { BotController } from '../controller';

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
 *     translateResponses: true,
 *     getLocale: (ctx) => String(ctx.userData.locale ?? 'ru'),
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
     * Автоматический перевод текста ответа (`controller.text`).
     * По умолчанию `false`.
     *
     * Без {@link II18nOptions.getLocale} перевод идёт через слот `plugins.i18n`
     * и всегда в `defaultLocale`. С `getLocale` — в стадии `afterHandler`
     * по локали запроса, слот при этом не занимается.
     * На голосовых платформах переведённый текст используется как TTS по умолчанию.
     */
    translateResponses?: boolean;
    /**
     * Локаль запроса для авто-перевода ответов. Работает вместе с
     * `translateResponses: true`: плагин переводит `controller.text` в стадии
     * `afterHandler` и не занимает слот `plugins.i18n`. Резолвер вызывается
     * на каждый turn и получает контроллер запроса (`userData`,
     * `requestObject`, `userId`, `appType`). `null`/`undefined` — перевод
     * в `defaultLocale`.
     *
     * @example
     * ```ts
     * const getLocale = (ctx: BotController): string => String(ctx.userData.locale ?? 'ru');
     * const i18n = createI18n({
     *     catalogs: { ru: { 'menu.title': 'Меню' }, en: { 'menu.title': 'Menu' } },
     *     defaultLocale: 'ru',
     *     translateResponses: true,
     *     getLocale,
     * });
     * ```
     */
    getLocale?: (controller: BotController) => string | null | undefined;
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
const PLACEHOLDER_PATTERN = /\{([\p{L}\p{M}\p{N}_]+)\}/gu;

/**
 * Боты, на которых createI18n уже переводит ответы по локали запроса.
 * Реестр общий для всех экземпляров плагина: второй afterHandler на том же
 * боте перевёл бы текст дважды. WeakSet не удерживает закрытые боты.
 */
const REQUEST_LOCALE_BOTS = new WeakSet<AppContext>();

/**
 * Результат нормализации каталога и локалей.
 */
interface IBuiltCatalogs {
    catalogs: Record<string, Record<string, TI18nEntry>>;
    /** Индекс поиска: код локали в нижнем регистре → канонический ключ каталога. */
    catalogByKey: Map<string, string>;
    invalidLocales: string[];
    defaultLocale: string;
    fallbackLocale: string;
}

/**
 * Приводит каталог к каноническим кодам локалей один раз при создании:
 * `ru_RU` из чужой конфигурации не должен ронять `Intl` на первом переводе.
 * @param options Настройки плагина
 * @returns Нормализованный каталог, отброшенные коды и итоговые локали
 */
function buildCatalogs(options: II18nOptions): IBuiltCatalogs {
    const defaultLocale = normalizeLocale(options.defaultLocale) ?? options.defaultLocale;
    const fallbackLocale =
        normalizeLocale(options.fallbackLocale ?? options.defaultLocale) ??
        options.fallbackLocale ??
        defaultLocale;
    const catalogs: Record<string, Record<string, TI18nEntry>> = Object.create(null);
    const catalogByKey = new Map<string, string>();
    const invalidLocales: string[] = [];
    for (const [rawLocale, entries] of Object.entries(options.catalogs)) {
        const locale = normalizeLocale(rawLocale);
        if (!locale || !entries || typeof entries !== 'object' || Array.isArray(entries)) {
            invalidLocales.push(rawLocale);
            continue;
        }
        if (Object.hasOwn(catalogs, locale)) {
            invalidLocales.push(`${rawLocale} (дубликат ${locale})`);
            continue;
        }
        catalogs[locale] = entries;
        catalogByKey.set(locale.toLowerCase(), locale);
    }
    return { catalogs, catalogByKey, invalidLocales, defaultLocale, fallbackLocale };
}

/**
 * Число разных языков в каталоге: региональные варианты (`ru`, `ru-RU`) —
 * один язык. Нужно для предупреждения о каталоге, который выглядит
 * многоязычным, а авто-перевод без `getLocale` идёт только в `defaultLocale`.
 * @param catalogs Нормализованный каталог
 * @returns Количество языков
 */
function countLanguages(catalogs: Record<string, unknown>): number {
    const baseLanguages = new Set<string>();
    for (const locale of Object.keys(catalogs)) {
        // split всегда даёт хотя бы один элемент; ?? для типов без noUncheckedIndexedAccess.
        baseLanguages.add(locale.split('-')[0] ?? locale);
    }
    return baseLanguages.size;
}

/**
 * Зависимости плагина: переводчик, локаль по умолчанию, признак многоязычного
 * каталога и проверка каталога.
 */
interface II18nPluginDeps {
    translate(
        key: string,
        params: Record<string, unknown> | undefined,
        locale: string | undefined,
    ): string;
    defaultLocale: string;
    /** В каталоге больше одного языка: без `getLocale` авто-перевод всегда в `defaultLocale`. */
    hasMultipleLanguages: boolean;
    validate(appContext: AppContext): void;
}

/**
 * Собирает плагин для `bot.use()`: проверка каталога при подключении и
 * авто-перевод ответов — с `getLocale` через хук `afterHandler`, без него
 * через слот `plugins.i18n` в `defaultLocale`.
 * @param options Настройки плагина
 * @param deps Переводчик, проверка каталога и признак многоязычного каталога
 * @returns Плагин с методом `t()`
 */
function makeI18nPlugin(options: II18nOptions, deps: II18nPluginDeps): IPluginFn {
    return createPlugin((appContext: AppContext, bot) => {
        deps.validate(appContext);
        const getLocale = options.getLocale;
        if (options.translateResponses !== true) {
            if (typeof getLocale === 'function') {
                appContext.logWarn(
                    'createI18n: getLocale задан без translateResponses: true — автоматический ' +
                        'перевод ответов не установлен.',
                );
            }
            return undefined;
        }
        if (typeof getLocale === 'function') {
            if (REQUEST_LOCALE_BOTS.has(appContext)) {
                appContext.logWarn(
                    'createI18n: авто-перевод по getLocale уже установлен на этом боте — ' +
                        'повторная подписка пропущена.',
                );
                return undefined;
            }
            if (appContext.plugins['i18n']) {
                appContext.logWarn(
                    'createI18n: режим getLocale не использует слот plugins.i18n — ' +
                        'установленный другим плагином слот может перевести ответ повторно.',
                );
            }
            const off = bot.onTurn({
                afterHandler: (context): void => {
                    // После ошибки handler'а ответ не формируется — переводить нечего.
                    if (context.outcome === 'error') {
                        return;
                    }
                    const text = context.controller.text;
                    if (!text) {
                        return;
                    }
                    let locale: string | null | undefined;
                    try {
                        locale = getLocale(context.controller);
                    } catch (error) {
                        appContext.logError(
                            'createI18n: getLocale завершился ошибкой — ответ остаётся без перевода.',
                            { error },
                        );
                        return;
                    }
                    context.controller.text =
                        typeof locale === 'string'
                            ? deps.translate(text, undefined, locale)
                            : deps.translate(text, undefined, undefined);
                },
            });
            const cleanup = (): void => {
                off();
                REQUEST_LOCALE_BOTS.delete(appContext);
            };
            REQUEST_LOCALE_BOTS.add(appContext);
            return cleanup;
        }
        if (appContext.plugins['i18n']) {
            appContext.logWarn(
                'createI18n: слот plugins.i18n уже занят другим плагином — автоматический ' +
                    'перевод ответов не установлен (t() плагина работает как раньше).',
            );
            return undefined;
        }
        if (deps.hasMultipleLanguages) {
            appContext.logWarn(
                'createI18n: translateResponses без getLocale переводит ответы только в ' +
                    `defaultLocale "${deps.defaultLocale}", хотя в каталоге несколько языков. ` +
                    'Задайте getLocale, чтобы перевод шёл по локали запроса.',
            );
        }
        appContext.plugins['i18n'] = (text: string): string =>
            deps.translate(text, undefined, deps.defaultLocale);
        return (): void => {
            delete appContext.plugins['i18n'];
        };
    });
}

/**
 * Создаёт плагин локализации: каталоги, формы множественного числа, fallback локалей.
 *
 * Плагин подключается через `bot.use()`; сам переводчик `t()` доступен сразу
 * после создания и не требует ожидания старта бота. Опция `translateResponses`
 * включает авто-перевод текста ответа: без `getLocale` — через слот
 * `plugins.i18n` в `defaultLocale`, с `getLocale` — в стадии `afterHandler`
 * по локали запроса (слот при этом не занимается, перевод выполняется один раз).
 * Установленный слот не перезаписывается — об этом печатается предупреждение.
 * Хуки и слот убираются при уничтожении плагина (`bot.close()`, `bot.clearUse()`).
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
 * import { Bot } from 'umbot';
 * import { createI18n } from 'umbot/plugins';
 *
 * const i18n = createI18n({
 *     catalogs: {
 *         ru: { 'menu.profile': 'Профиль', 'apples.count': { one: '{count} яблоко', few: '{count} яблока', many: '{count} яблок', other: '{count} яблок' } },
 *         en: { 'menu.profile': 'Profile', 'apples.count': { one: '{count} apple', other: '{count} apples' } },
 *     },
 *     defaultLocale: 'ru',
 *     translateResponses: true, // авто-перевод конвейером ответа
 *     getLocale: (ctx) => String(ctx.userData.locale ?? 'ru'),
 * });
 *
 * const bot = new Bot().use(i18n);
 *
 * bot.addCommand('profile', ['профиль'], (_, ctx) => {
 *     ctx.text = 'menu.profile'; // переведётся под локаль запроса
 * });
 * ```
 *
 * @group Дополнительные плагины
 */
export function createI18n(options: II18nOptions): II18nPlugin {
    // PluralRules строится по локали один раз: запросы приходят потоком, и
    // создание объекта Intl на каждый перевод было бы лишней работой.
    const pluralRules = new Map<string, Intl.PluralRules>();
    const { catalogs, catalogByKey, invalidLocales, defaultLocale, fallbackLocale } =
        buildCatalogs(options);
    const hasMultipleLanguages = countLanguages(catalogs) > 1;
    const defaultLocaleKey = defaultLocale.toLowerCase();
    const fallbackLocaleKey = fallbackLocale.toLowerCase();

    /** Формы множественного числа локали (кэш конструктора Intl по коду локали). */
    const pluralCategory = (locale: string, count: number): string => {
        let rules = pluralRules.get(locale);
        if (!rules) {
            try {
                rules = new Intl.PluralRules(locale);
            } catch {
                // Некорректный код локали не должен доходить до RangeError:
                // переводим формой по умолчанию, которую гарантирует контракт.
                return 'other';
            }
            pluralRules.set(locale, rules);
        }
        try {
            return rules.select(count);
        } catch {
            return 'other';
        }
    };

    /**
     * Перевод одной записи: строка — подстановка, объект — выбор формы
     * по `count` из параметров (без числа — форма `other`).
     * @returns Текст перевода; `null` — запись каталога некорректна
     */
    const renderEntry = (
        locale: string,
        entry: TI18nEntry,
        params: Record<string, unknown> | undefined,
    ): string | null => {
        if (typeof entry === 'string') {
            return interpolate(entry, params);
        }
        if (!entry || typeof entry !== 'object') {
            return null;
        }
        const other = (entry as { other?: unknown }).other;
        if (typeof other !== 'string') {
            // Обязательной формы other нет: каталог обещает «перевод вернёт
            // сам ключ», поэтому t() не бросает TypeError на такой записи.
            return null;
        }
        const count = readCountParam(params);
        const category = Number.isFinite(count) ? pluralCategory(locale, count) : 'other';
        // Выбранной категории в каталоге может не быть (автор описал только
        // основные формы) — всегда остаётся обязательная `other`.
        const template = (entry as unknown as Record<string, unknown>)[category];
        return interpolate(typeof template === 'string' ? template : other, params);
    };

    /** Перевод ключа по цепочке локалей; ключа нет — сам ключ. */
    const translate = (
        key: string,
        params: Record<string, unknown> | undefined,
        locale: string | undefined,
    ): string => {
        // Поиск идёт по нижнему регистру: теги BCP 47 регистронезависимы,
        // а Intl.getCanonicalLocales на каждый перевод стоил ~4 мкс — больше,
        // чем весь остальной горячий путь. Каталог канонизирован при создании.
        const requested = localeLookupKey(locale ?? defaultLocale);
        for (const candidate of localeChain(requested, defaultLocaleKey, fallbackLocaleKey)) {
            const catalogKey = catalogByKey.get(candidate);
            if (catalogKey === undefined) {
                continue;
            }
            const entries = catalogs[catalogKey];
            if (entries !== undefined && Object.hasOwn(entries, key)) {
                return renderEntry(catalogKey, entries[key] as TI18nEntry, params) ?? key;
            }
        }
        return key;
    };

    const plugin = makeI18nPlugin(options, {
        translate,
        defaultLocale,
        hasMultipleLanguages,
        validate: (appContext: AppContext): void =>
            validateCatalog(appContext, catalogs, invalidLocales, defaultLocale, fallbackLocale),
    });

    return Object.assign(plugin, { t: translate }) as II18nPlugin;
}

/**
 * Ключ поиска локали без вызова Intl: нижний регистр и дефис.
 * Теги BCP 47 регистронезависимы, поэтому `RU_ru` и `ru-RU` — одна локаль.
 * @param code Код локали
 * @returns Нормализованный ключ поиска
 */
function localeLookupKey(code: string): string {
    return code.trim().replace(/_/gu, '-').toLowerCase();
}

/**
 * Приводит код локали к каноническому виду (`ru_RU` → `ru-RU`).
 * @param code Код локали из конфигурации или аргумента `t()`
 * @returns Канонический код либо `null`, если Intl его не знает
 */
function normalizeLocale(code: string): string | null {
    const normalized = code.trim().replace(/_/gu, '-');
    if (!normalized) {
        return null;
    }
    try {
        const [canonical] = Intl.getCanonicalLocales(normalized);
        return canonical ?? null;
    } catch {
        return null;
    }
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
    return template.replace(PLACEHOLDER_PATTERN, (placeholder, name: string) => {
        if (!Object.hasOwn(params, name) || params[name] === undefined) {
            return placeholder;
        }
        try {
            // Объект с бросающим toString() не должен ронять t(): оставляем placeholder.
            return String(params[name]);
        } catch {
            return placeholder;
        }
    });
}

/**
 * Безопасно читает `params.count` для выбора формы множественного числа.
 * @param params Параметры перевода
 * @returns Число или NaN, если count не передан или не преобразуется в число
 */
function readCountParam(params: Record<string, unknown> | undefined): number {
    if (!params || !Object.hasOwn(params, 'count')) {
        return Number.NaN;
    }
    try {
        // Number(Symbol) и объект с бросающим valueOf() не должны ронять t().
        return Number(params.count);
    } catch {
        return Number.NaN;
    }
}

/**
 * Цепочка локалей для поиска перевода: полная локаль → базовый код → fallback →
 * локаль по умолчанию, без повторов. `undefined`-ступени (fallbackLocale не задан)
 * пропускаются.
 */
function localeChain(locale: string, defaultLocale: string, fallbackLocale: string): string[] {
    const chain: string[] = [];
    const add = (code: string): void => {
        if (!code) {
            return;
        }
        if (!chain.includes(code)) {
            chain.push(code);
        }
        // split всегда даёт хотя бы один элемент; ?? для типов без noUncheckedIndexedAccess.
        const base = code.split('-')[0] ?? code;
        if (base !== code && !chain.includes(base)) {
            chain.push(base);
        }
    };
    add(locale);
    add(fallbackLocale);
    add(defaultLocale);
    return chain;
}

/**
 * Проверяет каталог при подключении: код локали должен быть понятен Intl,
 * запись — строкой или объектом с обязательной строковой формой `other`.
 * Некорректная запись не роняет бот — предупреждает с локалью и ключом,
 * чтобы опечатку нашли до первого запроса; `t()` вернёт сам ключ.
 * @param appContext Контекст приложения для предупреждений
 * @param catalogs Канонизированный каталог (ключи — коды локалей)
 * @param invalidLocales Коды, отброшенные при сборке каталога
 * @param defaultLocale Локаль по умолчанию
 * @param fallbackLocale Запасная локаль
 */
function validateCatalog(
    appContext: AppContext,
    catalogs: TI18nCatalog,
    invalidLocales: readonly string[],
    defaultLocale: string,
    fallbackLocale: string,
): void {
    for (const code of invalidLocales) {
        appContext.logWarn(
            `createI18n: код локали "${code}" в каталоге не распознан — каталог не подключён.`,
        );
    }
    if (normalizeLocale(defaultLocale) === null) {
        appContext.logWarn(
            `createI18n: defaultLocale "${defaultLocale}" не распознан — переводы ищутся по каталогу как есть.`,
        );
    }
    if (normalizeLocale(fallbackLocale) === null) {
        appContext.logWarn(
            `createI18n: fallbackLocale "${fallbackLocale}" не распознан — используется только defaultLocale.`,
        );
    }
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
