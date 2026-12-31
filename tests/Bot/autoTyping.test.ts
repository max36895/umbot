import { Bot, BotController, IPlatformAdapter } from '../../src';

/**
 * autoTyping: ядро само показывает «печатает» при приёме запроса в обработку.
 * Правильный сценарий и неправильные: опция выключена, capability нет,
 * sendTyping бросает — обработка запроса не должна пострадать ни в одном.
 */
interface ITypingAdapter extends IPlatformAdapter {
    typings: string[];
    failTyping: boolean;
}

function makeAdapter(
    name: string,
    options: { canTyping?: boolean; failTyping?: boolean } = {},
): {
    adapter: ITypingAdapter;
} {
    const adapter = {
        platformName: name,
        isVoice: false,
        limit: null,
        typings: [] as string[],
        failTyping: options.failTyping === true,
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
        // Регистрация через bot.use(): контекст приходит от ядра
        init(appContext: { platforms: Record<string, unknown> }): void {
            appContext.platforms[name] = adapter;
        },
    } as unknown as ITypingAdapter;
    if (options.canTyping) {
        adapter.sendTyping = async (controller: BotController): Promise<boolean> => {
            if (adapter.failTyping) {
                throw new Error('typing API down');
            }
            adapter.typings.push(String(controller.chatId));
            return true;
        };
    }
    return { adapter };
}

const createdBots: Bot[] = [];

function makeBot(adapter: ITypingAdapter): Bot {
    const bot = new Bot().use(adapter);
    bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    createdBots.push(bot);
    return bot;
}

afterEach(async () => {
    await Promise.all(createdBots.splice(0).map((bot) => bot.close()));
});

describe('autoTyping', () => {
    it('включённая опция показывает «печатает» до обработки каждого запроса', async () => {
        const { adapter } = makeAdapter('typing-auto', { canTyping: true });
        const bot = makeBot(adapter);
        bot.setAppConfig({ autoTyping: true });

        await bot.run('typing-auto', '{"userId":"u1","text":"привет"}');
        await bot.run('typing-auto', '{"userId":"u1","text":"пока"}');

        expect(adapter.typings).toEqual(['c1', 'c1']);
    });

    it('опция выключена (дефолт) — ядро индикатор не показывает', async () => {
        const { adapter } = makeAdapter('typing-off', { canTyping: true });
        const bot = makeBot(adapter);

        await bot.run('typing-off', '{"userId":"u1","text":"привет"}');

        expect(adapter.typings).toHaveLength(0);
    });

    it('у адаптера нет sendTyping — опция не ломает запрос', async () => {
        const { adapter } = makeAdapter('typing-none');
        const bot = makeBot(adapter);
        bot.setAppConfig({ autoTyping: true });

        await expect(bot.run('typing-none', '{"userId":"u1","text":"привет"}')).resolves.toBe('ok');
    });

    it('sendTyping бросил — запрос обрабатывается, а не падает', async () => {
        const { adapter } = makeAdapter('typing-fail', { canTyping: true, failTyping: true });
        const bot = makeBot(adapter);
        bot.setAppConfig({ autoTyping: true });

        await expect(bot.run('typing-fail', '{"userId":"u1","text":"привет"}')).resolves.toBe('ok');
    });
});
