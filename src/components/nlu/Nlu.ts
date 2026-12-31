import {
    INlu,
    INluDateTime,
    INluFIO,
    INluGeo,
    INluIntent,
    INluIntents,
    INluResult,
    INluThisUser,
} from './interfaces/INlu';
import { Text } from '../../utils';
import { localDate, parseDateTime, parseDate, parseTime } from './utils/dateParse';

/**
 * @class Nlu
 * Читает результаты NLU платформы и разбирает текст: ФИО, контакты, даты и числа.
 *
 * - Чтение ФИО, дат, времени, геолокации и чисел из сущностей NLU (entities),
 *   заполненных платформой; у этих геттеров собственных парсеров нет, а статические
 *   getDate/getTime/getDateTime/getPhone/getEMail/getLink разбирают текст сами
 * - Распознавание встроенных интентов (согласие, отказ, помощь)
 * - Поиск контактной информации (email, телефоны, ссылки)
 * - Кэширование результатов для оптимизации производительности
 *
 * Платформенные ограничения (геттеры getFio/getGeo/getDateTime/getNumber читают
 * только `nlu.entities`, заполненные платформой):
 * - Алиса: передаёт сущности и интенты из `request.nlu` платформы
 * - Маруся: передаёт `request.nlu` как есть; набор сущностей зависит от платформы
 * - VK, Telegram, Viber, Max: адаптеры заполняют только thisUser (см. getUserName());
 * - SmartApp: передаёт `entities` и `tokens` из payload, но интентов нет —
 *   `getIntent()` всегда null. Формат `entities` не совпадает с `INluFIO`/`INluGeo`,
 *   поэтому getFio()/getGeo()/getDateTime()/getNumber() вернут status=false.
 *   Для поиска по произвольному тексту используйте статические методы
 *   Nlu.getPhone()/getEMail()/getLink()
 *
 * Примеры форматов, которые может распознать NLU платформы и передать в entities
 * (не гарантируются всеми платформами; класс только читает готовые значения,
 * статические getDate/getTime/getDateTime поддерживают лишь шаблоны из своего JSDoc):
 *
 * 1. Даты и время:
 * - Абсолютные даты: "1 января 2024", "01.01.2024"
 * - Относительные даты: "завтра", "через неделю"
 * - Время: "14:30", "два часа дня"
 * - Интервалы: "с 10 до 18 часов", "в течение недели"
 * - Периоды: "каждый понедельник", "по выходным"
 *
 * 2. Геолокация:
 * - Полные адреса: "Москва, ул. Тверская, д. 1"
 * - Города и регионы: "в Санкт-Петербурге", "Московская область"
 * - Страны: "Россия", "в Германии"
 * - Координаты: "55.7558° N, 37.6173° E"
 *
 * 3. Числа:
 * - Целые: "42", "сто"
 * - Дробные: "3,14", "половина"
 * - Порядковые: "первый", "десятый"
 * - Количественные: "пара", "дюжина"
 *
 * 4. Контактная информация:
 * - Email: "user@example.com"
 * - Телефоны: "+7 (999) 123-45-67", "8-800-555-35-35"
 * - Ссылки (только со схемой http:// или https://): `"http://localhost.ru"`, `"https://site.ru"`
 *
 * @example
 * ```ts
 * import { Nlu } from 'umbot';
 *
 * const nlu = new Nlu();
 * // Новый Nlu пуст: без setNlu()/ctx.nlu getFio/getGeo/getDateTime вернут status=false.
 * nlu.setNlu({
 *   entities: [
 *     { type: Nlu.T_FIO, value: { first_name: 'Иван', last_name: 'Иванов' } },
 *     { type: Nlu.T_GEO, value: { city: 'Москва', country: 'Россия' } },
 *     { type: Nlu.T_DATETIME, value: { year: 2026, month: 12, day: 27, hour: 14, minute: 30 } }
 *   ]
 * });
 *
 * // Извлечение имени
 * const fio = nlu.getFio();
 * if (fio.status) {
 *   console.log('Имя:', fio.result?.[0]?.first_name);
 *   console.log('Фамилия:', fio.result?.[0]?.last_name);
 * }
 *
 * // Извлечение даты и времени
 * const datetime = nlu.getDateTime();
 * if (datetime.status) {
 *   const date = datetime.result?.[0];
 *   console.log('Дата:', date?.year, date?.month, date?.day);
 *   console.log('Время:', date?.hour, date?.minute);
 * }
 *
 * // Извлечение геолокации
 * const geo = nlu.getGeo();
 * if (geo.status) {
 *   const location = geo.result?.[0];
 *   console.log('Город:', location?.city);
 *   console.log('Страна:', location?.country);
 *   console.log('Улица:', location?.street);
 *   console.log('Дом:', location?.house_number);
 * }
 *
 * // Проверка встроенных интентов
 * if (nlu.isIntentConfirm()) {
 *   console.log('Пользователь согласился');
 * }
 * if (nlu.isIntentReject()) {
 *   console.log('Пользователь отказался');
 * }
 *
 * // Поиск контактной информации
 * const phones = Nlu.getPhone('Позвоните мне по номеру +7 (999) 123-45-67');
 * if (phones.status) {
 *   console.log('Телефон:', phones.result[0]);
 * }
 *
 * const emails = Nlu.getEMail('Мой email: user@example.com');
 * if (emails.status) {
 *   console.log('Email:', emails.result[0]);
 * }
 *
 * const links = Nlu.getLink('Посетите наш сайт http://localhost');
 * if (links.status) {
 *   console.log('Ссылка:', links.result[0]);
 * }
 * ```
 *
 * @group Ответ пользователю
 */
export class Nlu {
    /**
     * Массив с обработанными данными NLU.
     * Содержит все сущности, извлеченные из текста.
     */
    #nlu: INlu;

    /**
     * Кэш данных для оптимизации повторных запросов.
     * Хранит результаты извлечения сущностей по их типам.
     *
     * @example
     * ```ts
     * // Пример содержимого кэша после обработки запроса
     * {
     *     'YANDEX.FIO': [{
     *         first_name: 'Иван',
     *         last_name: 'Иванов',
     *         patronymic_name: 'Петрович'
     *     }],
     *     'YANDEX.DATETIME': [{
     *         year: 2024,
     *         month: 3,
     *         day: 15,
     *         hour: 14,
     *         minute: 30
     *     }],
     *     'YANDEX.GEO': [{
     *         country: 'Россия',
     *         city: 'Москва',
     *         street: 'Тверская',
     *         house_number: '1'
     *     }]
     * }
     * ```
     */
    #cachedData: Map<string, unknown[] | null> | null = null;

    /**
     * Возвращает кэш сущностей, создавая его при первом обращении:
     * у чат-платформ к сущностям обычно не обращаются вовсе.
     */
    #getCache(): Map<string, unknown[] | null> {
        if (!this.#cachedData) {
            this.#cachedData = new Map();
        }
        return this.#cachedData;
    }

    /**
     * Регулярное выражение для поиска email адресов.
     * Квантификаторы ограничены лимитами RFC 5321: локальная часть — 64 символа,
     * домен — 255, TLD — 63. Без верхних границ откат на строке из символов
     * класса квадратичен и блокирует event loop.
     *
     * @example
     * ```ts
     * // Находит адреса вида:
     * // user@domain.com
     * // user.name@domain.com
     * // user-name@domain.com
     * ```
     */
    private static readonly EMAIL_REGEX = /\b[\w._+-]{1,64}@[\w._+-]{1,255}\.[a-zA-Z]{2,63}\b/gi;

    /**
     * Регулярное выражение для поиска телефонных номеров.
     * Поддерживает различные форматы записи номеров.
     *
     * Верхняя граница квантификаторов обязательна: класс `[\d\-() ]` пересекается
     * со следующим атомом `\d`, поэтому без границы (`{4,}`) откат на строке из
     * «телефонных» символов квадратичен и блокирует поток. Реальный номер вместе
     * с форматированием короче 21 символа, граница результат поиска не меняет.
     *
     * @example
     * ```ts
     * // Находит номера вида:
     * // +7 (999) 123-45-67
     * // 8-999-123-45-67
     * // 89991234567
     * ```
     */
    private static readonly PHONE_REGEX = /([\d\-() ]{4,20}\d)|((?:\+|\d)[\d\-() ]{9,20}\d)/gimu;

    /**
     * Регулярное выражение для поиска URL-ссылок.
     * Поддерживает HTTP и HTTPS протоколы. Концевая пунктуация (точка, запятая,
     * скобка и т.п.) отрезается в {@link getLink} — не в самой регулярке:
     * вариант с исключающим последним символом (`[^\s]*[^\s.,;:!?)\]]`)
     * откатывается и квадратичен на длинной строке без пробелов.
     *
     * @example
     * ```ts
     * // Находит ссылки вида:
     * // http://localhost
     * // https://example.com/path/page.html
     * ```
     */
    private static readonly LINK_REGEX = /https?:\/\/\S+/giu;
    /**
     * Концевая пунктуация, которая не считается частью ссылки.
     */
    private static readonly LINK_TRAILING_PUNCTUATION = '.,;:!?)]';
    /**
     * Тип сущности: ФИО.
     * Используется для извлечения имен, фамилий и отчеств.
     *
     * @example
     * ```ts
     * const fio = nlu.getFio();
     * if (fio.status) {
     *     console.log(fio.result?.[0]?.first_name); // "Иван"
     * }
     * ```
     */
    public static readonly T_FIO = 'YANDEX.FIO';

    /**
     * Тип сущности: Геолокация.
     * Используется для извлечения адресов, городов и других географических данных.
     *
     * Поддерживаемые форматы:
     * 1. Полные адреса:
     *    - "Москва, ул. Тверская, д. 1"
     *    - "Россия, Санкт-Петербург, Невский проспект 2"
     * 2. Города и регионы:
     *    - "в Москве", "Московская область"
     *    - "из Санкт-Петербурга в Москву"
     * 3. Страны:
     *    - "Россия", "в Германии"
     *    - "из России в Китай"
     * 4. Координаты:
     *    - "55.7558° N, 37.6173° E"
     *    - "55°45'20.9"N 37°37'02.2"E"
     *
     * @example
     * ```ts
     * const geo = nlu.getGeo();
     * if (geo.status) {
     *     const location = geo.result?.[0];
     *     console.log('Страна:', location.country);
     *     console.log('Город:', location.city);
     *     console.log('Улица:', location.street);
     *     console.log('Номер дома:', location.house_number);
     *     console.log('Аэропорт:', location.airport);
     * }
     * ```
     */
    public static readonly T_GEO = 'YANDEX.GEO';

    /**
     * Тип сущности: Дата и время.
     * Используется для извлечения дат, времени и временных интервалов.
     *
     * Поддерживаемые форматы:
     * 1. Абсолютные даты:
     *    - "1 января 2024", "01.01.2024"
     *    - "в следующий вторник", "через неделю"
     * 2. Время:
     *    - "14:30", "в два часа дня"
     *    - "через час", "через 30 минут"
     * 3. Интервалы:
     *    - "с 10 до 18 часов"
     *    - "с понедельника по пятницу"
     * 4. Периоды:
     *    - "каждый день в 9 утра"
     *    - "по выходным с 12 до 18"
     *
     * @example
     * ```ts
     * const dateTime = nlu.getDateTime();
     * if (dateTime.status) {
     *     const date = dateTime.result?.[0];
     *
     *     // Абсолютная дата
     *     if (date?.year && date.month && date.day) {
     *         console.log(`Дата: ${date.day}.${date.month}.${date.year}`);
     *     }
     *
     *     // Время
     *     if (date?.hour !== undefined) {
     *         console.log(`Время: ${date.hour}:${date.minute || '00'}`);
     *     }
     *
     *     // Относительная дата
     *     if (date?.day_is_relative) {
     *         console.log(`Через ${date.day} дней`);
     *     }
     * }
     * ```
     */
    public static readonly T_DATETIME = 'YANDEX.DATETIME';

    /**
     * Тип сущности: Число.
     * Используется для извлечения числовых значений.
     *
     * Поддерживаемые форматы:
     * 1. Целые числа:
     *    - "42", "сто", "тысяча"
     *    - "минус десять", "-10"
     * 2. Дробные числа:
     *    - "3,14", "пять целых две десятых"
     *    - "половина", "четверть"
     * 3. Порядковые числительные:
     *    - "первый", "десятый"
     *    - "сотый", "тысячный"
     * 4. Количественные числительные:
     *    - "пара", "дюжина"
     *    - "несколько", "много"
     *
     * @example
     * ```ts
     * const numbers = nlu.getNumber();
     * if (numbers.status) {
     *     numbers.result.forEach(number => {
     *         // Проверка на целое число
     *         if (Number.isInteger(number)) {
     *             console.log(`Целое число: ${number}`);
     *         }
     *         // Проверка на дробное число
     *         else if (number % 1 !== 0) {
     *             console.log(`Дробное число: ${number}`);
     *         }
     *     });
     * }
     * ```
     */
    public static readonly T_NUMBER = 'YANDEX.NUMBER';

    /**
     * Встроенный интент: Согласие.
     * Используется для распознавания положительных ответов.
     *
     * Определяется интентом YANDEX.CONFIRM, присланным платформой;
     * при его отсутствии срабатывает текстовый фолбэк Text.isSayTrue
     * («да», «конечно», «согласен/согласна», «подтверждаю» и т.п.).
     *
     * @example
     * ```ts
     * // Проверка на согласие (интент + текстовый фолбэк)
     * if (nlu.isIntentConfirm('да, конечно')) {
     *     console.log('Пользователь согласился');
     * }
     * ```
     */
    public static readonly T_INTENT_CONFIRM = 'YANDEX.CONFIRM';

    /**
     * Встроенный интент: Отказ.
     * Используется для распознавания отрицательных ответов.
     *
     * Определяется интентом YANDEX.REJECT, присланным платформой;
     * при его отсутствии срабатывает текстовый фолбэк Text.isSayFalse
     * («нет», «неа», «не...»).
     *
     * @example
     * ```ts
     * // Проверка на отказ (интент + текстовый фолбэк)
     * if (nlu.isIntentReject('нет, спасибо')) {
     *     console.log('Пользователь отказался');
     * }
     * ```
     */
    public static readonly T_INTENT_REJECT = 'YANDEX.REJECT';

    /**
     * Встроенный интент: Запрос помощи.
     * Используется для распознавания запросов о помощи.
     *
     * @example
     * ```ts
     * if (nlu.isIntentHelp()) {
     *     console.log('Пользователь запросил помощь');
     * }
     * ```
     */
    public static readonly T_INTENT_HELP = 'YANDEX.HELP';

    /**
     * Встроенный интент: Повторение.
     * Используется для распознавания запросов повторить последний ответ.
     *
     * @example
     * ```ts
     * if (nlu.isIntentRepeat()) {
     *     console.log('Пользователь просит повторить');
     * }
     * ```
     */
    public static readonly T_INTENT_REPEAT = 'YANDEX.REPEAT';

    /**
     * Конструктор класса Nlu.
     * Инициализирует пустой объект NLU. Кэш данных в конструкторе не
     * аллоцируется — он создаётся лениво при первом извлечении сущности
     * (приватный метод #getCache).
     */
    public constructor() {
        this.#nlu = {};
    }

    /**
     * Возвращает объект nlu, который был обработан платформой, либо заполнен из плагина
     *
     * @returns {INlu} Объект данных NLU (entities, intents, thisUser, tokens)
     *
     * @example
     * ```ts
     * const nlu = this.nlu.getNluValue();
     * if (nlu.thisUser) {
     *     console.log('Отправитель:', nlu.thisUser.username);
     * }
     * ```
     */
    public getNluValue(): INlu {
        return this.#nlu;
    }

    /**
     * Устанавливает данные NLU.
     *
     * Кэш извлечённых сущностей очищается только при `isClearCache = true` —
     * без этого повторный вызов с новыми данными продолжит возвращать
     * закэшированные результаты по старым данным.
     *
     * @param {INlu} nlu - Данные NLU для обработки
     * @param {boolean} [isClearCache=false] - Флаг, говорящий о том, что нужно сбросить кэш
     * @example
     * ```ts
     * nlu.setNlu({
     *     entities: [
     *         {
     *             type: 'YANDEX.FIO',
     *             value: { first_name: 'Иван', last_name: 'Иванов' }
     *         }
     *     ]
     * });
     * ```
     */
    public setNlu(nlu: INlu, isClearCache: boolean = false): void {
        this.#nlu = nlu;
        if (isClearCache) {
            this.#getCache().clear();
        }
    }

    /**
     * Получает данные определенного типа из NLU.
     * Использует кэш для оптимизации повторных запросов.
     *
     * @param {string} type - Тип данных для извлечения
     * @returns Массив найденных сущностей или null
     */
    #getData<T = object>(type: string): T[] | null {
        const cache = this.#getCache();
        if (cache.has(type)) {
            return (cache.get(type) as T[]) || null;
        }
        let data: (object | number)[] | null = null;
        if (Array.isArray(this.#nlu.entities)) {
            this.#nlu.entities.forEach((entity) => {
                // Платформенные entities приходят извне: null/примитив в массиве
                // не должен ронять чтение NLU TypeError.
                if (!entity || typeof entity !== 'object') {
                    return;
                }
                if (entity.type !== undefined && entity.type === type && entity.value != null) {
                    data ??= [];
                    data.push(entity.value);
                }
            });
        }
        cache.set(type, data);
        return data;
    }

    /**
     * Получает информацию о текущем пользователе.
     *
     * @returns {INluThisUser | null} Информация о пользователе или null
     * @example
     * ```ts
     * const user = nlu.getUserName();
     * if (user) {
     *     console.log('Имя пользователя:', user.first_name);
     *     console.log('Фамилия пользователя:', user.last_name);
     *     console.log('Username:', user.username);
     * }
     * ```
     */
    public getUserName(): INluThisUser | null {
        return this.#nlu.thisUser || null;
    }

    /**
     * Получает ФИО из сущностей NLU (entities), заполненных платформой.
     * На чат-платформах без NLU результат будет пуст (status=false).
     *
     * @returns {INluResult<INluFIO[]>} Результат поиска ФИО
     * @example
     * ```ts
     * const fio = nlu.getFio();
     * if (fio.status) {
     *     const person = fio.result[0];
     *     console.log('Имя:', person?.first_name);
     *     console.log('Фамилия:', person?.last_name);
     *     console.log('Отчество:', person?.patronymic_name);
     * }
     * ```
     */
    public getFio(): INluResult<INluFIO[]> {
        const fio = this.#getData<INluFIO>(Nlu.T_FIO);
        return Nlu.#getNluResult(!!fio, fio) as INluResult<INluFIO[]>;
    }

    /**
     * Получает геолокацию из сущностей NLU (entities), заполненных платформой.
     * На чат-платформах без NLU результат будет пуст (status=false).
     *
     * @returns {INluResult<INluGeo[]>} Результат поиска геолокации
     * @example
     * ```ts
     * const geo = nlu.getGeo();
     * if (geo.status) {
     *     const location = geo.result[0];
     *     console.log('Страна:', location?.country);
     *     console.log('Город:', location?.city);
     *     console.log('Улица:', location?.street);
     *     console.log('Номер дома:', location?.house_number);
     *     console.log('Аэропорт:', location?.airport);
     * }
     * ```
     */
    public getGeo(): INluResult<INluGeo[]> {
        const geo = this.#getData<INluGeo>(Nlu.T_GEO);
        return Nlu.#getNluResult(!!geo, geo) as INluResult<INluGeo[]>;
    }

    /**
     * Получает дату и время из сущностей NLU (entities), заполненных платформой.
     * На чат-платформах без NLU результат будет пуст (status=false).
     *
     * @returns {INluResult<INluDateTime[]>} Результат поиска даты и времени
     * @example
     * ```ts
     * const dateTime = nlu.getDateTime();
     * if (dateTime.status) {
     *     const dt = dateTime.result[0];
     *     if (dt?.year) console.log('Год:', dt.year);
     *     if (dt?.month) console.log('Месяц:', dt.month);
     *     if (dt?.day) console.log('День:', dt.day);
     *     if (dt?.hour !== undefined) console.log('Час:', dt.hour);
     *     if (dt?.minute !== undefined) console.log('Минуты:', dt.minute);
     *     if (dt?.day_is_relative) console.log('Относительный день:', dt.day);
     * }
     * ```
     */
    public getDateTime(): INluResult<INluDateTime[]> {
        const dateTime = this.#getData<INluDateTime>(Nlu.T_DATETIME);
        return Nlu.#getNluResult(!!dateTime, dateTime) as INluResult<INluDateTime[]>;
    }

    /**
     * Получает числа из сущностей NLU (entities), заполненных платформой.
     * На чат-платформах без NLU результат будет пуст (status=false).
     *
     * @returns {INluResult<number[]>} Результат поиска чисел
     * @example
     * ```ts
     * const number = nlu.getNumber();
     * if (number.status) {
     *     const value = number.result[0];
     *     console.log('Число:', value);
     *     // Проверка типа числа
     *     if (value !== undefined && Number.isInteger(value)) {
     *         console.log('Целое число');
     *     } else {
     *         console.log('Дробное число');
     *     }
     * }
     * ```
     */
    public getNumber(): INluResult<number[]> {
        const number = this.#getData<number>(Nlu.T_NUMBER);
        return Nlu.#getNluResult(!!number, number) as INluResult<number[]>;
    }

    /**
     * Проверяет интент согласия в nlu.intents; если интента нет и передан текст,
     * дополнительно проверяет текст через Text.isSayTrue.
     *
     * Если интент YANDEX.CONFIRM не найден в NLU и передан текст,
     * он дополнительно проверяется через Text.isSayTrue («да», «конечно» и т.п.).
     *
     * @param {string} [userCommand=''] - Текст для проверки
     * @returns {boolean} true если найден интент согласия
     * @example
     * ```ts
     * if (nlu.isIntentConfirm('да, согласен')) {
     *     console.log('Пользователь согласился');
     * }
     * ```
     */
    public isIntentConfirm(userCommand: string = ''): boolean {
        const result: boolean = this.getIntent(Nlu.T_INTENT_CONFIRM) !== null;
        if (!result && userCommand) {
            return Text.isSayTrue(userCommand);
        }
        return result;
    }

    /**
     * Проверяет наличие интента отказа в тексте.
     *
     * Если интент YANDEX.REJECT не найден в NLU и передан текст,
     * он дополнительно проверяется через Text.isSayFalse («нет», «не хочу» и т.п.).
     *
     * @param {string} [userCommand=''] - Текст для проверки
     * @returns {boolean} true если найден интент отказа
     * @example
     * ```ts
     * if (nlu.isIntentReject('нет, не хочу')) {
     *     console.log('Пользователь отказался');
     * }
     * ```
     */
    public isIntentReject(userCommand: string = ''): boolean {
        const result: boolean = this.getIntent(Nlu.T_INTENT_REJECT) !== null;
        if (!result && userCommand) {
            return Text.isSayFalse(userCommand);
        }
        return result;
    }

    /**
     * Проверяет интент помощи в `nlu.intents` (YANDEX.HELP от платформы).
     * Текстового фолбэка нет — в отличие от confirm/reject, без интента метод вернёт false.
     *
     * @returns {boolean} true если найден интент помощи
     * @example
     * ```ts
     * if (nlu.isIntentHelp()) {
     *     console.log('Пользователь запросил помощь');
     * }
     * ```
     */
    public isIntentHelp(): boolean {
        return this.getIntent(Nlu.T_INTENT_HELP) !== null;
    }

    /**
     * Проверяет интент повтора в `nlu.intents` (YANDEX.REPEAT от платформы).
     * Текстового фолбэка нет — в отличие от confirm/reject, без интента метод вернёт false.
     *
     * @returns {boolean} true если найден интент повтора
     * @example
     * ```ts
     * if (nlu.isIntentRepeat()) {
     *     console.log('Пользователь просит повторить');
     * }
     * ```
     */
    public isIntentRepeat(): boolean {
        return this.getIntent(Nlu.T_INTENT_REPEAT) !== null;
    }

    /**
     * Получает все интенты из текста.
     *
     * @returns {INluIntents | null} Объект с интентами или null
     * @example
     * ```ts
     * const intents = nlu.getIntents();
     * if (intents) {
     *     // Проверка наличия конкретного интента
     *     if (intents['YANDEX.CONFIRM']) {
     *         console.log('Найден интент согласия');
     *     }
     *     if (intents['YANDEX.HELP']) {
     *         console.log('Найден интент помощи');
     *     }
     *     // Получение слотов интента
     *     const helpIntent = intents['YANDEX.HELP'];
     *     if (helpIntent && helpIntent.slots) {
     *         console.log('Слоты интента:', helpIntent.slots);
     *     }
     * }
     * ```
     */
    public getIntents(): INluIntents | null {
        return this.#nlu.intents || null;
    }

    /**
     * Получает конкретный интент по имени.
     *
     * @param {string} intentName - Имя интента
     * @returns {INluIntent | null} Интент или null
     * @example
     * ```ts
     * const intent = nlu.getIntent('YANDEX.CONFIRM');
     * if (intent) {
     *     console.log(intent.slots); // { ... }
     * }
     * ```
     */
    public getIntent(intentName: string): INluIntent | null {
        const intents: INluIntents | null = this.getIntents();
        if (intents && Object.hasOwn(intents, intentName)) {
            return intents[intentName] || null;
        }
        return null;
    }

    static #getNluResult<T>(status: boolean, data: T): INluResult<T> {
        if (status) {
            return {
                status: true,
                result: data,
            };
        }
        return { status: false };
    }

    /**
     * Извлекает ссылки из текста.
     *
     * @param {string} query - Текст для поиска
     * @returns {INluResult<string[]>} Результат поиска ссылок; при status=false поля result нет
     * @example
     * ```ts
     * const links = Nlu.getLink('Посетите http://localhost');
     * if (links.status) {
     *     links.result.forEach(link => {
     *         console.log('Найдена ссылка:', link);
     *     });
     * }
     * ```
     */
    public static getLink(query: string): INluResult<string[]> {
        const matches: string[] = [];
        for (const m of query.matchAll(Nlu.LINK_REGEX)) {
            const link = m[0];
            let end = link.length;
            while (end > 0 && Nlu.LINK_TRAILING_PUNCTUATION.includes(link.charAt(end - 1))) {
                end--;
            }
            // После «://» должен остаться хотя бы один символ: «http://...» — не ссылка.
            if (end > link.indexOf('//') + 2) {
                matches.push(link.slice(0, end));
            }
        }
        return Nlu.#getNluResult(matches.length > 0, matches);
    }

    /**
     * Извлекает телефонные номера из текста.
     *
     * @param {string} query - Текст для поиска
     * @returns {INluResult<string[]>} Результат поиска телефонов
     * @example
     * ```ts
     * const phones = Nlu.getPhone('Позвоните по номеру +7 (999) 123-45-67 или 8-800-555-35-35');
     * if (phones.status) {
     *     phones.result.forEach(phone => {
     *         console.log('Найден телефон:', phone);
     *     });
     * }
     * ```
     */
    public static getPhone(query: string): INluResult<string[]> {
        const matches: string[] = [];
        for (const m of query.matchAll(Nlu.PHONE_REGEX)) {
            const value = m[0].trim();
            const digits = value.replace(/\D/g, '').length;
            // Тот же шаблон ловит даты (`12-05-2024`) и короткие числа (`в 2026`);
            // телефон — не меньше 5 цифр и не дата из трёх групп.
            if (digits < 5 || /^(?:\d{2}[- ]\d{2}[- ]\d{4}|\d{4}[- ]\d{2}[- ]\d{2})$/.test(value)) {
                continue;
            }
            matches.push(value);
        }
        return Nlu.#getNluResult(matches.length > 0, matches);
    }

    /**
     * Извлекает email адреса из текста.
     *
     * @param {string} query - Текст для поиска
     * @returns {INluResult<string[]>} Результат поиска email
     * @example
     * ```ts
     * const emails = Nlu.getEMail('Напишите на email@example.com или support@test.ru');
     * if (emails.status) {
     *     emails.result.forEach(email => {
     *         console.log('Найден email:', email);
     *     });
     * }
     * ```
     */
    public static getEMail(query: string): INluResult<string[]> {
        // Без '@' совпадения невозможны: не запускаем регулярку на длинном тексте.
        if (!query.includes('@')) {
            return Nlu.#getNluResult(false, []);
        }
        const matches: string[] = [];
        for (const m of query.matchAll(Nlu.EMAIL_REGEX)) {
            matches.push(m[0]);
        }
        return Nlu.#getNluResult(matches.length > 0, matches);
    }

    /**
     * Извлекает дату из текста: «27 декабря», «27.12», «27.12.2026», «2026-12-27»,
     * «сегодня», «завтра». Без года берётся ближайшая такая дата не раньше сегодня.
     *
     * @param query Текст пользователя
     * @param today «Сегодняшняя» дата YYYY-MM-DD; по умолчанию — локальная дата
     *   процесса. Задайте свою, если сервер живёт в другой таймзоне, чем пользователь
     * @returns Результат поиска: дата YYYY-MM-DD или статус «не найдено»
     *
     * @example
     * ```ts
     * const date = Nlu.getDate('27 декабря');
     * if (date.status) {
     *     console.log('Дата:', date.result); // '2026-12-27' или следующий год, если дата уже прошла
     * }
     * ```
     */
    public static getDate(query: string, today?: string): INluResult<string> {
        const date = parseDate(query, today ?? localDate());
        return Nlu.#getNluResult(!!date, date as string);
    }

    /**
     * Извлекает время в конце текста: «19:00», «в 19:00», «с 09.30», «в 9».
     * Часы и минуты дополняются нулём.
     *
     * @param query Текст пользователя
     * @returns Результат поиска: время HH:MM или статус «не найдено»
     *
     * @example
     * ```ts
     * const time = Nlu.getTime('в 19:00');
     * if (time.status) {
     *     console.log('Время:', time.result); // '19:00'
     * }
     * ```
     */
    public static getTime(query: string): INluResult<string> {
        const time = parseTime(query);
        return Nlu.#getNluResult(!!time, time as string);
    }

    /**
     * Извлекает дату со временем: «14 марта 19:00», «14.03 19:00», «сегодня в 22:00»,
     * «завтра 9:00». Без даты подразумевается сегодня.
     *
     * @param query Текст пользователя
     * @param today «Сегодняшняя» дата YYYY-MM-DD; по умолчанию — локальная дата
     *   процесса. Задайте свою, если сервер живёт в другой таймзоне, чем пользователь
     * @returns Результат поиска: дата и время YYYY-MM-DDTHH:MM или статус «не найдено»
     *
     * @example
     * ```ts
     * const dt = Nlu.getDateTime('завтра в 19:00');
     * if (dt.status) {
     *     console.log('Когда:', dt.result); // '2026-11-18T19:00'
     * }
     * ```
     */
    public static getDateTime(query: string, today?: string): INluResult<string> {
        const dateTime = parseDateTime(query, today ?? localDate());
        return Nlu.#getNluResult(!!dateTime, dateTime as string);
    }
}
