/**
 * Регрессии аудита 24.12.2026: middleware-ошибки, очистка close(), интенты,
 * валидация Bot.use() и навигация форм.
 */
import { BaseBotController, Bot, BotController } from '../../src';
import { AlisaAdapter, T_ALISA, type IAlisaWebhookResponse } from '../../src/plugins';

function getContent(query: string): string {
    return JSON.stringify({
        meta: {
            locale: 'ru-Ru',
            timezone: 'UTC',
            client_id: 'yandex.searchplugin_local',
            interfaces: { payments: null, account_linking: null, screen: true },
        },
        session: {
            message_id: 1,
            session_id: 'local',
            skill_id: 'local_test',
            user_id: 'test',
            new: true,
        },
        request: {
            command: query.toLowerCase(),
            original_utterance: query,
            nlu: {},
            type: 'SimpleUtterance',
        },
        state: { session: {} },
        version: '1.0',
    });
}

function makeBot(): Bot {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    bot.setAppConfig({ isLocalStorage: true });
    bot.use(new AlisaAdapter());
    return bot;
}

describe('Middleware: ошибка middleware в хуках и режим fail', () => {
    it('afterHandler получает outcome error и исходное исключение', async () => {
        const bot = makeBot();
        const outcomes: string[] = [];
        let seenError: unknown;
        bot.onTurn({
            afterHandler: (ctx) => {
                outcomes.push(ctx.outcome);
                seenError = ctx.error;
            },
        });
        bot.use(() => {
            throw new Error('auth backend failed');
        });

        const result = (await bot.run(T_ALISA, getContent('привет'))) as IAlisaWebhookResponse;
        expect(result).toHaveProperty('response');
        expect(outcomes).toEqual(['error']);
        expect(seenError).toBeInstanceOf(Error);

        await bot.close();
    });

    it('исключение после await next() останавливает обработчик и попадает в хуки', async () => {
        const bot = makeBot();
        const outcomes: string[] = [];
        let handled = false;
        bot.onTurn({
            afterHandler: (ctx) => {
                outcomes.push(ctx.outcome);
            },
        });
        bot.addCommand('hello', ['привет'], () => {
            handled = true;
        });
        bot.use(async (_ctx, next) => {
            await next();
            throw new Error('post-next failure');
        });

        const result = (await bot.run(T_ALISA, getContent('привет'))) as IAlisaWebhookResponse;
        expect(result).toHaveProperty('response');
        expect(outcomes).toEqual(['error']);
        expect(handled).toBe(false);

        await bot.close();
    });

    it('middleware, бросивший null, не роняет обработку ошибки', async () => {
        const bot = makeBot();
        bot.use(() => {
            throw null;
        });

        const result = (await bot.run(T_ALISA, getContent('привет'))) as IAlisaWebhookResponse;
        expect(result).toHaveProperty('response');

        await bot.close();
    });

    it('middleware, бросивший объект без toString, не роняет обработку ошибки', async () => {
        const bot = makeBot();
        bot.use(() => {
            throw Object.create(null) as Error;
        });

        const result = (await bot.run(T_ALISA, getContent('привет'))) as IAlisaWebhookResponse;
        expect(result).toHaveProperty('response');

        await bot.close();
    });

    it('middlewareErrorMode: fail пробрасывает ошибку из run()', async () => {
        const bot = makeBot();
        bot.setAppConfig({ middlewareErrorMode: 'fail' });
        bot.use(() => {
            throw new Error('fail-closed boom');
        });

        await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toThrow('fail-closed boom');
        await bot.close();
    });
});

describe('Bot.close(): очистка реестров', () => {
    it('программный close() очищает команды, шаги и формы', async () => {
        const bot = makeBot();
        bot.addCommand('hello', ['привет'], () => undefined);
        bot.addStep('step', () => undefined);
        bot.addForm('form', {
            fields: [{ name: 'name', prompt: 'Имя?' }],
            onComplete: () => undefined,
        });

        await bot.close();

        expect(bot.getAppContext().commands.size).toBe(0);
        expect(bot.getAppContext().steps.size).toBe(0);
        const ctx = new BaseBotController(bot.getAppContext());
        expect(bot.startForm(ctx, 'form')).toBe(false);
    });
});

describe('Интенты и Bot.use()', () => {
    it('предупреждает о слотах интентов с заглавными буквами', () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn });
        bot.setPlatformParams({ intents: [{ name: 'stop', slots: ['Пока'] }] });
        expect(String(warn.mock.calls[0]?.[0])).toContain('заглавные буквы');
    });

    it('не предупреждает о строчных слотах и is_pattern', () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn });
        bot.setPlatformParams({
            intents: [
                { name: 'stop', slots: ['пока'] },
                { name: 'number', slots: ['^Код\\d+$'], is_pattern: true },
            ],
        });
        expect(warn).not.toHaveBeenCalled();
    });

    it('Bot.use() отклоняет объект без init и платформенный middleware без функции', () => {
        const bot = new Bot();
        expect(() => bot.use({} as never)).toThrow(TypeError);
        expect(() => bot.use('telegram' as never, undefined as never)).toThrow(TypeError);
    });
});

describe('FormWizard: back, goBack и контекст', () => {
    function makeFormBot(): Bot {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        return bot;
    }

    async function reply(bot: Bot, ctx: BotController, text: string): Promise<void> {
        const step = bot.getAppContext().steps.get(ctx.thisIntentName ?? '');
        expect(step).toBeDefined();
        ctx.userCommand = text.toLowerCase();
        ctx.originalUserCommand = text;
        await step!.cb(ctx);
    }

    it('back.command сравнивается без учёта регистра и только целиком', async () => {
        const bot = makeFormBot();
        const completed: unknown[] = [];
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'email', prompt: 'Email?' },
            ],
            back: { command: 'Назад' },
            onComplete: (_ctx, answers) => {
                completed.push(answers);
            },
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        await reply(bot, ctx, 'Иван');
        expect(ctx.thisIntentName).toBe('__form_signup_1');

        // Фраза, содержащая слово-триггер, не должна уводить назад.
        await reply(bot, ctx, 'вернись назад');
        expect(completed).toEqual([{ name: 'Иван', email: 'вернись назад' }]);
    });

    it('команда back «Назад» в верхнем регистре возвращает на предыдущее поле', async () => {
        const bot = makeFormBot();
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'city', prompt: 'Город?' },
            ],
            back: { command: 'Назад' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        await reply(bot, ctx, 'Иван');
        await reply(bot, ctx, 'НАЗАД');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
    });

    it('кнопка возврата с собственным текстом возвращает на предыдущее поле', async () => {
        const bot = makeFormBot();
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'city', prompt: 'Город?' },
            ],
            back: { command: ['назад'], text: '← Назад' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        await reply(bot, ctx, 'Иван');
        await reply(bot, ctx, '← Назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
    });

    it('вариант ответа «Назад» важнее команды возврата', async () => {
        const bot = makeFormBot();
        bot.addForm('choice', {
            fields: [
                { name: 'first', prompt: 'Выбор?', options: ['Да', 'Назад'] },
                { name: 'second', prompt: 'Дальше?' },
            ],
            back: { command: 'назад' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'choice');
        await reply(bot, ctx, 'Назад');
        expect(ctx.thisIntentName).toBe('__form_choice_1');
    });

    it('повреждённая история (нецелые индексы) не роняет форму', async () => {
        const bot = makeFormBot();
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
        const data = ctx.userData as Record<string, unknown>;
        data.__formmeta_signup = { history: [0, 'x'] };
        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
    });

    it('история формы не-массивом не роняет возврат назад', async () => {
        const bot = makeFormBot();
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
        const data = ctx.userData as Record<string, unknown>;
        data.__formmeta_signup = { history: 'испорчено' };
        await reply(bot, ctx, 'назад');
        expect(ctx.thisIntentName).toBe('__form_signup_0');
        expect((data.__formmeta_signup as { history?: unknown }).history).toEqual([0]);

        data.__formmeta_signup = { history: 'испорчено снова' };
        await reply(bot, ctx, 'Пётр');
        expect(ctx.thisIntentName).toBe('__form_signup_1');
    });

    it('пустой back.command не срабатывает на пустой ввод', async () => {
        const bot = makeFormBot();
        bot.addForm('signup', {
            fields: [
                { name: 'name', prompt: 'Имя?' },
                { name: 'city', prompt: 'Город?' },
                { name: 'phone', prompt: 'Телефон?' },
            ],
            back: { command: '   ' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup');
        await reply(bot, ctx, 'Иван');
        await reply(bot, ctx, '');
        expect(ctx.thisIntentName).toBe('__form_signup_2');
    });

    it('новый контекст с полем history не перезаписывается формой', () => {
        const bot = makeFormBot();
        bot.addForm('signup', {
            fields: [{ name: 'name', prompt: 'Имя?' }],
            back: { command: 'назад' },
            onComplete: () => undefined,
        });
        const ctx = new BaseBotController(bot.getAppContext());
        bot.startForm(ctx, 'signup', { history: [9] });
        const data = ctx.userData as Record<string, unknown>;
        expect(data.__formctx_signup).toEqual({ history: [9] });
    });
});
