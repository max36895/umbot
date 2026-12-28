import {
    BaseBotController,
    Bot,
    BotController,
    type TFormParseResult,
    type TFormValidatorName,
} from '../../src';

/**
 * Тесты для addForm — многошаговой формы, добавленной в Bot.
 * Тестируем логику напрямую через step-handler'ы (изолируем от webhook),
 * чтобы покрыть: регистрацию шагов, переход между полями, валидацию с повторным prompt,
 * команду отмены и успешное завершение.
 */
describe('Bot.addForm', () => {
    function makeBot(): Bot {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        return bot;
    }

    function makeCtx(bot: Bot): BotController {
        return new BaseBotController(bot.getAppContext());
    }

    it('регистрируется по одному шагу на каждое поле формы', () => {
        const bot = makeBot();
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'email', prompt: 'Email?' },
                { name: 'age', prompt: 'Возраст?' },
            ],
            onComplete: () => {},
        });

        const steps = bot.getAppContext().command.steps;
        expect(steps.has('__form_signup_0')).toBe(true);
        expect(steps.has('__form_signup_1')).toBe(true);
        expect(steps.has('__form_signup_2')).toBe(true);
        expect(steps.has('__form_signup_3')).toBe(false);
    });

    it('проходит полный цикл: step0 → step1 → onComplete', async () => {
        const bot = makeBot();
        let completed: Record<string, string> | null = null;

        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                {
                    name: 'email',
                    prompt: 'Email?',
                    validate: (v): string | boolean => /\S+@\S+/.test(v) || 'Некорректный email',
                },
            ],
            onComplete: (ctx, answers) => {
                completed = answers;
                ctx.text = `Готово, ${answers.name}!`;
            },
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);

        // Шаг 0: пользователь отвечает "Иван"
        ctrl.userCommand = 'Иван';
        const step0 = steps.get('__form_signup_0')!;
        let result = step0.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(ctrl.text).toBe('Email?');
        expect(ctrl.thisIntentName).toBe('__form_signup_1');
        expect((ctrl.userData as Record<string, unknown>).__formdata_signup).toEqual({
            name: 'Иван',
        });

        // Шаг 1: невалидный email → ошибка+повтор
        ctrl.userCommand = 'not-an-email';
        ctrl.text = '';
        const step1 = steps.get('__form_signup_1')!;
        result = step1.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(ctrl.text).toBe('Некорректный email\nEmail?');
        expect(ctrl.thisIntentName).toBe('__form_signup_1');
        expect(completed).toBeNull();

        // Шаг 1: валидный email → onComplete
        ctrl.userCommand = 'ivan@test.ru';
        ctrl.text = '';
        result = step1.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(ctrl.text).toBe('Готово, Иван!');
        expect(ctrl.thisIntentName).toBeNull();
        expect(completed).toEqual({ name: 'Иван', email: 'ivan@test.ru' });
        expect((ctrl.userData as Record<string, unknown>).__formdata_signup).toBeNull();
    });

    it('команда отмены очищает состояние и не вызывает onComplete', async () => {
        const bot = makeBot();
        let completedCalled = false;

        bot.addForm('feedback', {
            fields: [{ name: 'text', prompt: 'Что скажете?' }],
            onComplete: () => {
                completedCalled = true;
            },
            cancelCommands: ['отмена', 'стоп'],
            cancelText: 'Прерываю форму.',
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);
        ctrl.userCommand = 'отмена';
        ctrl.thisIntentName = '__form_feedback_0';
        (ctrl.userData as Record<string, unknown>).__formdata_feedback = { text: 'partial' };

        const result = steps.get('__form_feedback_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(ctrl.text).toBe('Прерываю форму.');
        expect(ctrl.thisIntentName).toBeNull();
        expect(completedCalled).toBe(false);
        expect((ctrl.userData as Record<string, unknown>).__formdata_feedback).toBeNull();
    });

    it('prompt-функция вызывается при переходе к следующему полю и получает контекст', async () => {
        const bot = makeBot();
        const promptCalls: Array<{ room: unknown }> = [];

        bot.addForm('dyn', {
            fields: [
                { name: 'kind', prompt: 'Что заказать?' },
                {
                    name: 'color',
                    prompt: (_ctx, context): string => {
                        promptCalls.push({ room: (context as Record<string, unknown>).roomId });
                        return `Цвет для заказа в комнате ${String((context as Record<string, unknown>).roomId)}?`;
                    },
                },
            ],
            onComplete: () => {},
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);
        expect(bot.startForm(ctrl, 'dyn', { roomId: 'K7' })).toBe(true);
        expect(ctrl.text).toBe('Что заказать?');

        ctrl.oldIntentName = ctrl.thisIntentName;
        ctrl.userCommand = 'чай';
        ctrl.originalUserCommand = 'чай';
        ctrl.text = '';
        const result = steps.get('__form_dyn_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(promptCalls).toEqual([{ room: 'K7' }]);
        expect(ctrl.text).toBe('Цвет для заказа в комнате K7?');
        expect(ctrl.thisIntentName).toBe('__form_dyn_1');
    });

    it('validate, возвращающий `false` (без текста), просто повторяет prompt', async () => {
        const bot = makeBot();

        bot.addForm('simple', {
            fields: [
                {
                    name: 'answer',
                    prompt: 'Введите "да"',
                    validate: (v): boolean => v.trim().toLowerCase() === 'да',
                },
            ],
            onComplete: (ctx) => {
                ctx.text = 'Окей';
            },
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);
        ctrl.userCommand = 'нет';

        const result = steps.get('__form_simple_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(ctrl.text).toBe('Введите "да"');
        expect(ctrl.thisIntentName).toBe('__form_simple_0');
    });

    it('команда отмены работает независимо от регистра', async () => {
        const bot = makeBot();

        bot.addForm('reg', {
            fields: [{ name: 'x', prompt: 'X?' }],
            onComplete: () => {},
            cancelCommands: ['stop'],
            cancelText: 'Canceled',
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);
        ctrl.userCommand = 'STOP'; // верхний регистр

        const result = steps.get('__form_reg_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        expect(ctrl.text).toBe('Canceled');
        expect(ctrl.thisIntentName).toBeNull();
    });

    it('поддерживает async validate — ожидание Promise', async () => {
        const bot = makeBot();
        let completed: Record<string, string> | null = null;

        bot.addForm('asyncform', {
            fields: [
                {
                    name: 'email',
                    prompt: 'Email?',
                    // Симулируем асинхронную проверку (например, БД)
                    validate: async (v): Promise<string | boolean> => {
                        await new Promise((r) => setTimeout(r, 1));
                        return v.includes('@') || 'Нужен @';
                    },
                },
            ],
            onComplete: (ctx, answers) => {
                completed = answers;
                ctx.text = 'AsyncDone';
            },
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);
        ctrl.userCommand = 'invalid';

        // Invalid (асинхронный валидатор вернёт строку с ошибкой)
        let result = steps.get('__form_asyncform_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }
        expect(ctrl.text).toBe('Нужен @\nEmail?');
        expect(ctrl.thisIntentName).toBe('__form_asyncform_0');
        expect(completed).toBeNull();

        // Valid (асинхронный валидатор вернёт true)
        ctrl.userCommand = 'user@test.ru';
        ctrl.text = '';
        result = steps.get('__form_asyncform_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }
        expect(ctrl.text).toBe('AsyncDone');
        expect(ctrl.thisIntentName).toBeNull();
        expect(completed).toEqual({ email: 'user@test.ru' });
    });

    it('дожидается асинхронного onComplete до формирования ответа', async () => {
        const bot = makeBot();
        let completed = false;

        bot.addForm('asyncdone', {
            fields: [{ name: 'email', prompt: 'Email?' }],
            onComplete: async (ctx, answers) => {
                // Имитируем асинхронную работу (например, запись в БД)
                await new Promise((r) => setTimeout(r, 5));
                completed = true;
                ctx.text = `Сохранено: ${answers.email}`;
            },
        });

        const steps = bot.getAppContext().command.steps;
        const ctrl = makeCtx(bot);
        ctrl.userCommand = 'user@test.ru';

        const result = steps.get('__form_asyncdone_0')!.cb(ctrl);
        if (result instanceof Promise) {
            await result;
        }

        // onComplete завершился до возврата из шага — текст выставлен
        expect(completed).toBe(true);
        expect(ctrl.text).toBe('Сохранено: user@test.ru');
        expect(ctrl.thisIntentName).toBeNull();
    });

    describe('removeForm', () => {
        it('удаляет все шаги формы', () => {
            const bot = makeBot();
            bot.addForm('myform', {
                fields: [
                    { name: 'a', prompt: 'A?' },
                    { name: 'b', prompt: 'B?' },
                ],
                onComplete: () => {},
            });

            let steps = bot.getAppContext().command.steps;
            expect(steps.has('__form_myform_0')).toBe(true);
            expect(steps.has('__form_myform_1')).toBe(true);
            expect(steps.has('__form_myform_2')).toBe(false);

            bot.removeForm('myform');

            steps = bot.getAppContext().command.steps;
            expect(steps.has('__form_myform_0')).toBe(false);
            expect(steps.has('__form_myform_1')).toBe(false);
        });

        it('не трогает шаги другой формы с похожим именем (prefix collision)', () => {
            const bot = makeBot();
            bot.addForm('user', {
                fields: [{ name: 'x', prompt: 'X?' }],
                onComplete: () => {},
            });
            bot.addForm('user_extra', {
                fields: [{ name: 'y', prompt: 'Y?' }],
                onComplete: () => {},
            });

            // Удаляем первую форму — вторая с похожим префиксом имени должна остаться.
            bot.removeForm('user');

            const steps = bot.getAppContext().command.steps;
            expect(steps.has('__form_user_0')).toBe(false);
            expect(steps.has('__form_user_extra_0')).toBe(true);
        });

        it('не ломает другие шаги, не связанные с формой', () => {
            const bot = makeBot();
            bot.addStep('custom_step', () => {});
            bot.addForm('myform', {
                fields: [{ name: 'x', prompt: 'X?' }],
                onComplete: () => {},
            });

            bot.removeForm('myform');

            const steps = bot.getAppContext().command.steps;
            expect(steps.has('custom_step')).toBe(true);
            expect(steps.has('__form_myform_0')).toBe(false);
        });

        it('removeForm на несуществующую форму ничего не ломает', () => {
            const bot = makeBot();
            bot.addForm('exists', {
                fields: [{ name: 'x', prompt: 'X?' }],
                onComplete: () => {},
            });

            // Не должно кидать исключений
            expect(() => bot.removeForm('not_exists')).not.toThrow();

            const steps = bot.getAppContext().command.steps;
            expect(steps.has('__form_exists_0')).toBe(true); // первая форма осталась
        });
    });
});

describe('Bot.startForm и расширенные поля формы', () => {
    function makeBot(): Bot {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        return bot;
    }

    /** Ответ пользователя на текущий шаг формы (как следующий запрос). */
    async function reply(bot: Bot, ctx: BotController, text: string): Promise<unknown> {
        const step = bot.getAppContext().command.steps.get(ctx.thisIntentName as string);
        ctx.oldIntentName = ctx.thisIntentName;
        ctx.userCommand = text.toLowerCase();
        ctx.originalUserCommand = text;
        ctx.text = '';
        ctx.buttons.clear();
        return step?.cb(ctx);
    }

    const titles = (ctx: BotController): string[] => ctx.buttons.buttons.map((b) => b.title ?? '');

    it('startForm задаёт первый вопрос, контекст доступен в prompt и onComplete', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('join', {
            fields: [
                {
                    name: 'name',
                    prompt: (_ctx, context): string => `Комната ${String(context.roomId)}. Имя?`,
                },
            ],
            onComplete: (ctx, answers, context) => {
                completed = { answers, context };
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        expect(bot.startForm(ctx, 'join', { roomId: 'K7' })).toBe(true);
        expect(ctx.text).toBe('Комната K7. Имя?');
        expect(ctx.thisIntentName).toBe('__form_join_0');

        await reply(bot, ctx, 'Анна');
        expect(completed).toEqual({ answers: { name: 'Анна' }, context: { roomId: 'K7' } });
        const data = ctx.userData as Record<string, unknown>;
        expect(data.__formdata_join).toBeNull();
        expect(data.__formctx_join).toBeNull();
        expect(data.__formmeta_join).toBeNull();
        expect(ctx.thisIntentName).toBeNull();
    });

    it('служебные history и __attempts не попадают в пользовательский контекст формы', async () => {
        const bot = makeBot();
        const seenContexts: Array<Record<string, unknown>> = [];
        bot.addForm('clean', {
            fields: [
                {
                    name: 'a',
                    prompt: (_ctx, context): string => {
                        seenContexts.push(context);
                        return 'A?';
                    },
                },
                {
                    name: 'b',
                    prompt: (_ctx, context): string => {
                        seenContexts.push(context);
                        return 'B?';
                    },
                },
            ],
            onComplete: (_ctx, _answers, context) => {
                seenContexts.push(context as Record<string, unknown>);
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        const userContext = { roomId: 'K7', history: [9, 8], __attempts: 'user' };
        expect(bot.startForm(ctx, 'clean', userContext)).toBe(true);
        await reply(bot, ctx, 'x');
        await reply(bot, ctx, 'y');

        expect(seenContexts).toHaveLength(3);
        for (const context of seenContexts) {
            expect(context).toBe(userContext);
            expect(context).toEqual(userContext);
            expect(context.history).toEqual([9, 8]);
            expect(context.__attempts).toBe('user');
        }
        const data = ctx.userData as Record<string, unknown>;
        expect(data.__formctx_clean).toBeNull();
        expect(data.__formmeta_clean).toBeNull();
    });

    it('startForm неизвестной формы — false', () => {
        const bot = makeBot();
        expect(bot.startForm(new BaseBotController(bot.getAppContext()), 'nope')).toBe(false);
    });

    it('options: кнопки вариантов, ответ без учёта регистра, неверный вариант — повтор', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('slot', {
            fields: [{ name: 'time', prompt: 'Когда?', options: ['Утро', 'Вечер'] }],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');
        expect(titles(ctx)).toEqual(['Утро', 'Вечер']);

        await reply(bot, ctx, 'ночь');
        expect(ctx.text).toBe('Выберите один из вариантов.\nКогда?');
        expect(titles(ctx)).toEqual(['Утро', 'Вечер']);
        expect(ctx.thisIntentName).toBe('__form_slot_0');

        await reply(bot, ctx, 'вечер');
        expect(completed).toEqual({ time: 'Вечер' });
    });

    it('options: вариант со знаками препинания совпадает по исходной реплике', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('slot2', {
            fields: [{ name: 'time', prompt: 'Когда?', options: ['Утро, рано', 'Вечер'] }],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot2');
        // Как у Алисы: command без знаков препинания, original_utterance — с ними.
        ctx.oldIntentName = ctx.thisIntentName;
        ctx.userCommand = 'утро рано';
        ctx.originalUserCommand = 'Утро, рано';
        await bot
            .getAppContext()
            .command.steps.get(ctx.thisIntentName as string)
            ?.cb(ctx);
        expect(completed).toEqual({ time: 'Утро, рано' });
    });

    it('options: учитывает замену кнопки и сохраняет первое подходящее написание', async () => {
        const bot = makeBot();
        const options = ['Другой', 'Да'];
        const done = jest.fn();
        bot.addForm('choice', {
            fields: [{ name: 'answer', prompt: 'Ответ?', options }],
            onComplete: (_ctx, values) => {
                done(values);
            },
        });
        options[0] = 'ДА!';
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'choice');
        ctx.userCommand = '  ДА ';
        ctx.originalUserCommand = 'Да!';
        await bot.getAppContext().command.steps.get('__form_choice_0')!.cb(ctx);
        expect(done).toHaveBeenCalledWith({ answer: 'ДА!' });
    });

    it('optional: кнопка «Пропустить», пропущенного поля нет в ответах', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('profile', {
            fields: [
                { name: 'phone', prompt: 'Телефон?', optional: true },
                { name: 'name', prompt: 'Имя?' },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'profile');
        expect(titles(ctx)).toEqual(['Пропустить']);
        await reply(bot, ctx, 'Пропустить');
        expect(ctx.text).toBe('Имя?');
        await reply(bot, ctx, 'Олег');
        expect(completed).toEqual({ name: 'Олег' });
    });

    it('next: Переход в следующую ветку в зависимости от ответа пользователя', async () => {
        const bot = makeBot();
        // Ответы onComplete здесь не проверяются: тест про выбор ветки next
        let _completed: unknown = null;
        bot.addForm('slot', {
            fields: [
                {
                    name: 'time',
                    prompt: 'Когда?',
                    next: (answer): string => {
                        return answer === 'сегодня' ? 'today' : 'date';
                    },
                },
                { name: 'date', prompt: 'не ок' },
                { name: 'today', prompt: 'ок' },
            ],
            onComplete: (_ctx, answers) => {
                _completed = answers;
            },
        });
        let ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');

        await reply(bot, ctx, 'сегодня');
        expect(ctx.text).toBe('ок');

        bot.removeForm('slot');
        bot.addForm('slot', {
            fields: [
                {
                    name: 'time',
                    prompt: 'Когда?',
                    next: (answer): string => {
                        return answer === 'сегодня' ? 'today' : 'date';
                    },
                },
                { name: 'date', prompt: 'ок' },
                { name: 'today', prompt: 'не ок' },
            ],
            onComplete: (_ctx, answers) => {
                _completed = answers;
            },
        });
        ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');

        await reply(bot, ctx, 'завтра');
        expect(ctx.text).toBe('ок');

        bot.removeForm('slot');
        bot.addForm('slot', {
            fields: [
                {
                    name: 'time',
                    prompt: 'Когда?',
                    next: 'today',
                },
                { name: 'date', prompt: 'не ок' },
                { name: 'today', prompt: 'ок' },
            ],
            onComplete: (_ctx, answers) => {
                _completed = answers;
            },
        });
        ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');

        await reply(bot, ctx, 'сегодня');
        expect(ctx.text).toBe('ок');
    });

    it('next: имена формы и поля с подчёркиваниями не путают переход между формами', async () => {
        const bot = makeBot();
        // Имена дают одинаковую склейку «форма_поле»: «user_data» + «name»
        // и «user» + «data_name». Индекс полей не должен смешиваться.
        bot.addForm('user_data', {
            fields: [
                { name: 'first', prompt: 'Первый?', next: 'name' },
                { name: 'name', prompt: 'Имя?' },
            ],
            onComplete: () => {},
        });
        bot.addForm('user', {
            fields: [{ name: 'data_name', prompt: 'Имя данных?' }],
            onComplete: () => {},
        });

        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'user_data');
        await reply(bot, ctx, 'значение');

        // Переход внутри user_data — на её поле «name», а не в чужую форму.
        expect(ctx.thisIntentName).toBe('__form_user_data_1');
        expect(ctx.text).toBe('Имя?');
    });

    it('next: несуществующее имя поля — предупреждение в лог и переход к следующему по порядку', async () => {
        const bot = new Bot();
        const logError = jest.fn();
        bot.setLogger({ log: () => {}, error: logError, warn: () => {} });
        let completed: unknown = null;
        bot.addForm('slot', {
            fields: [
                { name: 'time', prompt: 'Когда?', next: 'missing' },
                { name: 'date', prompt: 'Когда именно?' },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        // Ошибка конфигурации обнаруживается при регистрации формы
        expect(logError.mock.calls[0]?.[0]).toContain('несуществующее поле "missing"');

        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');
        await reply(bot, ctx, 'завтра');
        // Форма не зависает: переход на следующее поле по порядку
        expect(ctx.text).toBe('Когда именно?');
        await reply(bot, ctx, 'сегодня');
        expect(completed).toEqual({ time: 'завтра', date: 'сегодня' });
    });

    it('next: пустая строка от функции — переход к следующему полю по порядку', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('slot', {
            fields: [
                { name: 'first', prompt: 'Первый?', next: (): string => '' },
                { name: 'second', prompt: 'Второй?' },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');
        await reply(bot, ctx, 'раз');
        expect(ctx.text).toBe('Второй?');
        await reply(bot, ctx, 'два');
        expect(completed).toEqual({ first: 'раз', second: 'два' });
    });

    it('next: в ответы попадают только поля пройденной ветки', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('branch', {
            fields: [
                { name: 'mood', prompt: 'Настроение?', options: ['Да', 'Нет'], next: 'final' },
                { name: 'skipped', prompt: 'не спрашиваем' },
                { name: 'final', prompt: 'Почему?' },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'branch');
        await reply(bot, ctx, 'Да');
        expect(ctx.text).toBe('Почему?');
        await reply(bot, ctx, 'солнце');
        expect(completed).toEqual({ mood: 'Да', final: 'солнце' });
    });

    it('validate и parse по имени встроенного валидатора: email', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('contact', {
            fields: [
                {
                    name: 'email',
                    prompt: 'Email?',
                    validate: 'email',
                    parse: 'email',
                },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'contact');

        await reply(bot, ctx, 'позвони мне');
        expect(ctx.text).toBe('Похоже, в адресе опечатка. Пример: name@example.com\nEmail?');

        await reply(bot, ctx, 'ivan@test.ru');
        expect(completed).toEqual({ email: 'ivan@test.ru' });
    });

    it('validate и parse по имени встроенного валидатора: number', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('booking', {
            fields: [
                { name: 'guests', prompt: 'Сколько гостей?', validate: 'number', parse: 'number' },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'booking');

        await reply(bot, ctx, 'abc');
        expect(ctx.text).toBe('Введите число, например 12\nСколько гостей?');

        await reply(bot, ctx, '12');
        expect(completed).toEqual({ guests: 12 });
    });

    it('validate и parse по неизвестному имени — предупреждение в лог, ответ принимается', async () => {
        const bot = new Bot();
        const logWarn = jest.fn();
        bot.setLogger({ log: () => {}, error: () => {}, warn: logWarn });
        let completed: unknown = null;
        bot.addForm('slot', {
            fields: [
                {
                    name: 'any',
                    prompt: 'Ответ?',
                    // Опечатка в имени правила не должна молча прятать баг конфигурации
                    validate: 'emails' as TFormValidatorName,
                    parse: 'emails' as TFormValidatorName,
                },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');
        // Правило разрешается лениво, при первом ответе на поле
        await reply(bot, ctx, 'что-то');
        expect(logWarn.mock.calls[0]?.[0]).toContain('неизвестное имя правила валидации "emails"');
        // Проверка пропущена, ответ сохранён как есть — но опечатка видна в логе
        expect(completed).toEqual({ any: 'что-то' });
    });

    it('next: null от функции — переход к следующему полю по порядку', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('slot', {
            fields: [
                {
                    name: 'first',
                    prompt: 'Первый?',
                    next: (answer: unknown): string | null => (answer === 'ветка' ? 'third' : null),
                },
                { name: 'second', prompt: 'Второй?' },
                { name: 'third', prompt: 'Третий?' },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'slot');
        await reply(bot, ctx, 'обычный');
        expect(ctx.text).toBe('Второй?');
        await reply(bot, ctx, 'раз');
        await reply(bot, ctx, 'два');
        expect(completed).toEqual({ first: 'обычный', second: 'раз', third: 'два' });
    });

    it('back: возврат к предыдущему полю с подстановкой старого значения', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'city', prompt: 'Город?' },
            ],
            back: { command: 'назад' },
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        // Кнопка «Назад» добавляется к каждому вопросу
        expect(titles(ctx)).toEqual(['Назад']);

        await reply(bot, ctx, 'Иван');
        expect(ctx.text).toBe('Город?');

        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
        expect(ctx.text).toBe('(Текущее значение: Иван)\nИмя?');
        // Ответ первого поля сохранён — его отредактируют, а не введут заново
        expect((ctx.userData as Record<string, unknown>).__formdata_signup).toEqual({
            name: 'Иван',
        });

        await reply(bot, ctx, 'Олег');
        await reply(bot, ctx, 'Москва');
        expect(completed).toEqual({ name: 'Олег', city: 'Москва' });
    });

    it('back: история от прежней конфигурации формы не роняет запрос', async () => {
        const bot = makeBot();
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'city', prompt: 'Город?' },
            ],
            back: { command: 'назад' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        await reply(bot, ctx, 'Иван');
        // У «старого» пользователя история указывает на удалённое поле (индекс 5):
        // форма возвращается к началу вместо TypeError на каждом запросе.
        const data = ctx.userData as Record<string, unknown>;
        // Состояние формы старого формата: history и __attempts лежали в __formctx_.
        delete data.__formmeta_signup;
        data.__formctx_signup = { history: [0, 5] };

        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
        expect(ctx.text).toBe('(Текущее значение: Иван)\nИмя?');
        expect(data.__formctx_signup).toEqual({});
        expect(data.__formmeta_signup).toEqual({ history: [0], __attempts: 0 });
    });

    it('служебное состояние старого формата переносится из __formctx_ в __formmeta_', async () => {
        const bot = makeBot();
        bot.addForm('legacy', {
            fields: [
                { name: 'a', prompt: 'A?' },
                { name: 'b', prompt: 'B?' },
            ],
            back: { command: 'назад' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        ctx.thisIntentName = '__form_legacy_1';
        const data = ctx.userData as Record<string, unknown>;
        data.__formdata_legacy = { a: 'старое' };
        data.__formctx_legacy = {
            roomId: 'K7',
            history: [0, 1],
            __attempts: 2,
        };

        await reply(bot, ctx, 'назад');

        expect(ctx.thisIntentName).toBe('__form_legacy_0');
        expect(ctx.text).toBe('(Текущее значение: старое)\nA?');
        expect(data.__formctx_legacy).toEqual({ roomId: 'K7' });
        expect(data.__formmeta_legacy).toEqual({ history: [0], __attempts: 0 });
    });

    it('back: зависимые ответы после предыдущего поля очищаются при ветвлении', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('branch', {
            fields: [
                {
                    name: 'mood',
                    prompt: 'Настроение?',
                    options: ['Да', 'Нет'],
                    next: 'final',
                },
                { name: 'skipped', prompt: 'не спрашиваем' },
                { name: 'final', prompt: 'Почему?' },
                { name: 'note', prompt: 'Комментарий?' },
            ],
            back: { command: 'назад' },
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'branch');
        await reply(bot, ctx, 'Да'); // next уводит на 'final', поле skipped не спрашивается
        await reply(bot, ctx, 'солнце');
        expect(ctx.text).toBe('Комментарий?');
        expect((ctx.userData as Record<string, unknown>).__formdata_branch).toEqual({
            mood: 'Да',
            final: 'солнце',
        });

        // Два возврата: с note на final, с final на mood (через history фактического пути)
        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_branch_2');
        expect(ctx.text).toBe('(Текущее значение: солнце)\nПочему?');
        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_branch_0');
        // Ответы полей после mood очищены, ответ mood остался для редактирования
        expect((ctx.userData as Record<string, unknown>).__formdata_branch).toEqual({
            mood: 'Да',
        });
        expect(ctx.text).toContain('(Текущее значение: Да)');
        // Форма после возвратов не завершена
        expect(completed).toBeNull();
    });

    it('back: сохраняет пройденные поля, если next меняет порядок обхода', async () => {
        const bot = makeBot();
        const onComplete = jest.fn();
        bot.addForm('route', {
            fields: [
                { name: 'a', prompt: 'A?', next: 'c' },
                { name: 'b', prompt: 'B?', next: 'd' },
                { name: 'c', prompt: 'C?', next: 'b' },
                { name: 'd', prompt: 'D?' },
            ],
            back: { command: 'назад' },
            onComplete,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'route');

        await reply(bot, ctx, 'ответ A');
        await reply(bot, ctx, 'ответ C');
        await reply(bot, ctx, 'ответ B');
        await reply(bot, ctx, 'назад');
        expect(ctx.text).toBe('(Текущее значение: ответ B)\nB?');
        await reply(bot, ctx, 'новый B');
        await reply(bot, ctx, 'ответ D');

        expect(onComplete).toHaveBeenCalledWith(
            ctx,
            { a: 'ответ A', c: 'ответ C', b: 'новый B', d: 'ответ D' },
            expect.any(Object),
        );
    });

    it('back: на первом поле повторяет вопрос без «Текущее значение»', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('signup', {
            fields: [{ name: 'name', prompt: 'Имя?' }],
            back: { command: 'назад' },
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');

        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
        expect(ctx.text).toBe('Имя?');
        expect(completed).toBeNull();
    });

    it('back: своя надпись кнопки, триггер — command', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'city', prompt: 'Город?' },
            ],
            back: { command: ['назад', 'back'], text: '← Шаг назад' },
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        expect(titles(ctx)).toEqual(['← Шаг назад']);

        await reply(bot, ctx, 'Иван');
        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
        expect(ctx.text).toBe('(Текущее значение: Иван)\nИмя?');
        // Триггер сработал по command, форма не завершена
        expect(completed).toBeNull();
    });

    it('parse: преобразует ответ, ошибка — повтор вопроса с текстом ошибки', async () => {
        const bot = makeBot();
        let completed: unknown = null;
        bot.addForm<BotController, { guests: number }>('booking', {
            fields: [
                {
                    name: 'guests',
                    prompt: 'Сколько гостей?',
                    parse: (v): TFormParseResult =>
                        +v > 0 ? { value: +v } : { error: 'Нужно число' },
                },
            ],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'booking');
        await reply(bot, ctx, 'много');
        expect(ctx.text).toBe('Нужно число\nСколько гостей?');
        await reply(bot, ctx, '3');
        expect(completed).toEqual({ guests: 3 });
    });

    it('escape: команда или callback-кнопка вне формы выходит из неё и уходит конвейеру', async () => {
        const bot = makeBot();
        bot.addCommand('menu', ['меню'], () => {});
        bot.addForm('survey', {
            escape: true,
            fields: [{ name: 'answer', prompt: 'Ответ?', options: ['Да', 'Нет'] }],
            onComplete: () => {},
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'survey');
        expect(await reply(bot, ctx, 'Меню')).toBe(false);
        expect(ctx.thisIntentName).toBeNull();
        expect((ctx.userData as Record<string, unknown>).__formdata_survey).toBeNull();

        bot.startForm(ctx, 'survey');
        ctx.eventType = 'callback';
        expect(await reply(bot, ctx, 'other_action')).toBe(false);
        // Вариант ответа формы — не выход, даже если пришёл кнопкой.
        bot.startForm(ctx, 'survey');
        expect(await reply(bot, ctx, 'Да')).toBeUndefined();
    });

    it('без escape команда посреди формы — ответ на вопрос (прежнее поведение)', async () => {
        const bot = makeBot();
        bot.addCommand('menu', ['меню'], () => {});
        let completed: unknown = null;
        bot.addForm('survey2', {
            fields: [{ name: 'answer', prompt: 'Ответ?' }],
            onComplete: (_ctx, answers) => {
                completed = answers;
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'survey2');
        await reply(bot, ctx, 'Меню');
        expect(completed).toEqual({ answer: 'Меню' });
    });

    it('removeForm удаляет форму и для startForm', () => {
        const bot = makeBot();
        bot.addForm('tmp', { fields: [{ name: 'a', prompt: 'A?' }], onComplete: () => {} });
        bot.removeForm('tmp');
        expect(bot.startForm(new BaseBotController(bot.getAppContext()), 'tmp')).toBe(false);
    });

    it('clearSteps чистит и реестр форм: startForm возвращает false, а не сломанный вопрос', () => {
        const bot = makeBot();
        bot.addForm('tmp', { fields: [{ name: 'a', prompt: 'A?' }], onComplete: () => {} });
        expect(bot.startForm(new BaseBotController(bot.getAppContext()), 'tmp')).toBe(true);
        bot.clearSteps();
        expect(bot.getAppContext().command.steps.has('__form_tmp_0')).toBe(false);
        // Реестр форм очищен вместе со шагами: иначе startForm вернул бы true,
        // задал первый вопрос, а ответ пользователя ушёл бы обычным командам.
        expect(bot.startForm(new BaseBotController(bot.getAppContext()), 'tmp')).toBe(false);
    });
});
