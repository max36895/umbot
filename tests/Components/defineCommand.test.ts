/**
 * Схема аргументов команды defineCommand — разбор позиционных аргументов
 * и флагов, кавычки, типы, автосправка и понятные ошибки. Поиск команд не
 * затрагивается: проверяется, что приоритет первой зарегистрированной
 * сохраняется при регистрации схемных команд.
 */
import { BaseBotController, Bot } from '../../src';
import { defineCommand } from '../../src/components/command/defineCommand';

const weather = defineCommand({
    name: 'weather',
    slots: ['погода', 'weather'],
    description: 'Прогноз погоды',
    args: [
        { kind: 'string', name: 'city', required: true, description: 'Город' },
        { kind: 'number', name: 'days', defaultValue: 3, description: 'Дней' },
        { kind: 'flag', name: 'hourly', description: 'Почасовой прогноз' },
    ],
});

describe('defineCommand: разбор аргументов', () => {
    it('позиционные аргументы заполняются по порядку, defaultValue подставляется', () => {
        const parsed = weather.parse('погода москва');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('москва');
        expect(parsed.args.days).toBe(3);
        expect(parsed.args.hourly).toBe(false);
    });

    it('число и флаг разбираются, триггер отрезается', () => {
        const parsed = weather.parse('погода москва 7 --hourly');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('москва');
        expect(parsed.args.days).toBe(7);
        expect(parsed.args.hourly).toBe(true);
    });

    it('флаг может стоять до позиционных аргументов', () => {
        const parsed = weather.parse('погода --hourly москва 5');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.hourly).toBe(true);
        expect(parsed.args.city).toBe('москва');
        expect(parsed.args.days).toBe(5);
    });

    it('кавычки группируют токен с пробелами', () => {
        const parsed = weather.parse('погода "новая зеландия" 5');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('новая зеландия');
        expect(parsed.args.days).toBe(5);
    });

    it('одинарные кавычки работают так же', () => {
        const parsed = weather.parse("погода 'нижний новгород'");
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('нижний новгород');
    });

    it("апостроф внутри слова сохраняется (O'Brien, rock'n'roll)", () => {
        const parsed = weather.parse("погода O'Brien 5");
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe("O'Brien");
        expect(weather.parse("погода rock'n'roll").ok).toBe(true);
    });

    it('незакрытая кавычка забирает текст до конца', () => {
        const parsed = weather.parse('погода "новая зеландия');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('новая зеландия');
    });

    it('триггер ищется как подстрока: текст до него игнорируется', () => {
        const parsed = weather.parse('ну погода москва');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('москва');
    });

    it('триггера нет — разбор идёт по всему тексту (совпадение по payload/regex)', () => {
        const parsed = weather.parse('москва 2 --hourly');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.city).toBe('москва');
        expect(parsed.args.days).toBe(2);
    });

    it('отрицательное число — не флаг', () => {
        const climate = defineCommand({
            name: 'climate',
            slots: ['климат'],
            args: [{ kind: 'number', name: 'offset', required: true }],
        });
        const parsed = climate.parse('климат -5');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args.offset).toBe(-5);
    });

    it('команда без аргументов — пустые args и отсутствие текста-аргумента', () => {
        const start = defineCommand({ name: 'start', slots: ['старт'] });
        const parsed = start.parse('старт');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.args).toEqual({});
        expect(parsed.tokens).toEqual([]);
    });

    it('второй слот (алиас) тоже отрезается от аргументов', () => {
        const parsed = weather.parse('weather london 5');
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.tokens).toEqual(['london', '5']);
        expect(parsed.args.city).toBe('london');
        expect(parsed.args.days).toBe(5);
    });
});

describe('defineCommand: ошибки разбора', () => {
    it('не хватает обязательного аргумента — ошибка с подсказкой использования', () => {
        const parsed = weather.parse('погода');
        expect(parsed.ok).toBe(false);
        if (parsed.ok) {
            return;
        }
        expect(parsed.code).toBe('missing_required');
        expect(parsed.argName).toBe('city');
        expect(parsed.error).toContain('city');
        expect(parsed.error).toContain('Использование:');
    });

    it('нечисловой ввод в числовой аргумент — ошибка с токеном', () => {
        const parsed = weather.parse('погода москва abc');
        expect(parsed.ok).toBe(false);
        if (parsed.ok) {
            return;
        }
        expect(parsed.code).toBe('bad_number');
        expect(parsed.argName).toBe('days');
        expect(parsed.token).toBe('abc');
        expect(parsed.error).toContain('abc');
    });

    it('неизвестный флаг — ошибка с именем флага', () => {
        const parsed = weather.parse('погода москва --weekly');
        expect(parsed.ok).toBe(false);
        if (parsed.ok) {
            return;
        }
        expect(parsed.code).toBe('unknown_token');
        expect(parsed.token).toBe('--weekly');
    });

    it.each([{ args: [] }, { args: ['город'] }, { args: ['город', 'день'] }])(
        'лишний позиционный аргумент сообщает лимит при схеме $args',
        ({ args }) => {
            const command = defineCommand({
                name: 'weather',
                slots: ['погода'],
                args: args.map((name) => ({ kind: 'string', name })),
            });
            expect(command.parse(['погода', ...args, 'лишний'].join(' '))).toMatchObject({
                ok: false,
                code: 'unknown_token',
                token: 'лишний',
                error: expect.stringContaining(`(максимум ${args.length})`),
            });
        },
    );
});

describe('defineCommand: справка', () => {
    it('help содержит использование, обязательные и необязательные аргументы', () => {
        const help = weather.help();
        expect(help).toContain('weather погода <city> [days] [--hourly]');
        expect(help).toContain('Прогноз погоды');
        expect(help).toContain('city (строка, обязательно) — Город');
        expect(help).toContain('days (число, по умолчанию 3) — Дней');
        expect(help).toContain('--hourly (флаг) — Почасовой прогноз');
    });

    it('help команды без описания и аргументов — только строка использования', () => {
        const start = defineCommand({ name: 'start', slots: ['старт'] });
        expect(start.help()).toBe('Использование: start старт');
    });

    it('ошибка разбора может быть отправлена как справка', () => {
        const parsed = weather.parse('погода');
        if (parsed.ok) {
            throw new Error('разбор должен завершиться ошибкой');
        }
        expect(parsed.error).toContain('Использование:');
    });
});

describe('defineCommand: поиск команд не меняется', () => {
    it('схемы не влияют на поиск: победитель как у обычных команд (дифференциально)', () => {
        const run = (withSchema: boolean): string | null => {
            const warn = jest.fn();
            const bot = new Bot();
            bot.setLogger({ error: jest.fn(), warn });
            bot.initBotController(BaseBotController);
            const slotsShort = withSchema
                ? defineCommand({ name: 'short', slots: ['погода'] }).slots
                : ['погода'];
            const slotsLong = withSchema
                ? defineCommand({ name: 'long', slots: ['погода москва'] }).slots
                : ['погода москва'];
            bot.addCommand('short', [...slotsShort], (_, ctx) => {
                ctx.text = 'short';
            });
            bot.addCommand('long', [...slotsLong], (_, ctx) => {
                ctx.text = 'long';
            });
            const controller = new BaseBotController(bot.getAppContext());
            controller.userCommand = 'погода москва';
            controller.run();
            return controller.text;
        };
        // Реестр знает только слоты; наличие схемы не меняет победителя
        // (точный более длинный слот побеждает короткий — существующее правило).
        expect(run(true)).toBe(run(false));
        expect(run(true)).toBe('long');
    });

    it('схемная команда разбирает аргументы внутри обработчика', () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        bot.initBotController(BaseBotController);
        bot.addCommand('weather', [...weather.slots], (_, ctx) => {
            const parsed = weather.parse(ctx.userCommand ?? '');
            if (!parsed.ok) {
                ctx.text = parsed.error;
                return;
            }
            ctx.text = `${String(parsed.args.city)} ${String(parsed.args.days)} ${String(parsed.args.hourly)}`;
        });

        const controller = new BaseBotController(bot.getAppContext());
        controller.userCommand = 'погода казань 9 --hourly';
        controller.run();
        expect(controller.text).toBe('казань 9 true');
    });
});
