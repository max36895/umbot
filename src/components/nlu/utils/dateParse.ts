const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Локальная дата процесса YYYY-MM-DD (не UTC): «сегодня» по умолчанию
 * для относительных дат и ограничений календаря. Для своей таймзоны
 * передайте дату явно (параметр `today`).
 */
export function localDate(now: Date = new Date()): string {
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${now.getFullYear()}-${month}-${day}`;
}

const MONTHS = new Map<string, number>();
[
    'янв январь января январе',
    'фев февр февраль февраля феврале',
    'мар март марта марте',
    'апр апрель апреля апреле',
    'май мая мае',
    'июн июнь июня июне',
    'июл июль июля июле',
    'авг август августа августе',
    'сен сент сентябрь сентября сентябре',
    'окт октябрь октября октябре',
    'ноя нояб ноябрь ноября ноябре',
    'дек декабрь декабря декабре',
].forEach((forms, index) => {
    for (const word of forms.split(' ')) {
        MONTHS.set(word, index + 1);
    }
});

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY = /^\d{1,2}$/;
const YEAR = /^(\d{2}|\d{4})$/;
// Минуты необязательны: «завтра в 9» так же правдоподобен, как «завтра в 9:00».
// Два шаблона вместо одного с группой-опцией — так проще и безопаснее для ReDoS.
// Время через дефис («19-30») приводится к двоеточию до них.
// Начало строки допустимо: время может быть самостоятельным ответом («19:00»)
const TIME = /(?:^|\sв\s+|\s)(\d{1,2})[:.](\d{2})$/i;
// Голое число — время только в начале строки («9») или после предлога «в»
// («завтра в 9»): «дом 5» временем не является.
const TIME_HOURS = /(?:(?:^|\s)в\s+|^)(\d{1,2})$/i;

/**
 * Сдвигает дату на n дней.
 *
 * @param date Дата YYYY-MM-DD
 * @param days Сколько дней прибавить (можно отрицательное)
 * @returns Дата YYYY-MM-DD
 */
export function addDays(date: string, days: number): string {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Возвращает ISO-дату только для существующего календарного дня. */
export function toIso(year: number, month: number, day: number): string | null {
    if (
        !Number.isInteger(year) ||
        year < 1 ||
        year > 9999 ||
        !Number.isInteger(month) ||
        !Number.isInteger(day)
    ) {
        return null;
    }
    const date = new Date(Date.UTC(2000, month - 1, day));
    // Date.UTC(0..99) отображает годы в 1900..1999; ставим год явно
    // и проверяем все три компонента, чтобы «01.01.0000» не стал 1900 годом.
    date.setUTCFullYear(year);
    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
    ) {
        return null;
    }
    return date.toISOString().slice(0, 10);
}

function monthOf(part: string): number | null {
    if (DAY.test(part)) {
        const month = Number(part);
        return month >= 1 && month <= 12 ? month : null;
    }
    return MONTHS.get(part) ?? null;
}

/** День, месяц и необязательный год: «27 декабря», «27.12», «27.12.2026». */
function dayMonthYear(text: string): { day: number; month: number; year?: string } | null {
    // «11марта» — человек написал день и месяц слитно; отделяем цифры от букв
    const value = text
        .trim()
        .toLowerCase()
        .replace(/(\d)(?=[а-яё])/g, '$1 ');
    const [day, monthPart, yearPart, ...rest] = value.includes('.')
        ? value.split('.')
        : value.includes('/')
          ? value.split('/')
          : value.split(/\s+/);
    if (!day || !monthPart || rest.length || !DAY.test(day)) {
        return null;
    }
    const month = monthOf(monthPart);
    if (month === null) {
        return null;
    }
    return yearPart === undefined
        ? { day: Number(day), month }
        : { day: Number(day), month, year: yearPart };
}

/** «сегодня» или «завтра» в начале ответа: сдвиг относительно today. */
function relativeDay(text: string, today: string): { date: string; rest: string } | null {
    const match = /^(сегодня|завтра)(?=\s|$)\s*/i.exec(text.trim());
    if (!match) {
        return null;
    }
    return {
        date: match[1]!.toLowerCase() === 'завтра' ? addDays(today, 1) : today,
        rest: text.trim().slice(match[0].length).trim().replace(/^в\s+/i, ''),
    };
}

/**
 * Разбирает дату, записанную человеком: «27 декабря», «27.12», «27.12.2026», «2026-12-27»,
 * а также «сегодня» и «завтра». Без года берётся ближайшая такая дата не раньше today.
 *
 * @param text Ответ пользователя
 * @param today Сегодняшняя дата YYYY-MM-DD в поясе комнаты
 * @returns Дата YYYY-MM-DD или null, если разобрать не удалось
 *
 * @example
 * ```ts
 * parseDate('27 декабря', '2026-11-01'); // '2026-12-27'
 * ```
 */
export function parseDate(text: string, today: string): string | null {
    const relative = relativeDay(text, today);
    if (relative) {
        return relative.rest ? null : relative.date;
    }
    const iso = ISO_DATE.exec(text.trim());
    if (iso) {
        return toIso(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    }
    const parsed = dayMonthYear(text);
    if (!parsed) {
        return null;
    }
    if (parsed.year !== undefined) {
        if (!YEAR.test(parsed.year)) {
            return null;
        }
        const year = Number(parsed.year.length === 2 ? `20${parsed.year}` : parsed.year);
        return toIso(year, parsed.month, parsed.day);
    }
    const thisYear = Number(today.slice(0, 4));
    const candidate = toIso(thisYear, parsed.month, parsed.day);
    if (candidate && candidate >= today) {
        return candidate;
    }
    if (parsed.month === 2 && parsed.day === 29) {
        const nextMultipleOfFour = Math.ceil((thisYear + 1) / 4) * 4;
        // Годы, кратные 100, високосные только при делимости на 400.
        const nextLeapYear =
            nextMultipleOfFour % 100 === 0 && nextMultipleOfFour % 400 !== 0
                ? nextMultipleOfFour + 4
                : nextMultipleOfFour;
        return toIso(nextLeapYear, 2, 29);
    }
    return toIso(thisYear + 1, parsed.month, parsed.day);
}

/**
 * Разбирает время в конце строки: «19:00», «в 19:00», «с 09.30», «в 9».
 * Часы и минуты дополняются нулём.
 *
 * @param value Текст с временем в конце
 * @returns Время HH:MM или null, если время не найдено
 *
 * @example
 * ```ts
 * parseTime('в 19:00'); // '19:00'
 * parseTime('09:30'); // '09:30'
 * parseTime('завтра в 9'); // '09:00'
 * ```
 */
export function parseTime(value: string): string | null {
    const time = TIME.exec(value) ?? TIME_HOURS.exec(value);
    if (!time) {
        return null;
    }
    const hours = Number(time[1]);
    const minutes = Number(time[2] ?? 0);
    // Диапазоны проверяются здесь же: без них форма «время» принимала 99:99,
    // а parseDateTime (у него проверка есть) — нет.
    if (hours > 23 || minutes > 59) {
        return null;
    }
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Разбирает дату со временем: «14 марта 19:00», «14.03 19:00», «14.03.2027 19.30»,
 * «11/03 19-30», а также «сегодня в 22:00», «завтра 9:00» и «в 19:00» — без даты
 * подразумевается сегодня (прошедшее сегодня время отсеет notPast).
 *
 * @param text Ответ пользователя
 * @param today Сегодняшняя дата YYYY-MM-DD в поясе комнаты
 * @returns Местные дата и время YYYY-MM-DDTHH:MM или null
 */
export function parseDateTime(text: string, today: string): string | null {
    // Время через дефис («19-30») — то же, что через двоеточие
    let value = text.trim().replace(/(\d{1,2})-(\d{2})$/, '$1:$2');
    // Голое «19:00» — сегодня в это время: подставляем дату прямо в общий шаблон
    if (/^\d{1,2}[:.]\d{2}$/.test(value)) {
        value = `${today} ${value}`;
    }
    const relative = relativeDay(value, today);
    if (relative) {
        if (!relative.rest) {
            return null;
        }
        value = `${relative.date} ${relative.rest}`;
    }

    // После даты допустим голый час («завтра 9»): префикс всё равно обязан
    // разобраться как дата, поэтому «дом 5» отвергается проверкой date ниже.
    const time = TIME.exec(value) ?? TIME_HOURS.exec(value) ?? /(?:^|\s)(\d{1,2})$/.exec(value);
    if (!time) {
        return null;
    }
    const hours = Number(time[1]);
    const minutes = Number(time[2] ?? 0);
    // «в» перед временем отбрасываем: «14 марта в 19:00» и голое «в 19:00»
    const datePart = value.slice(0, time.index).replace(/\s*в\s*$/i, '');
    const date = datePart ? parseDate(datePart, today) : today;
    if (!date || hours > 23 || minutes > 59) {
        return null;
    }
    return `${date}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}
