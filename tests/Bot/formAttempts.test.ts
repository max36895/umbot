import { BaseBotController, Bot, BotController } from '../../src';

/**
 * Предел попыток ввода maxAttempts и ветка отказа onExhausted.
 * Граница N без off-by-one, сброс счётчика при переходе/пропуске/«назад»,
 * старые формы без лимита сохраняют неограниченный повтор.
 */
describe('Bot.addForm: предел попыток ввода', () => {
    function makeBot(): Bot {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        return bot;
    }

    function makeCtx(bot: Bot): BotController {
        return new BaseBotController(bot.getAppContext());
    }

    /** Отвечает на текущий шаг формы и ждёт обработки. */
    async function answer(bot: Bot, ctrl: BotController, text: string): Promise<void> {
        const stepName = ctrl.thisIntentName as string;
        const step = bot.getAppContext().command.steps.get(stepName)!;
        ctrl.userCommand = text;
        ctrl.text = '';
        const result = step.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }
    }

    it('валидный ответ сбрасывает попытки при повторе того же поля', async () => {
        const bot = makeBot();
        bot.addForm('loop', {
            maxAttempts: 2,
            fields: [
                {
                    name: 'a',
                    prompt: 'A?',
                    validate: (v): boolean => v === 'ok',
                    next: (): string => 'a',
                },
            ],
            onComplete: jest.fn(),
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_loop_0';
        for (const text of ['bad', 'ok', 'bad']) {
            await answer(bot, ctrl, text);
        }
        expect(ctrl.thisIntentName).toBe('__form_loop_0');
        await answer(bot, ctrl, 'bad');
        expect(ctrl.thisIntentName).toBeNull();
    });

    it('maxAttempts: граница N без off-by-one, исчерпание завершает форму', async () => {
        const bot = makeBot();
        let completed = false;
        bot.addForm('code', {
            fields: [
                {
                    name: 'pin',
                    prompt: 'Код из письма?',
                    validate: (v): boolean | string => v === '1234' || 'Неверный код',
                    maxAttempts: 2,
                },
            ],
            onComplete: () => {
                completed = true;
            },
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_code_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_code'] = {};

        // Первая неверная попытка: вопрос повторяется.
        await answer(bot, ctrl, '0000');
        expect(ctrl.text).toBe('Неверный код\nКод из письма?');
        expect(ctrl.thisIntentName).toBe('__form_code_0');
        expect(completed).toBe(false);

        // Вторая неверная: лимит исчерпан — ветка отказа, а не повтор.
        await answer(bot, ctrl, '1111');
        expect(ctrl.text).toBe('Превышен лимит попыток ввода. Форма завершена.');
        expect(ctrl.thisIntentName).toBeNull();
        expect(completed).toBe(false);
        expect((ctrl.userData as Record<string, unknown>).__formdata_code).toBeNull();
    });

    it('валидный ответ на последней разрешённой попытке принимается', async () => {
        const bot = makeBot();
        let answers: Record<string, unknown> | null = null;
        bot.addForm('code-ok', {
            fields: [
                {
                    name: 'pin',
                    prompt: 'Код?',
                    validate: (v): boolean | string => v === '1234' || 'Неверный код',
                    maxAttempts: 2,
                },
            ],
            onComplete: (_, collected) => {
                answers = collected;
            },
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_code-ok_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_code-ok'] = {};

        await answer(bot, ctrl, '0000');
        await answer(bot, ctrl, '1234');

        expect(answers).toEqual({ pin: '1234' });
        expect(ctrl.thisIntentName).toBeNull();
    });

    it('maxAttempts: 1 — исчерпание с первой же неверной попытки', async () => {
        const bot = makeBot();
        bot.addForm('strict', {
            fields: [
                {
                    name: 'age',
                    prompt: 'Возраст?',
                    validate: (v): boolean => v === '18',
                    maxAttempts: 1,
                },
            ],
            onComplete: () => {},
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_strict_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_strict'] = {};

        await answer(bot, ctrl, '20');
        expect(ctrl.text).toBe('Превышен лимит попыток ввода. Форма завершена.');
        expect(ctrl.thisIntentName).toBeNull();
    });

    it('onExhausted получает снимок ответов и решает, что ответить', async () => {
        const bot = makeBot();
        let escalated: Record<string, unknown> | null = null;
        bot.addForm('support', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                {
                    name: 'ticket',
                    prompt: 'Номер обращения?',
                    validate: (v): boolean | string => v === '42' || 'Нет такого номера',
                    maxAttempts: 1,
                },
            ],
            onComplete: () => {},
            onExhausted: (ctx, partial) => {
                escalated = { ...partial };
                ctx.text = 'Передаём оператору.';
            },
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_support_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_support'] = {};

        await answer(bot, ctrl, 'Иван'); // поле name — переход на ticket
        await answer(bot, ctrl, '40'); // исчерпание ticket

        expect(escalated).toEqual({ name: 'Иван' });
        expect(ctrl.text).toBe('Передаём оператору.');
        expect(ctrl.thisIntentName).toBeNull();
        expect((ctrl.userData as Record<string, unknown>).__formdata_support).toBeNull();
    });

    it('поле перекрывает maxAttempts формы; onExhaustedText заменяет стандартный текст', async () => {
        const bot = makeBot();
        bot.addForm('mixed', {
            fields: [
                { name: 'a', prompt: 'A?', validate: (v): boolean => v === 'a', maxAttempts: 1 },
                { name: 'b', prompt: 'B?', validate: (v): boolean => v === 'b' },
            ],
            onComplete: () => {},
            maxAttempts: 3,
            onExhaustedText: 'Слишком много ошибок.',
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_mixed_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_mixed'] = {};

        // Поле a: лимит 1 из поля, не 3 из формы.
        await answer(bot, ctrl, 'x');
        expect(ctrl.text).toBe('Слишком много ошибок.');
    });

    it('счётчик сбрасывается при переходе на следующее поле', async () => {
        const bot = makeBot();
        bot.addForm('reset-next', {
            fields: [
                { name: 'a', prompt: 'A?', validate: (v): boolean => v === 'a', maxAttempts: 2 },
                { name: 'b', prompt: 'B?', validate: (v): boolean => v === 'b', maxAttempts: 2 },
            ],
            onComplete: () => {},
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_reset-next_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_reset-next'] = {};

        await answer(bot, ctrl, 'x'); // попытка 1 из 2 на поле a
        await answer(bot, ctrl, 'a'); // успех — переход на b

        const meta = (ctrl.userData as Record<string, unknown>)['__formmeta_reset-next'] as Record<
            string,
            unknown
        >;
        expect(meta.__attempts).toBe(0);
    });

    it('пропуск optional-поля не тратит попытки и сбрасывает счётчик', async () => {
        const bot = makeBot();
        bot.addForm('skip-reset', {
            fields: [
                // Поле a — optional: неверный ответ тратит попытку, «Пропустить» — нет.
                {
                    name: 'a',
                    prompt: 'A?',
                    validate: (v): boolean => v === 'a',
                    maxAttempts: 2,
                    optional: true,
                },
                { name: 'b', prompt: 'B?', optional: true },
            ],
            onComplete: () => {},
            skipText: 'Пропустить',
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_skip-reset_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_skip-reset'] = {};

        await answer(bot, ctrl, 'x'); // попытка 1 из 2
        await answer(bot, ctrl, 'Пропустить'); // пропуск a → поле b

        const meta = (ctrl.userData as Record<string, unknown>)['__formmeta_skip-reset'] as Record<
            string,
            unknown
        >;
        expect(meta.__attempts).toBe(0);
        expect(ctrl.thisIntentName).toBe('__form_skip-reset_1');
    });

    it('«Назад» редактирует поле заново со свежим счётчиком попыток', async () => {
        const bot = makeBot();
        bot.addForm('back-reset', {
            fields: [
                { name: 'a', prompt: 'A?', validate: (v): boolean => v === 'a', maxAttempts: 2 },
                { name: 'b', prompt: 'B?', validate: (v): boolean => v === 'b', maxAttempts: 2 },
            ],
            onComplete: () => {},
            back: { command: 'назад' },
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_back-reset_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_back-reset'] = {};

        await answer(bot, ctrl, 'x'); // попытка 1 на a
        await answer(bot, ctrl, 'a'); // успех → b
        await answer(bot, ctrl, 'x'); // попытка 1 на b
        await answer(bot, ctrl, 'назад'); // возврат на a — счётчик обнулён
        expect(ctrl.thisIntentName).toBe('__form_back-reset_0');

        await answer(bot, ctrl, 'x'); // попытка 1 на a, а не исчерпание со счётом 3
        expect(ctrl.text).toBe('A?');
        expect(ctrl.thisIntentName).toBe('__form_back-reset_0');
    });

    it('onExhausted может перезапустить форму заново', async () => {
        const bot = makeBot();
        let started = 0;
        bot.addForm('reboot', {
            fields: [
                {
                    name: 'pin',
                    prompt: 'Код?',
                    validate: (v): boolean | string => v === '1234' || 'Неверный код',
                    maxAttempts: 1,
                },
            ],
            onComplete: () => {},
            onExhausted: (ctx) => {
                ctx.text = 'Не вышло — попробуем с начала.';
                bot.startForm(ctx, 'reboot');
                started++;
            },
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_reboot_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_reboot'] = {};

        // Исчерпание → ветка отказа перезапускает форму: вопрос задан заново,
        // состояние чистое, следующая попытка считается с нуля.
        await answer(bot, ctrl, '0000');
        expect(started).toBe(1);
        expect(ctrl.thisIntentName).toBe('__form_reboot_0');
        expect(ctrl.text).toBe('Код?');

        await answer(bot, ctrl, '1234');
        expect(ctrl.thisIntentName).toBeNull();
    });

    it('форма без maxAttempts сохраняет прежний неограниченный повтор', async () => {
        const bot = makeBot();
        let completed = false;
        bot.addForm('unlimited', {
            fields: [{ name: 'code', prompt: 'Код?', validate: (v): boolean => v === 'ok' }],
            onComplete: () => {
                completed = true;
            },
        });
        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_unlimited_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_unlimited'] = {};

        for (let i = 0; i < 5; i++) {
            await answer(bot, ctrl, 'nope');
            expect(ctrl.text).toBe('Код?');
            expect(ctrl.thisIntentName).toBe('__form_unlimited_0');
        }

        await answer(bot, ctrl, 'ok');
        expect(completed).toBe(true);
    });

    it('неверное maxAttempts не ограничивает попытки и предупреждает в логе', async () => {
        const warns: string[] = [];
        const bot = new Bot();
        bot.setLogger({
            log: () => {},
            error: () => {},
            warn: (message) => warns.push(String(message)),
        });
        bot.addForm('bad-limit', {
            fields: [
                { name: 'a', prompt: 'A?', validate: (v): boolean => v === 'a', maxAttempts: 0 },
                { name: 'b', prompt: 'B?', validate: (v): boolean => v === 'b' },
            ],
            onComplete: () => {},
            maxAttempts: 1.5,
        });
        const warnLines = warns.join('\n');
        expect(warnLines).toContain('maxAttempts=0');
        expect(warnLines).toContain('maxAttempts=1.5');

        const ctrl = makeCtx(bot);
        ctrl.thisIntentName = '__form_bad-limit_0';
        (ctrl.userData as Record<string, unknown>)['__formdata_bad-limit'] = {};
        // Поле a: лимит формы невалиден, поле — тоже: попытки не ограничены.
        for (let i = 0; i < 3; i++) {
            await answer(bot, ctrl, 'x');
            expect(ctrl.thisIntentName).toBe('__form_bad-limit_0');
        }
        // Поле b: после перехода на валидный ответ.
        await answer(bot, ctrl, 'a');
        expect(ctrl.thisIntentName).toBe('__form_bad-limit_1');
    });
});
