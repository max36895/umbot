import { validators } from '../../src/validate';
import type { BotController, INluDateTime } from '../../src';

/**
 * Минимальная заглушка контроллера для `parse` валидаторов: нативный NLU
 * всегда «не нашёл», чтобы парсер шёл по ветке разбора текста.
 */
const fakeCtx = {
    nlu: {
        getDateTime: (): { status: false } => ({ status: false }),
    },
} as unknown as BotController;

describe('validators: text', () => {
    it('нулевой максимум, ложные месяцы и отрицание перед согласием', () => {
        expect(validators.text({ max: 0 }).validate('a')).not.toBe(true);
        for (const word of ['мама', 'макет', 'январьх', 'марсианин']) {
            expect(validators.date().validate('27 ' + word)).not.toBe(true);
        }
        expect(validators.yesNo().parse('не да', fakeCtx)).toEqual({ value: false });
    });

    it('пустой текст и границы длины', () => {
        const { validate, parse } = validators.text({ min: 2, max: 5 });
        expect(validate('   ')).toBe('Напишите, пожалуйста, текстом');
        expect(validate('а')).toBe('Минимум 2 символов');
        expect(validate('abcdef')).toBe('Максимум 5 символов');
        expect(validate('окей')).toBe(true);
        expect(parse(' окей ', fakeCtx)).toEqual({ value: 'окей' });
        expect(parse('а', fakeCtx)).toEqual({ error: 'Минимум 2 символов' });
    });
});

describe('validators: number и int', () => {
    it('числа, запятая как разделитель и границы', () => {
        const { validate, parse } = validators.number({ min: 1, max: 10 });
        expect(validate('abc')).toBe('Введите число, например 12');
        expect(validate('0')).toBe('Число не меньше 1');
        expect(validate('11')).toBe('Число не больше 10');
        expect(validate('7,5')).toBe(true);
        expect(parse('7,5', fakeCtx)).toEqual({ value: 7.5 });
    });

    it.each([{}, { min: 0 }])('отклоняет переполнение числа с ограничениями %j', (options) => {
        const { validate, parse } = validators.number(options);
        const value = '9'.repeat(400);
        const error = 'Введите число, например 12';
        expect(validate(value)).toBe(error);
        expect(parse(value, fakeCtx)).toEqual({ error });
    });

    it('int отклоняет дробные числа', () => {
        const { validate, parse } = validators.int();
        expect(validate('12.5')).toBe('Нужно целое число, без дробной части');
        expect(validate('12')).toBe(true);
        expect(parse('12', fakeCtx)).toEqual({ value: 12 });
    });
});

describe('validators: email', () => {
    it('корректный адрес извлекается, мусор отклоняется', () => {
        const { validate, parse } = validators.email();
        expect(validate('ivan@test.ru')).toBe(true);
        expect(validate('позвони мне')).toBe('Похоже, в адресе опечатка. Пример: name@example.com');
        expect(parse('ivan@test.ru', fakeCtx)).toEqual({ value: 'ivan@test.ru' });
        expect(parse('позвони мне', fakeCtx)).toEqual({
            error: 'Похоже, в адресе опечатка. Пример: name@example.com',
        });
    });

    it('длинный адрес в пределах RFC принимается, сверх 254 символов — отклоняется', () => {
        const { validate, parse } = validators.email();
        const longEmail = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(50)}.com`;
        expect(longEmail.length).toBeLessThanOrEqual(254);
        expect(validate(longEmail)).toBe(true);
        expect(parse(longEmail, fakeCtx)).toEqual({ value: longEmail });

        const tooLong = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`;
        expect(tooLong.length).toBeGreaterThan(254);
        expect(validate(tooLong)).toBe('Похоже, в адресе опечатка. Пример: name@example.com');
        expect(parse(tooLong, fakeCtx)).toEqual({
            error: 'Похоже, в адресе опечатка. Пример: name@example.com',
        });
    });
});

describe('validators: phone', () => {
    it('номер с +7 и пробелами принимается', () => {
        const { validate, parse } = validators.phone();
        expect(validate('+7 900 123-45-67')).toBe(true);
        expect(validate('номера нет')).toBe('Не понял номер. Пример: +7 900 123-45-67');
        expect(parse('+7 900 123-45-67', fakeCtx)).toEqual({ value: '+7 900 123-45-67' });
    });
});

describe('validators: url', () => {
    it('только полные ссылки с протоколом', () => {
        const { validate, parse } = validators.url();
        expect(validate('https://example.com')).toBe(true);
        expect(validate('example.com')).toBe('Нужна ссылка вида https://example.com');
        expect(parse('https://example.com', fakeCtx)).toEqual({ value: 'https://example.com' });
        expect(parse('example.com', fakeCtx)).toEqual({
            error: 'Нужна ссылка вида https://example.com',
        });
    });
});

describe('validators: yesNo', () => {
    it('«да» и «нет» превращаются в boolean', () => {
        const { validate, parse } = validators.yesNo();
        expect(validate('да')).toBe(true);
        expect(validate('нет')).toBe(true);
        expect(validate('может быть')).toBe('Ответьте «да» или «нет»');
        expect(parse('да', fakeCtx)).toEqual({ value: true });
        expect(parse('нет', fakeCtx)).toEqual({ value: false });
        expect(parse('может быть', fakeCtx)).toEqual({ error: 'Ответьте «да» или «нет»' });
    });

    it('отрицание перед согласием не превращается в «да»', () => {
        const { validate, parse } = validators.yesNo();
        expect(validate('конечно не дам тебе')).toBe(true);
        expect(parse('конечно не дам тебе', fakeCtx)).toEqual({ value: false });
        expect(parse('конечно, не дам тебе', fakeCtx)).toEqual({ value: false });
        expect(parse('не  согласен', fakeCtx)).toEqual({ value: false });
        expect(parse('не согласен', fakeCtx)).toEqual({ value: false });
        expect(parse('конечно да', fakeCtx)).toEqual({ value: true });
    });
});

describe('validators: date', () => {
    it('полная дата с годом и ограничения past/future/min/max', () => {
        const today = '2026-11-17';
        expect(validators.date().validate('25.03.1990')).toBe(true);
        expect(validators.date({ past: true, today }).validate('25.03.1990')).toBe(true);
        expect(validators.date({ past: true, today }).validate('25.03.2030')).toBe(
            'Дата должна быть в прошлом',
        );
        expect(validators.date({ future: true, today }).validate('25.03.2030')).toBe(true);
        expect(validators.date({ future: true, today }).validate('25.03.1990')).toBe(
            'Дата должна быть в будущем',
        );
        expect(
            validators.date({ min: '2026-01-01', max: '2026-12-31' }).validate('01.06.2027'),
        ).toBe('Дата не позже 2026-12-31');
        expect(
            validators.date({ min: '2026-01-01', max: '2026-12-31' }).validate('01.06.2025'),
        ).toBe('Дата не раньше 2026-01-01');
        expect(validators.date().validate('мусор')).toBe(
            'Дата в формате ДД.ММ.ГГГГ, например 25.03.1990',
        );
    });

    it('parse без нативного NLU возвращает ISO-дату', () => {
        expect(validators.date().parse('25.03.1990', fakeCtx)).toEqual({ value: '1990-03-25' });
    });

    it('опция today задаёт свою «сегодняшнюю» дату — строкой и функцией', () => {
        // Ограничения календаря без мока системного времени: today фиксирован опцией
        const past = validators.date({ past: true, today: '2026-11-17' });
        expect(past.validate('01.06.2027')).toBe('Дата должна быть в прошлом');
        expect(past.validate('01.06.2020')).toBe(true);

        const future = validators.date({ future: true, today: (): string => '2026-11-17' });
        expect(future.validate('01.06.2026')).toBe('Дата должна быть в будущем');
        expect(future.validate('01.06.2027')).toBe(true);
    });

    it('today влияет и на разбор относительных дат', () => {
        expect(validators.date({ today: '2026-11-17' }).parse('завтра', fakeCtx)).toEqual({
            value: '2026-11-18',
        });
        expect(validators.date({ today: '2026-11-17' }).validate('сегодня')).toBe(true);
    });

    describe('нативная ветка NLU (сегодня подменяется на фиксированное)', () => {
        beforeEach(() => {
            // Локальный полдень, а не UTC: localDate() читает локальные
            // getMonth()/getDate() и в UTC+12+ перескочил бы на 18-е число.
            jest.useFakeTimers().setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        /** Контроллер-заглушка с заданной нативной сущностью даты/времени. */
        const nativeCtx = (dateTime: INluDateTime): BotController =>
            ({
                nlu: {
                    getDateTime: (): { status: true; result: INluDateTime[] } => ({
                        status: true,
                        result: [dateTime],
                    }),
                },
            }) as unknown as BotController;

        it('проверяет календарь и относительные поля нативной даты', () => {
            const invalid = nativeCtx({ year: 2027, month: 2, day: 29 });
            expect(validators.date().parse('мусор', invalid)).toHaveProperty('error');
            expect(validators.date().parse('2028-02-29', invalid)).toEqual({ value: '2028-02-29' });
            expect(
                validators
                    .date()
                    .parse(
                        'завтра',
                        nativeCtx({ year: 2027, month: 2, day: 1, day_is_relative: true }),
                    ),
            ).toEqual({ value: '2026-11-18' });
        });

        it('полная сущность нормализуется в ISO с ведущими нулями', () => {
            expect(
                validators.date().parse('мусор', nativeCtx({ year: 2027, month: 3, day: 14 })),
            ).toEqual({
                value: '2027-03-14',
            });
        });

        it('ограничения календаря действуют и в нативной ветке', () => {
            const date = { year: 2027, month: 3, day: 14 };
            expect(validators.date({ future: true }).parse('мусор', nativeCtx(date))).toEqual({
                value: '2027-03-14',
            });
            expect(validators.date({ past: true }).parse('мусор', nativeCtx(date))).toEqual({
                error: 'Дата должна быть в прошлом',
            });
        });

        it('неполная сущность (без года) — разбор текста вместо нативной', () => {
            // «завтра» нативно размечается без года: парсим исходный текст
            expect(
                validators
                    .date()
                    .parse('завтра', nativeCtx({ month: 3, day: 14, day_is_relative: true })),
            ).toEqual({ value: '2026-11-18' });
        });
    });
});

describe('validators: time', () => {
    it('время с «в» принимается и нормализуется', () => {
        const { validate, parse } = validators.time();
        expect(validate('в 19:00')).toBe(true);
        expect(parse('в 19:00', fakeCtx)).toEqual({ value: '19:00' });
        expect(validate('мусор')).toBe('Время в формате ЧЧ:ММ, например 09:30');
    });

    it('каноничный ввод из текста ошибки проходит: «09:30»', () => {
        const { validate, parse } = validators.time();
        expect(validate('09:30')).toBe(true);
        expect(parse('09:30', fakeCtx)).toEqual({ value: '09:30' });
    });
});
