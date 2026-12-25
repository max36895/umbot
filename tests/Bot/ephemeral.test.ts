import {
    BaseBotController,
    Bot,
    BotBadRequestError,
    BotController,
    BotUnsupportedError,
    ILogger,
    IPlatformAdapter,
} from '../../src';

/**
 * Скрытые (ephemeral) сообщения: bot.ephemeral() — операция платформ с
 * capability sendEphemeral; флаг platformOptions.ephemeral — скрытый ответ
 * на текущий запрос. Правильные сценарии и неправильные: платформа без
 * capability, адрес без получателя, отказ адаптера, деградация видимости
 * на пути синхронного ответа (предупреждение вместо тихой утечки).
 */
interface IEphemeralCall {
    userId: string | number;
    text: string;
    ephemeral: boolean | undefined;
    controllerUserId: string | number | null;
    chatId: string | number | undefined;
    threadId: string | number | null;
    firstButtonTitle: string | undefined;
}

interface IEphemeralAdapter extends IPlatformAdapter {
    ephemeralCalls: IEphemeralCall[];
    failEphemeral: boolean;
}

function makeAdapter(
    name: string,
    options: { canEphemeral?: boolean; failEphemeral?: boolean; ephemeralResult?: unknown } = {},
): { adapter: IEphemeralAdapter } {
    const adapter = {
        platformName: name,
        isVoice: false,
        limit: null,
        ephemeralCalls: [] as IEphemeralCall[],
        failEphemeral: options.failEphemeral === true,
        isPlatformOnQuery: (): boolean => true,
        setQueryData: (query: { userId?: string }, controller: BotController): boolean => {
            controller.userId = query.userId ?? 'u1';
            controller.chatId = 'c1';
            controller.userCommand = String((query as { text?: string }).text ?? '');
            return true;
        },
        getContent: (): string => 'ok',
        getRatingContext: (): string => 'ok',
        updateTimeStart: (): void => undefined,
        getProcessingTime: (): number => 0,
        isLocalStorage: (): boolean => false,
        getLocalStorage: (): unknown => null,
        setLocalStorage: (): void => undefined,
        getQueryExample: (): Record<string, unknown> => ({}),
        send(): string {
            return 'ok';
        },
        init(appContext: { platforms: Record<string, unknown> }): void {
            appContext.platforms[name] = adapter;
        },
    } as unknown as IEphemeralAdapter;
    if (options.canEphemeral) {
        adapter.sendEphemeral = (
            userId: string | number,
            controllerOrText: BotController | string,
        ): unknown => {
            if (adapter.failEphemeral) {
                throw new Error('ephemeral API down');
            }
            adapter.ephemeralCalls.push({
                userId,
                // Снимок на момент вызова: после отправки ядро восстанавливает
                // состояние переданного контроллера.
                text: (controllerOrText as BotController).text,
                ephemeral: (controllerOrText as BotController).platformOptions.ephemeral,
                controllerUserId: (controllerOrText as BotController).userId,
                chatId: (controllerOrText as BotController).platformOptions.chatId,
                threadId: (controllerOrText as BotController).threadId,
                firstButtonTitle: (controllerOrText as BotController).buttons.buttons[0]?.title as
                    string | undefined,
            });
            return options.ephemeralResult ?? 'sent';
        };
    }
    return { adapter };
}

function makeLogger(): { logger: ILogger; warns: string[]; errors: string[] } {
    const warns: string[] = [];
    const errors: string[] = [];
    return {
        logger: {
            log: (): void => {},
            warn: (msg: string): void => void warns.push(msg),
            error: (msg: string): void => void errors.push(msg),
        },
        warns,
        errors,
    };
}

const PLATFORM = 'ephem';

describe('bot.ephemeral()', () => {
    it('отправляет скрытое сообщение: получатель — userId, чат и тред — контекст канала', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true });
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);

        const result = await bot.ephemeral(
            { platform: PLATFORM, userId: 'u1', chatId: 'c1', threadId: 7 },
            'только для вас',
        );

        expect(result).toBe('sent');
        expect(adapter.ephemeralCalls).toHaveLength(1);
        const call = adapter.ephemeralCalls[0]!;
        expect(call.userId).toBe('u1');
        expect(call.text).toBe('только для вас');
        expect(call.ephemeral).toBe(true);
        expect(call.controllerUserId).toBe('u1');
        expect(call.chatId).toBe('c1');
        expect(call.threadId).toBe(7);
    });

    it('принимает контроллер текущего запроса как адрес: получатель — человек, не чат', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true });
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);
        const ctx = new BaseBotController(bot.getAppContext());
        ctx.appType = PLATFORM;
        ctx.userId = 'u9';
        ctx.chatId = 'c9';

        await bot.ephemeral(ctx, { text: 'секрет', buttons: ['ок'] });

        const call = adapter.ephemeralCalls[0]!;
        // В группе bot.sendTo адресовал бы в чат; скрытое сообщение — всегда человеку.
        expect(call.userId).toBe('u9');
        expect(call.chatId).toBe('c9');
        expect(call.text).toBe('секрет');
        expect(call.firstButtonTitle).toBe('ок');
    });

    it('восстанавливает состояние переданного контроллера сообщения', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true });
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);
        const message = new BaseBotController(bot.getAppContext());
        message.platformOptions.chatId = 'own-chat';
        message.threadId = 3;

        await bot.ephemeral({ platform: PLATFORM, userId: 'u1', chatId: 'c1' }, message);

        expect(message.platformOptions.chatId).toBe('own-chat');
        expect(message.threadId).toBe(3);
        expect(message.platformOptions.ephemeral).toBeUndefined();
        expect(message.userId).toBeNull();
    });

    it('восстанавливает состояние контроллера и при ошибке адаптера', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true, failEphemeral: true });
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);
        const message = new BaseBotController(bot.getAppContext());

        await expect(
            bot.ephemeral({ platform: PLATFORM, userId: 'u1', chatId: 'c1' }, message),
        ).rejects.toThrow('ephemeral API down');
        expect(message.platformOptions.chatId).toBeUndefined();
        expect(message.platformOptions.ephemeral).toBeUndefined();
    });

    it('отказ платформы (false) прокидывается вызывающему', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true, ephemeralResult: false });
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);

        await expect(bot.ephemeral({ platform: PLATFORM, userId: 'u1' }, 'текст')).resolves.toBe(
            false,
        );
    });

    it('платформа без capability sendEphemeral — BotUnsupportedError, публичной замены нет', async () => {
        const { adapter } = makeAdapter(PLATFORM);
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);

        await expect(bot.ephemeral({ platform: PLATFORM, userId: 'u1' }, 'секрет')).rejects.toThrow(
            BotUnsupportedError,
        );
        expect(adapter.ephemeralCalls).toHaveLength(0);
    });

    it('неподключённая платформа — BotUnsupportedError', async () => {
        const bot = new Bot();
        bot.setLogger(makeLogger().logger);

        await expect(
            bot.ephemeral({ platform: 'unknown-platform', userId: 'u1' }, 'секрет'),
        ).rejects.toThrow(BotUnsupportedError);
    });

    it('адрес без userId и chatId — BotBadRequestError', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true });
        const bot = new Bot().use(adapter);
        bot.setLogger(makeLogger().logger);

        await expect(bot.ephemeral({ platform: PLATFORM }, 'секрет')).rejects.toThrow(
            BotBadRequestError,
        );
        expect(adapter.ephemeralCalls).toHaveLength(0);
    });
});

describe('platformOptions.ephemeral на пути ответа', () => {
    it('адаптер без capability: ответ уходит публично с предупреждением — молчаливой деградации нет', async () => {
        const { adapter } = makeAdapter(PLATFORM);
        const bot = new Bot().use(adapter);
        const { logger, warns } = makeLogger();
        bot.setLogger(logger);
        bot.addCommand('secret', ['секрет'], (_, ctx) => {
            ctx.platformOptions.ephemeral = true;
            ctx.text = 'скрытое';
        });

        const first = await bot.run(PLATFORM, '{"userId":"u1","text":"секрет"}');
        const second = await bot.run(PLATFORM, '{"userId":"u1","text":"секрет"}');

        // Ответ платформе обязателен: оба запроса отвечают публичным телом.
        expect(first).toBe('ok');
        expect(second).toBe('ok');
        const ephemeralWarns = warns.filter((msg) => msg.includes('ephemeral'));
        // Предупреждение дедуплицируется: один раз на платформу за жизнь процесса.
        expect(ephemeralWarns).toHaveLength(1);
        expect(ephemeralWarns[0]).toContain(PLATFORM);
    });

    it('адаптер с capability: предупреждения нет', async () => {
        const { adapter } = makeAdapter(PLATFORM, { canEphemeral: true });
        const bot = new Bot().use(adapter);
        const { logger, warns } = makeLogger();
        bot.setLogger(logger);
        bot.addCommand('secret', ['секрет'], (_, ctx) => {
            ctx.platformOptions.ephemeral = true;
            ctx.text = 'скрытое';
        });

        await bot.run(PLATFORM, '{"userId":"u1","text":"секрет"}');

        expect(warns.filter((msg) => msg.includes('ephemeral'))).toHaveLength(0);
    });

    it('без флага ephemeral предупреждения нет', async () => {
        const { adapter } = makeAdapter(PLATFORM);
        const bot = new Bot().use(adapter);
        const { logger, warns } = makeLogger();
        bot.setLogger(logger);
        bot.addCommand('hi', ['привет'], (_, ctx) => {
            ctx.text = 'привет';
        });

        await bot.run(PLATFORM, '{"userId":"u1","text":"привет"}');

        expect(warns.filter((msg) => msg.includes('ephemeral'))).toHaveLength(0);
    });
});
