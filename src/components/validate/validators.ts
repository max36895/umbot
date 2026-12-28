import type { INluDateTime } from '../nlu/interfaces/INlu';
import { Nlu } from '../nlu/Nlu';
import { localDate, toIso } from '../nlu/utils/dateParse';
import type { BotController } from '../../controller';
import type { TFormParseResult, TParseCb } from '../../core/interfaces/IBot';
import { Text } from '../../utils/standard/Text';

/**
 * Правило валидации поля формы: проверка ответа и его преобразование.
 *
 * Встроенные правила всегда отвечают `true` или текстом ошибки; функция,
 * заданная прямо в поле формы, может вернуть и `false` — вопрос повторится
 * без текста ошибки (см. `TValidateCb`).
 * @template TResult Тип значения после преобразования
 */
export type Rule<TResult = unknown> = {
    /** Проверка: `true` — ответ принят, строка — текст ошибки пользователю */
    validate: (value: string, ctx?: BotController) => true | string;
    /** Преобразование: `{ value }` — в ответы формы, `{ error }` — вопрос повторяется */
    parse: TParseCb<BotController, TResult>;
};

/** Границы значения или длины для правил `text`, `number`, `int`. */
export interface IMinMaxOptions {
    /** Минимум: символов для `text`, значения для `number`/`int` */
    min?: number;
    /** Максимум: символов для `text`, значения для `number`/`int` */
    max?: number;
}

/** Ограничения календаря для правила `date`. */
export interface IDateOptions {
    /** Дата должна быть в прошлом (строго до сегодняшнего дня) */
    past?: boolean;
    /** Дата должна быть в будущем (строго после сегодняшнего дня) */
    future?: boolean;
    /** Нижняя граница включительно, YYYY-MM-DD */
    min?: string;
    /** Верхняя граница включительно, YYYY-MM-DD */
    max?: string;
    /**
     * Своя «сегодняшняя» дата YYYY-MM-DD или функция от неё: по умолчанию
     * берётся локальная дата процесса — задайте, если сервер живёт
     * в другой таймзоне, чем пользователь.
     */
    today?: string | (() => string);
}

const PHONE_ERROR = 'Не понял номер. Пример: +7 900 123-45-67';
const EMAIL_ERROR = 'Похоже, в адресе опечатка. Пример: name@example.com';
// RFC 5321: адрес электронной почты не может быть длиннее 254 символов.
const EMAIL_MAX_LENGTH = 254;
const LINK_ERROR = 'Нужна ссылка вида https://example.com';
const YESNO_ERROR = 'Ответьте «да» или «нет»';
const EMPTY_TEXT_ERROR = 'Напишите, пожалуйста, текстом';
const TIME_ERROR = 'Время в формате ЧЧ:ММ, например 09:30';
const DATE_ERROR = 'Дата в формате ДД.ММ.ГГГГ, например 25.03.1990';

// Два шаблона без вложенных квантификаторов вместо одного с группой-опцией:
// так безопаснее по ReDoS и предсказуемее для валидатора регулярных выражений
const INT_RE = /^[+-]?\d+$/;
const DECIMAL_RE = /^[+-]?\d+\.\d+$/;

/** Число из текста: пробелы-разделители, запятая и типографский минус нормализуются. */
const num = (value: string): number | null => {
    const t = value
        .trim()
        .replace(/[\s\u00A0]/g, '')
        .replace(',', '.')
        .replace('−', '-');
    if (!INT_RE.test(t) && !DECIMAL_RE.test(t)) {
        return null;
    }
    const number = Number(t);
    return Number.isFinite(number) ? number : null;
};

const numberRule = (o: IMinMaxOptions = {}, int = false): Rule<number> => ({
    validate: (value: string): true | string => {
        const n = num(value);
        if (n === null) {
            return 'Введите число, например 12';
        }
        if (int && !Number.isInteger(n)) {
            return 'Нужно целое число, без дробной части';
        }
        if (o.min != null && n < o.min) {
            return `Число не меньше ${o.min}`;
        }
        if (o.max != null && n > o.max) {
            return `Число не больше ${o.max}`;
        }
        return true;
    },
    parse: (value: string): TFormParseResult<number> => {
        const checked = numberRule(o, int).validate(value);
        return checked === true ? { value: num(value) as number } : { error: checked };
    },
});

/**
 * Фабрика правила: FormWizard берёт правило по имени вызовом без опций,
 * прикладной код — с опциями через именованное свойство.
 */
type TValidatorFactory = (opt?: never) => Rule<unknown>;

interface IValidators {
    text: (opt?: IMinMaxOptions) => Rule<string>;
    date: (opt?: IDateOptions) => Rule<string>;
    number: (opt?: IMinMaxOptions) => Rule<number>;
    int: (opt?: IMinMaxOptions) => Rule<number>;
    email: () => Rule<string>;
    phone: () => Rule<string>;
    time: () => Rule<string>;
    url: () => Rule<string>;
    yesNo: () => Rule<boolean>;
    [name: string]: TValidatorFactory;
}

/**
 * Готовые правила валидации и преобразования ввода для полей форм.
 *
 * В `validate`/`parse` поля `addForm` правило можно указать именем строкой;
 * правила с опциями (`min`/`max`, `past`/`future`) вызываются фабрикой —
 * готовые колбеки подставляются в поле.
 *
 * @example
 * ```ts
 * import { validators } from 'umbot/validate';
 *
 * const age = validators.int({ min: 14, max: 99 });
 * bot.addForm('signup', {
 *     fields: [
 *         // Правило с опциями: готовая пара validate/parse из фабрики
 *         { name: 'age', prompt: 'Сколько вам лет?', validate: age.validate, parse: age.parse },
 *         // Правило по имени — без опций
 *         { name: 'email', prompt: 'Email?', validate: 'email', parse: 'email' },
 *     ],
 *     onComplete: (_ctx, answers) => {
 *         console.log(answers.age, answers.email); // age — число, email — строка
 *     },
 * });
 * ```
 */
export const validators: IValidators = {
    text: (o: IMinMaxOptions = {}): Rule<string> => ({
        validate: (value: string): true | string => {
            const n = value.trim().length;
            if (!n) {
                return EMPTY_TEXT_ERROR;
            }
            if (o.min && n < o.min) {
                return `Минимум ${o.min} символов`;
            }
            if (o.max !== undefined && n > o.max) {
                return `Максимум ${o.max} символов`;
            }
            return true;
        },
        parse: (value: string): TFormParseResult<string> => {
            const checked = validators.text(o).validate(value);
            return checked === true ? { value: value.trim() } : { error: checked };
        },
    }),

    number: (o: IMinMaxOptions = {}): Rule<number> => numberRule(o),
    int: (o: IMinMaxOptions = {}): Rule<number> => numberRule(o, true),

    date: (o: IDateOptions = {}): Rule<string> => {
        /** «Сегодня» для ограничений календаря: опция или локальная дата процесса. */
        const todayOf = (): string =>
            (typeof o.today === 'function' ? o.today() : o.today) ?? localDate();
        /** Ограничения календаря — одни и те же для проверки и преобразования. */
        const checkOptions = (date: string): true | string => {
            const today = todayOf();
            if (o.past && date >= today) {
                return 'Дата должна быть в прошлом';
            }
            if (o.future && date <= today) {
                return 'Дата должна быть в будущем';
            }
            if (o.min && date < o.min) {
                return `Дата не раньше ${o.min}`;
            }
            if (o.max && date > o.max) {
                return `Дата не позже ${o.max}`;
            }
            return true;
        };
        /** Нативная сущность NLU в ISO; без полного набора год/месяц/день — null. */
        const nativeIso = (date: INluDateTime): string | null => {
            if (
                date.year === undefined ||
                date.month === undefined ||
                date.day === undefined ||
                date.year_is_relative ||
                date.month_is_relative ||
                date.day_is_relative
            ) {
                return null;
            }
            return toIso(date.year, date.month, date.day);
        };
        /** Нативная дата из NLU контроллера с проверкой ограничений календаря. */
        const nativeDate = (
            ctx?: BotController,
        ): { iso: string; checked: true | string } | null => {
            const native = ctx?.nlu?.getDateTime();
            if (!native?.status) {
                return null;
            }
            const first = native.result[0];
            const iso = first ? nativeIso(first) : null;
            return iso === null ? null : { iso, checked: checkOptions(iso) };
        };
        return {
            validate: (value: string, ctx?: BotController): true | string => {
                // На голосовых платформах дата размечена NLU, а текст может быть «завтра»/словесным.
                const native = nativeDate(ctx);
                if (native) {
                    return native.checked;
                }
                const parsed = Nlu.getDate(value, todayOf());
                return parsed.status ? checkOptions(parsed.result) : DATE_ERROR;
            },
            parse: (value: string, ctx: BotController): TFormParseResult<string> => {
                // Нативный NLU приоритетнее текстового разбора: на голосовых
                // платформах сущности уже размечены платформой
                const native = nativeDate(ctx);
                if (native) {
                    return native.checked === true
                        ? { value: native.iso }
                        : { error: native.checked };
                }
                const parsed = Nlu.getDate(value, todayOf());
                if (!parsed.status) {
                    return { error: DATE_ERROR };
                }
                const checked = checkOptions(parsed.result);
                return checked === true ? { value: parsed.result } : { error: checked };
            },
        };
    },

    email: (): Rule<string> => {
        const findEmail = (value: string): string | null => {
            if (value.length > EMAIL_MAX_LENGTH) {
                return null;
            }
            const result = Nlu.getEMail(value);
            return result.status ? (result.result[0] ?? null) : null;
        };
        return {
            validate: (value: string): true | string => (findEmail(value) ? true : EMAIL_ERROR),
            parse: (value: string): TFormParseResult<string> => {
                const email = findEmail(value);
                return email ? { value: email } : { error: EMAIL_ERROR };
            },
        };
    },

    phone: (): Rule<string> => ({
        validate: (value: string): true | string => Nlu.getPhone(value).status || PHONE_ERROR,
        parse: (value: string): TFormParseResult<string> => {
            const phoneResult = Nlu.getPhone(value);
            if (phoneResult.status) {
                return { value: phoneResult.result[0] as string };
            }
            return { error: PHONE_ERROR };
        },
    }),

    time: (): Rule<string> => ({
        validate: (value: string): true | string => Nlu.getTime(value).status || TIME_ERROR,
        parse: (value: string): TFormParseResult<string> => {
            const timeResult = Nlu.getTime(value);
            if (timeResult.status) {
                return { value: timeResult.result };
            }
            return { error: TIME_ERROR };
        },
    }),

    url: (): Rule<string> => ({
        validate: (value: string): true | string => Text.isUrl(value) || LINK_ERROR,
        parse: (value: string): TFormParseResult<string> =>
            Text.isUrl(value) ? { value } : { error: LINK_ERROR },
    }),

    yesNo: (): Rule<boolean> => ({
        validate: (value: string): true | string =>
            Text.isSayTrue(value) || Text.isSayFalse(value) || YESNO_ERROR,
        parse: (value: string): TFormParseResult<boolean> => {
            const isTrue = Text.isSayTrue(value);
            const isFalse = Text.isSayFalse(value);
            if (isTrue || isFalse) {
                return { value: isTrue };
            }
            return { error: YESNO_ERROR };
        },
    }),
};
