/**
 * LLM-коннектор: гейт до вызова модели (`preLlmGuard`), allowlist инструментов
 * (`toolsAllow`) и бюджет токенов на ход/разговор. Mock-провайдер без сети.
 */
import { AppContext, BaseBotController, Bot } from '../../src';
import { AlisaAdapter, T_ALISA } from '../../src/plugins';
import {
    createLlmConnector,
    createMessageHistory,
    LlmError,
    MemoryMessageHistoryStore,
} from '../../src/extPlugins';
import type {
    ILlmBudgetOptions,
    ILlmConnectorOptions,
    ILlmProvider,
    ILlmRequest,
    ILlmResponse,
    ILlmTool,
    ILlmToolDefinition,
} from '../../src/extPlugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

function getContent(query = 'спроси', userId = 'test'): string {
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
            user_id: userId,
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

interface ISetupOptions {
    readonly store?: MemoryMessageHistoryStore;
}

interface IHarness {
    readonly bot: Bot;
    readonly llm: ReturnType<typeof createLlmConnector>;
    readonly history: ReturnType<typeof createMessageHistory>;
    readonly warns: string[];
    error(): unknown;
    ask(query?: string, userId?: string): Promise<string | undefined>;
    close(): Promise<void>;
}

function setup(
    provider: ILlmProvider,
    options: Partial<ILlmConnectorOptions> = {},
    extras: ISetupOptions = {},
): IHarness {
    const tempDir = createTestDir('llmControls');
    const bot = new Bot();
    bot.setAppConfig({ isLocalStorage: true, json: tempDir });
    const warns: string[] = [];
    bot.setLogger({
        log: () => {},
        error: () => {},
        warn: (message) => warns.push(String(message)),
    });
    bot.use(new AlisaAdapter());
    const store = extras.store ?? new MemoryMessageHistoryStore();
    // Запись выключена: контекст в тестах бюджета стабилен и не зависит от истории.
    const history = createMessageHistory({
        store,
        record: { incoming: false, outgoing: false },
    });
    bot.use(history.plugin);
    const llm = createLlmConnector({
        provider,
        history,
        typing: false,
        timeoutMs: 1000,
        retry: { attempts: 1 },
        ...options,
    });
    bot.use(llm.plugin);
    let captured: unknown;
    bot.addCommand('ask', ['спроси'], async (_, ctx) => {
        try {
            ctx.text = await llm.reply(ctx);
        } catch (error) {
            captured = error;
            ctx.text = 'Ошибка';
        }
    });
    return {
        bot,
        llm,
        history,
        warns,
        error: () => captured,
        async ask(query = 'спроси', userId = 'test'): Promise<string | undefined> {
            captured = undefined;
            const result = (await bot.run(T_ALISA, getContent(query, userId))) as {
                response?: { text?: string };
            };
            return result.response?.text;
        },
        async close(): Promise<void> {
            await bot.close();
            await removeTestDir(tempDir);
        },
    };
}

function createTools(): {
    tools: ILlmTool[];
    execute: { allowed: jest.Mock; forbidden: jest.Mock };
} {
    const allowed = jest.fn(async () => 'allowed');
    const forbidden = jest.fn(async () => 'forbidden');
    const execute = { allowed, forbidden };
    const tools: ILlmTool[] = [
        { name: 'allowed', execute: allowed },
        { name: 'forbidden', execute: forbidden },
    ];
    return { tools, execute };
}

describe('LLM-коннектор: preLlmGuard', () => {
    it('непустая строка возвращает ответ без провайдера, истории и проверки бюджета', async () => {
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const guard = jest.fn(() => 'Сначала подпишитесь.');
        const h = setup({ complete }, { preLlmGuard: guard, budget: { maxTokensPerTurn: 1 } });
        const latest = jest.spyOn(h.history, 'latest');

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(text).toBe('Сначала подпишитесь.');
        expect(error).toBeUndefined();
        expect(guard).toHaveBeenCalledTimes(1);
        expect(complete).not.toHaveBeenCalled();
        expect(latest).not.toHaveBeenCalled();
    });

    it('false даёт LlmError(input) без вызова провайдера', async () => {
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h = setup({ complete }, { preLlmGuard: () => false });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('input');
        expect(complete).not.toHaveBeenCalled();
    });

    it('async-гейт: строка возвращается как ответ, true продолжает запрос', async () => {
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h = setup({ complete }, { preLlmGuard: async () => 'Подождите, идёт проверка.' });

        const firstText = await h.ask();
        const firstError = h.error();
        await h.close();
        expect(firstText).toBe('Подождите, идёт проверка.');
        expect(firstError).toBeUndefined();
        expect(complete).not.toHaveBeenCalled();

        const complete2 = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h2 = setup({ complete: complete2 }, { preLlmGuard: async () => true });
        const secondText = await h2.ask();
        const secondError = h2.error();
        await h2.close();
        expect(secondText).toBe('Ответ модели');
        expect(secondError).toBeUndefined();
        expect(complete2).toHaveBeenCalledTimes(1);
    });

    it('исключение гейта превращается в LlmError(input) с cause', async () => {
        const cause = new Error('нет доступа к БД');
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h = setup(
            { complete },
            {
                preLlmGuard: () => {
                    throw cause;
                },
            },
        );

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('input');
        expect((error as LlmError).cause).toBe(cause);
        expect(complete).not.toHaveBeenCalled();
    });

    it('отклонённый промис гейта даёт LlmError(input) с cause', async () => {
        const cause = new Error('гейт упал');
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h = setup({ complete }, { preLlmGuard: async () => Promise.reject(cause) });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('input');
        expect((error as LlmError).cause).toBe(cause);
        expect(complete).not.toHaveBeenCalled();
    });
});

describe('LLM-коннектор: toolsAllow', () => {
    it('статический список фильтрует definitions перед отправкой провайдеру', async () => {
        const requests: Array<readonly ILlmToolDefinition[] | undefined> = [];
        const { tools } = createTools();
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push(request.tools);
                return { text: 'Ответ модели' };
            },
        };
        const h = setup(provider, { tools, toolsAllow: ['allowed', 'missing'] });

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(text).toBe('Ответ модели');
        expect(requests[0]?.map((tool) => tool.name)).toEqual(['allowed']);
    });

    it('вызов запрещённого инструмента не выполняет execute и возвращает tool-ошибку', async () => {
        const { tools, execute } = createTools();
        let call = 0;
        let toolMessageContent: string | undefined;
        const provider: ILlmProvider = {
            complete: async (request) => {
                call += 1;
                if (call === 1) {
                    return {
                        text: '',
                        toolCalls: [{ id: '1', name: 'forbidden', arguments: { id: 1 } }],
                    };
                }
                toolMessageContent = request.messages.find(
                    (message) => message.role === 'tool',
                )?.content;
                return { text: 'Готово' };
            },
        };
        const h = setup(provider, { tools, toolsAllow: ['allowed'] });

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(text).toBe('Готово');
        expect(execute.forbidden).not.toHaveBeenCalled();
        expect(execute.allowed).not.toHaveBeenCalled();
        expect(call).toBe(2);
        expect(JSON.parse(toolMessageContent ?? '{}')).toEqual({
            error: expect.stringContaining('не разрешён'),
        });
    });

    it('разрешённый инструмент выполняется при allowlist', async () => {
        const { tools, execute } = createTools();
        let call = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                call += 1;
                if (call === 1) {
                    return {
                        text: '',
                        toolCalls: [{ id: '1', name: 'allowed', arguments: {} }],
                    };
                }
                return { text: 'Готово' };
            },
        };
        const h = setup(provider, { tools, toolsAllow: ['allowed'] });

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(text).toBe('Готово');
        expect(execute.allowed).toHaveBeenCalledTimes(1);
        expect(execute.forbidden).not.toHaveBeenCalled();
    });

    it('async-резолвер разрешает инструменты', async () => {
        const requests: Array<readonly ILlmToolDefinition[] | undefined> = [];
        const { tools } = createTools();
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push(request.tools);
                return { text: 'Ответ модели' };
            },
        };
        const h = setup(provider, {
            tools,
            toolsAllow: async () => ['forbidden'],
        });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(requests[0]?.map((tool) => tool.name)).toEqual(['forbidden']);
    });

    it('ошибка резолвера даёт LlmError(tool) с cause', async () => {
        const cause = new Error('роль не определена');
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const { tools } = createTools();
        const h = setup(
            { complete },
            {
                tools,
                toolsAllow: async () => {
                    throw cause;
                },
            },
        );

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('tool');
        expect((error as LlmError).cause).toBe(cause);
        expect(complete).not.toHaveBeenCalled();
    });

    it('без опции провайдер получает все tools', async () => {
        const requests: Array<readonly ILlmToolDefinition[] | undefined> = [];
        const { tools } = createTools();
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push(request.tools);
                return { text: 'Ответ модели' };
            },
        };
        const h = setup(provider, { tools });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(requests[0]?.map((tool) => tool.name)).toEqual(['allowed', 'forbidden']);
    });

    it('некорректный toolsAllow (не массив) даёт LlmError(tool) с cause', async () => {
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h = setup({ complete }, { toolsAllow: 'allowed' as unknown as readonly string[] });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('tool');
        expect((error as LlmError).cause).toBeInstanceOf(TypeError);
        expect(complete).not.toHaveBeenCalled();
    });
});

describe('LLM-коннектор: budget', () => {
    it('maxTokensPerTurn: оценка входа не помещается — budget до вызова провайдера', async () => {
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }));
        const h = setup({ complete }, { budget: { maxTokensPerTurn: 1 } });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('budget');
        expect(complete).not.toHaveBeenCalled();
    });

    it('maxTokensPerTurn: исчерпание после ответа с tool calls — budget до выполнения инструментов', async () => {
        const execute = jest.fn(async () => 'ok');
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                return {
                    text: '',
                    toolCalls: [{ id: '1', name: 't', arguments: {} }],
                    usage: { inputTokens: 100, outputTokens: 100 },
                };
            },
        };
        const h = setup(provider, {
            tools: [{ name: 't', execute }],
            budget: { maxTokensPerTurn: 200 },
        });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('budget');
        expect(calls).toBe(1);
        expect(execute).not.toHaveBeenCalled();
    });

    it('финальный ответ последнего вызова возвращается, даже если usage превысил лимит', async () => {
        const provider: ILlmProvider = {
            complete: async () => ({
                text: 'Финальный ответ',
                usage: { inputTokens: 40, outputTokens: 100 },
            }),
        };
        const h = setup(provider, { budget: { maxTokensPerTurn: 50 } });

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(text).toBe('Финальный ответ');
    });

    it('без usage токены оцениваются по длине ответа', async () => {
        const execute = jest.fn(async () => 'ok');
        const provider: ILlmProvider = {
            complete: async () => ({
                text: '',
                toolCalls: [{ id: '1', name: 't', arguments: { data: 'x'.repeat(400) } }],
            }),
        };
        const h = setup(provider, {
            tools: [{ name: 't', execute }],
            budget: { maxTokensPerTurn: 30 },
        });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('budget');
        expect(execute).not.toHaveBeenCalled();
    });

    it('без usage финальный текст возвращается, даже если его оценка превысила лимит', async () => {
        const textAnswer = 'x'.repeat(400);
        const provider: ILlmProvider = {
            complete: async () => ({ text: textAnswer }),
        };
        const h = setup(provider, { budget: { maxTokensPerTurn: 30 } });

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(text).toBe(textAnswer);
    });

    it('usage имеет приоритет над оценкой: большой текст с малым usage не исчерпывает разговор', async () => {
        const textAnswer = 'x'.repeat(400);
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                return {
                    text: textAnswer,
                    usage: { inputTokens: 5, outputTokens: 5 },
                };
            },
        };
        const h = setup(provider, { budget: { maxTokensPerConversation: 50 } });

        const first = await h.ask();
        const firstError = h.error();
        const second = await h.ask();
        const secondError = h.error();
        await h.close();

        expect(firstError).toBeUndefined();
        expect(secondError).toBeUndefined();
        expect(first).toBe(textAnswer);
        expect(second).toBe(textAnswer);
        expect(calls).toBe(2);
    });

    it('maxTokensPerConversation: reply одного разговора суммируются, разные разговоры изолированы', async () => {
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                return {
                    text: 'Ответ модели',
                    usage: { inputTokens: 100, outputTokens: 30 },
                };
            },
        };
        const h = setup(provider, { budget: { maxTokensPerConversation: 130 } });

        await h.ask('спроси', 'test');
        const firstError = h.error();
        expect(firstError).toBeUndefined();
        expect(calls).toBe(1);

        await h.ask('спроси', 'test');
        const secondError = h.error();
        expect(secondError).toBeInstanceOf(LlmError);
        expect((secondError as LlmError).kind).toBe('budget');
        expect(calls).toBe(1);

        await h.ask('спроси', 'other');
        const otherError = h.error();
        await h.close();

        expect(otherError).toBeUndefined();
        expect(calls).toBe(2);
    });

    it('бюджет разговора сбрасывается после TTL хранилища (24 ч)', async () => {
        const provider: ILlmProvider = {
            complete: async () => ({
                text: 'Ответ модели',
                usage: { inputTokens: 100, outputTokens: 30 },
            }),
        };
        const h = setup(provider, { budget: { maxTokensPerConversation: 130 } });

        await h.ask('спроси', 'test');
        expect(h.error()).toBeUndefined();
        await h.ask('спроси', 'test');
        expect((h.error() as LlmError).kind).toBe('budget');

        const realNow = Date.now;
        const nowSpy = jest
            .spyOn(Date, 'now')
            .mockImplementation(() => realNow() + 24 * 60 * 60 * 1000 + 1000);
        let thirdText: string | undefined;
        let thirdError: unknown;
        try {
            thirdText = await h.ask('спроси', 'test');
            thirdError = h.error();
        } finally {
            nowSpy.mockRestore();
            await h.close();
        }

        expect(thirdError).toBeUndefined();
        expect(thirdText).toBe('Ответ модели');
    });

    it('appConfig.conversationKey задаёт ключ бюджета разговора', async () => {
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                return {
                    text: 'Ответ модели',
                    usage: { inputTokens: 100, outputTokens: 30 },
                };
            },
        };
        const h = setup(provider, { budget: { maxTokensPerConversation: 130 } });
        h.bot.setAppConfig({ conversationKey: () => 'shared' });

        await h.ask('спроси', 'test');
        const firstError = h.error();
        await h.ask('спроси', 'other');
        const secondError = h.error();
        await h.close();

        expect(firstError).toBeUndefined();
        expect(secondError).toBeInstanceOf(LlmError);
        expect((secondError as LlmError).kind).toBe('budget');
        expect(calls).toBe(1);
    });

    it('без userId и conversationKey лимит разговора не применяется', async () => {
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'ok' }));
        const context = new AppContext();
        context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        const controller = new BaseBotController(context);
        controller.originalUserCommand = 'привет';
        const llm = createLlmConnector({
            provider: { complete },
            typing: false,
            budget: { maxTokensPerConversation: 1 },
        });

        const text = await llm.reply(controller);

        expect(text).toBe('ok');
        expect(complete).toHaveBeenCalledTimes(1);
    });

    it('отрицательный usage не обходит бюджет: используется оценка', async () => {
        const execute = jest.fn(async () => 'ok');
        const provider: ILlmProvider = {
            complete: async () => ({
                text: '',
                toolCalls: [{ id: '1', name: 't', arguments: { data: 'x'.repeat(400) } }],
                usage: { inputTokens: -10, outputTokens: 0 },
            }),
        };
        const h = setup(provider, {
            tools: [{ name: 't', execute }],
            budget: { maxTokensPerTurn: 30 },
        });

        await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).kind).toBe('budget');
        expect(execute).not.toHaveBeenCalled();
    });

    it('уже отменённый signal: гейт и провайдер не вызываются', async () => {
        const guard = jest.fn(() => true);
        const complete = jest.fn(async (): Promise<ILlmResponse> => ({ text: 'ok' }));
        const context = new AppContext();
        context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        const controller = new BaseBotController(context);
        controller.originalUserCommand = 'привет';
        const llm = createLlmConnector({
            provider: { complete },
            preLlmGuard: guard,
            typing: false,
        });
        const abort = new AbortController();
        abort.abort();

        await expect(
            llm.reply(controller, undefined, { signal: abort.signal }),
        ).rejects.toMatchObject({ kind: 'aborted' });
        expect(guard).not.toHaveBeenCalled();
        expect(complete).not.toHaveBeenCalled();
    });

    it('некорректные значения budget дают одно предупреждение и не падают', async () => {
        const provider: ILlmProvider = {
            complete: async () => ({
                text: 'Ответ модели',
                usage: { inputTokens: 1000, outputTokens: 1000 },
            }),
        };
        const h = setup(provider, {
            budget: { maxTokensPerTurn: -5, maxTokensPerConversation: Number.NaN },
        });

        await h.ask();
        const firstError = h.error();
        await h.ask();
        const secondError = h.error();
        await h.close();

        expect(firstError).toBeUndefined();
        expect(secondError).toBeUndefined();
        const budgetWarns = h.warns.filter((warn) => warn.includes('LLM-коннектор'));
        expect(budgetWarns).toHaveLength(1);
        expect(budgetWarns[0]).toContain('некорректные значения');
        expect(budgetWarns[0]).toContain('budget.maxTokensPerTurn');
        expect(budgetWarns[0]).toContain('budget.maxTokensPerConversation');
    });

    it('budget не объект — предупреждение и лимиты отключены', async () => {
        const provider: ILlmProvider = {
            complete: async () => ({ text: 'Ответ модели' }),
        };
        const h = setup(provider, {
            budget: 42 as unknown as ILlmBudgetOptions,
        });

        const text = await h.ask();
        const error = h.error();
        await h.close();

        expect(error).toBeUndefined();
        expect(text).toBe('Ответ модели');
        const budgetWarns = h.warns.filter((warn) => warn.includes('LLM-коннектор'));
        expect(budgetWarns).toHaveLength(1);
        expect(budgetWarns[0]).toContain('должна быть объектом');
    });

    it('0 означает «без лимита» и не предупреждает', async () => {
        const provider: ILlmProvider = {
            complete: async () => ({
                text: 'Ответ модели',
                usage: { inputTokens: 1000, outputTokens: 1000 },
            }),
        };
        const h = setup(provider, {
            budget: { maxTokensPerTurn: 0, maxTokensPerConversation: 0 },
        });

        await h.ask();
        const firstError = h.error();
        await h.ask();
        const secondError = h.error();
        await h.close();

        expect(firstError).toBeUndefined();
        expect(secondError).toBeUndefined();
        expect(h.warns.filter((warn) => warn.includes('LLM-коннектор'))).toEqual([]);
    });

    it('complete() не использует preLlmGuard, toolsAllow и бюджет', async () => {
        const guard = jest.fn(() => false);
        const complete = jest.fn(async (_request: ILlmRequest): Promise<ILlmResponse> => ({
            text: 'ok',
        }));
        const h = setup(
            { complete },
            {
                preLlmGuard: guard,
                toolsAllow: [],
                budget: { maxTokensPerTurn: 1 },
            },
        );

        const result = await h.llm.complete([{ role: 'user', content: 'hi' }]);
        await h.close();

        expect(result.text).toBe('ok');
        expect(complete).toHaveBeenCalledTimes(1);
        expect(guard).not.toHaveBeenCalled();
    });

    it('огромный timeoutMs не срабатывает через 1 мс из-за переполнения setTimeout', async () => {
        let releaseProvider: (() => void) | null = null;
        const provider: ILlmProvider = {
            complete: () =>
                new Promise<ILlmResponse>((resolve) => {
                    releaseProvider = (): void => {
                        resolve({ text: 'Ответ модели' });
                    };
                }),
        };
        const h = setup(provider, { timeoutMs: 3_000_000_000, retry: { attempts: 1 } });
        const pending = h.ask();

        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(h.error()).toBeUndefined();
        expect(releaseProvider).not.toBeNull();

        releaseProvider!();
        const text = await pending;
        await h.close();
        expect(text).toBe('Ответ модели');
    });

    it('timeoutMs: положительная дробь даёт 1 мс, а не отключает дедлайн', async () => {
        const provider: ILlmProvider = {
            complete: () => new Promise<ILlmResponse>(() => {}),
        };
        const h = setup(provider, { timeoutMs: 0.5, retry: { attempts: 1 } });
        const started = Date.now();
        await h.ask();
        await h.close();

        expect(Date.now() - started).toBeLessThan(1000);
        expect(h.error()).toBeInstanceOf(LlmError);
        expect((h.error() as LlmError).kind).toBe('timeout');
    });
});
