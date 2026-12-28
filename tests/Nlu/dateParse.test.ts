import { Nlu } from '../../src';
import {
    addDays,
    localDate,
    parseDate,
    parseDateTime,
    parseTime,
} from '../../src/components/nlu/utils/dateParse';

/** Фиксированное «сегодня»: тесты не зависят от текущей даты машины. */
const TODAY = '2026-11-17';

describe('dateParse: parseDate', () => {
    it('сегодня и завтра — сдвиг относительно today', () => {
        expect(parseDate('сегодня', TODAY)).toBe('2026-11-17');
        expect(parseDate('завтра', TODAY)).toBe('2026-11-18');
        expect(parseDate('ЗАВТРА', TODAY)).toBe('2026-11-18');
        expect(parseDate(' сегодня ', TODAY)).toBe('2026-11-17');
    });

    it('сегодня с временем — не дата (время разбирает parseDateTime)', () => {
        expect(parseDate('сегодня 22:00', TODAY)).toBeNull();
        expect(parseDate('завтра в 9', TODAY)).toBeNull();
    });

    it('день и месяц словами: без года — ближайшая дата не раньше today', () => {
        expect(parseDate('27 декабря', TODAY)).toBe('2026-12-27');
        expect(parseDate('16.11', TODAY)).toBe('2027-11-16');
        expect(parseDate('17.11', TODAY)).toBe('2026-11-17');
    });

    it.each([
        ['2026-12-24', '2028-02-29'],
        ['2028-02-29', '2028-02-29'],
        ['2028-03-01', '2032-02-29'],
        ['2096-03-01', '2104-02-29'],
        ['9999-12-31', null],
    ])('ищет ближайшее 29 февраля начиная с %s', (today, expected) => {
        expect(parseDate('29 февраля', today)).toBe(expected);
    });

    it('полная дата с годом: точки, слэш, ISO и двухзначный год', () => {
        expect(parseDate('27.12.2026', TODAY)).toBe('2026-12-27');
        expect(parseDate('2026-12-27', TODAY)).toBe('2026-12-27');
        expect(parseDate('27.12.26', TODAY)).toBe('2026-12-27');
        expect(parseDate('05/03/2027', TODAY)).toBe('2027-03-05');
    });

    it('месяц и день слитно и окончаниями: «27февраля», «5 мая», «5 марта»', () => {
        expect(parseDate('27февраля', TODAY)).toBe('2027-02-27');
        expect(parseDate('5 мая', TODAY)).toBe('2027-05-05');
        expect(parseDate('5 марта', TODAY)).toBe('2027-03-05');
    });

    it('невалидные даты не «перескакивают» на следующий месяц', () => {
        expect(parseDate('29.02.2026', TODAY)).toBeNull();
        expect(parseDate('29.02.2028', TODAY)).toBe('2028-02-29');
        expect(parseDate('31.04', TODAY)).toBeNull();
        expect(parseDate('2026-02-30', TODAY)).toBeNull();
        expect(parseDate('2026-13-01', TODAY)).toBeNull();
        expect(parseDate('32.01', TODAY)).toBeNull();
        expect(parseDate('13.13.2026', TODAY)).toBeNull();
    });

    it('мусор и неполные формы — null', () => {
        expect(parseDate('мусор', TODAY)).toBeNull();
        expect(parseDate('', TODAY)).toBeNull();
        expect(parseDate('27', TODAY)).toBeNull();
        expect(parseDate('27.12.202', TODAY)).toBeNull();
        expect(parseDate('27 декабря 19:00', TODAY)).toBeNull();
        expect(parseDate('декабря', TODAY)).toBeNull();
    });
});

describe('dateParse: parseDateTime', () => {
    it('сегодня/завтра со временем', () => {
        expect(parseDateTime('сегодня в 22:00', TODAY)).toBe('2026-11-17T22:00');
        expect(parseDateTime('завтра 9:00', TODAY)).toBe('2026-11-18T09:00');
        expect(parseDateTime('завтра 9', TODAY)).toBe('2026-11-18T09:00');
    });

    it('голое время — сегодня: и «19:00», и «в 19:00»', () => {
        expect(parseDateTime('19:00', TODAY)).toBe('2026-11-17T19:00');
        expect(parseDateTime('в 19:00', TODAY)).toBe('2026-11-17T19:00');
        expect(parseDateTime('сегодня 08:00', TODAY)).toBe('2026-11-17T08:00');
    });

    it('дата со временем: точка, слэш, точка в времени и дефис', () => {
        expect(parseDateTime('14 марта 19:00', TODAY)).toBe('2027-03-14T19:00');
        expect(parseDateTime('14 марта в 19:00', TODAY)).toBe('2027-03-14T19:00');
        expect(parseDateTime('14.03 19:00', TODAY)).toBe('2027-03-14T19:00');
        expect(parseDateTime('14.03.2027 19.30', TODAY)).toBe('2027-03-14T19:30');
        expect(parseDateTime('11/03 19-30', TODAY)).toBe('2027-03-11T19:30');
    });

    it('некорректное время и мусор — null', () => {
        expect(parseDateTime('25:00', TODAY)).toBeNull();
        expect(parseDateTime('19:60', TODAY)).toBeNull();
        expect(parseDateTime('мусор', TODAY)).toBeNull();
        expect(parseDateTime('', TODAY)).toBeNull();
    });

    it('дата без времени — null (время обязательно)', () => {
        expect(parseDateTime('сегодня', TODAY)).toBeNull();
        expect(parseDateTime('14 марта', TODAY)).toBeNull();
    });
});

describe('dateParse: parseTime', () => {
    it('время с разделителем перед ним: «в 19:00», «с 09.30»', () => {
        expect(parseTime('в 19:00')).toBe('19:00');
        expect(parseTime('с 09.30')).toBe('09:30');
        expect(parseTime('сегодня в 9')).toBe('09:00');
    });

    it('голое время — самостоятельный ответ: «09:30», «19:00»', () => {
        expect(parseTime('09:30')).toBe('09:30');
        expect(parseTime('19:00')).toBe('19:00');
        expect(parseTime('9')).toBe('09:00');
    });

    it('часы без минут дополняются нулём', () => {
        expect(parseTime('завтра в 9')).toBe('09:00');
    });

    it('невозможное время отклоняется: часы ≤ 23, минуты ≤ 59', () => {
        // Форма «время» принимала эти значения как валидные и пропускала мусор.
        expect(parseTime('99:99')).toBeNull();
        expect(parseTime('25:00')).toBeNull();
        expect(parseTime('19:75')).toBeNull();
        expect(parseTime('24:00')).toBeNull();
        expect(parseTime('23:59')).toBe('23:59');
        expect(parseTime('00:00')).toBe('00:00');
    });
});

describe('dateParse: addDays', () => {
    it('переходит через границу месяца и года', () => {
        expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
        expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
        expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
        expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    });
});

describe('Nlu.getDate/getTime/getDateTime (сегодня подменяется на фиксированное)', () => {
    beforeEach(() => {
        // Локальный полдень, а не UTC: localDate() читает локальные
        // getMonth()/getDate() и в UTC+12+ перескочил бы на 18-е число.
        jest.useFakeTimers().setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('относительные даты считаются от подменённого «сегодня»', () => {
        expect(Nlu.getDate('сегодня')).toEqual({ status: true, result: '2026-11-17' });
        expect(Nlu.getDate('завтра')).toEqual({ status: true, result: '2026-11-18' });
    });

    it('дата «сегодня» без года не уезжает на следующий год', () => {
        expect(Nlu.getDate('17.11')).toEqual({ status: true, result: '2026-11-17' });
        expect(Nlu.getDate('18.11')).toEqual({ status: true, result: '2026-11-18' });
    });

    it('не найдено — статус false без result', () => {
        expect(Nlu.getDate('мусор')).toEqual({ status: false });
        expect(Nlu.getTime('мусор')).toEqual({ status: false });
        expect(Nlu.getDateTime('мусор')).toEqual({ status: false });
    });

    it('время и дата со временем', () => {
        expect(Nlu.getTime('09:30')).toEqual({ status: true, result: '09:30' });
        expect(Nlu.getDateTime('завтра в 19:00')).toEqual({
            status: true,
            result: '2026-11-18T19:00',
        });
        expect(Nlu.getDateTime('14.03.2027 19:00')).toEqual({
            status: true,
            result: '2027-03-14T19:00',
        });
    });

    it('явный today переопределяет «сегодня» — не зависит от таймзоны машины', () => {
        expect(Nlu.getDate('сегодня', '2026-01-01')).toEqual({
            status: true,
            result: '2026-01-01',
        });
        expect(Nlu.getDate('завтра', '2026-01-01')).toEqual({ status: true, result: '2026-01-02' });
        // Без года — ближайшая дата не раньше явной today
        expect(Nlu.getDate('27.12', '2026-12-26')).toEqual({ status: true, result: '2026-12-27' });
        expect(Nlu.getDate('27.12', '2026-12-28')).toEqual({ status: true, result: '2027-12-27' });
        expect(Nlu.getDateTime('в 19:00', '2026-01-01')).toEqual({
            status: true,
            result: '2026-01-01T19:00',
        });
    });

    it('localDate даёт дату в формате YYYY-MM-DD, согласованную с «сегодня»', () => {
        expect(localDate()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        // Сравнение с полями Date, а не с тем же localDate(): иначе тест тавтологичен.
        const now = new Date();
        const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        expect(localDate()).toBe(expected);
        expect(Nlu.getDate('сегодня')).toEqual({ status: true, result: expected });
    });
});
