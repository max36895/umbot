import { Bot, BotPlatformError } from '../../src';
import { AlisaAdapter, T_ALISA, type IAlisaWebhookResponse } from '../../src/plugins';
import {
    createLlmConnector,
    createMessageHistory,
    LlmError,
    MemoryMessageHistoryStore,
} from '../../src/extPlugins';
import type {
    ILlmConnectorOptions,
    ILlmMessage,
    ILlmProvider,
    ILlmRequest,
    ILlmResponse,
    ILlmTool,
} from '../../src/extPlugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

/**
 * LLM-коннектор. Mock-провайдер без сети: контекст из истории, tool-цикл,
 * memo, timeout, retry, malformed output и ошибки инструментов.
 */
function getContent(query = 'спроси'): string {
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

interface ISetupResult {
    bot: Bot;
    llm: ReturnType<typeof createLlmConnector>;
    history: ReturnType<typeof createMessageHistory>;
    tempDir: string;
    error: () => unknown;
}

interface ISetupExtras {
    /** Настройки истории (store, record, retention). */
    historyOptions?: Parameters<typeof createMessageHistory>[0];
    /** Явный ввод в llm.reply: строка или фабрика (undefined — ввод из контроллера). */
    replyInput?: string | (() => string | undefined);
}

function setup(
    provider: ILlmProvider,
    options: Partial<ILlmConnectorOptions> = {},
    extras: ISetupExtras = {},
): ISetupResult {
    const tempDir = createTestDir('llmConnector');
    const bot = new Bot();
    bot.setAppConfig({ isLocalStorage: true, json: tempDir });
    bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
    bot.use(new AlisaAdapter());
    const history = createMessageHistory({
        store: new MemoryMessageHistoryStore(),
        ...extras.historyOptions,
    });
    bot.use(history.plugin);
    const llm = createLlmConnector({
        provider,
        history,
        typing: false,
        timeoutMs: 100,
        retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 5 },
        ...options,
    });
    bot.use(llm.plugin);
    let captured: unknown;
    bot.addCommand('ask', ['спроси'], async (_, ctx) => {
        try {
            const input =
                typeof extras.replyInput === 'function' ? extras.replyInput() : extras.replyInput;
            ctx.text = await llm.reply(ctx, input);
        } catch (error) {
            captured = error;
            ctx.text = 'Ошибка';
        }
    });
    return { bot, llm, history, tempDir, error: () => captured };
}

const PROVIDER_OK: ILlmProvider = {
    complete: async (): Promise<ILlmResponse> => ({ text: 'Ответ модели' }),
};

/**
 * Записывает готовые сообщения в историю теста, не включая автосохранение плагина.
 * @param history История из setup
 * @param items Сообщения в хронологическом порядке
 */
async function appendHistory(
    history: ReturnType<typeof createMessageHistory>,
    items: Array<{ role: 'user' | 'assistant' | 'tool'; text: string }>,
): Promise<void> {
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (!item) {
            continue;
        }
        await history.append(
            { platform: 'alisa', conversationKey: 'test', userId: 'test' },
            { role: item.role, text: item.text, at: index + 1 },
        );
    }
}

describe('createLlmConnector', () => {
    it('передаёт system и историю без дубля текущего ввода', async () => {
        const requests: ILlmMessage[][] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                return { text: 'Ответ модели' };
            },
        };
        const { bot, tempDir, error } = setup(provider, { system: 'Ты ассистент.' });
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeUndefined();
        expect(requests).toHaveLength(1);
        const messages = requests[0] ?? [];
        expect(messages[0]).toEqual({ role: 'system', content: 'Ты ассистент.' });
        const users = messages.filter((message) => message.role === 'user');
        expect(users).toEqual([{ role: 'user', content: 'спроси' }]);
    });

    it('заменяет усечённый текст текущего входящего полным вопросом', async () => {
        const requests: ILlmMessage[][] = [];
        const { bot, tempDir, error } = setup(
            {
                complete: async ({ messages }) => {
                    requests.push([...messages]);
                    return { text: 'ответ' };
                },
            },
            {},
            { historyOptions: { maxTextChars: 5 } },
        );
        await bot.run(T_ALISA, getContent('спроси'));
        await bot.close();
        await removeTestDir(tempDir);
        expect(error()).toBeUndefined();
        expect(requests[0]).toEqual([{ role: 'user', content: 'спроси' }]);
    });

    it('явный input, отличный от текста запроса, добавляется в контекст', async () => {
        const requests: ILlmMessage[][] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                return { text: 'Ответ модели' };
            },
        };
        const { bot, tempDir, error } = setup(provider, {}, { replyInput: 'другой вопрос' });
        await bot.run(T_ALISA, getContent('спроси'));
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeUndefined();
        const users =
            requests[0]?.filter((message) => message.role === 'user').map((m) => m.content) ?? [];
        // Входящее записано историей, но explicit input — отдельный вопрос и
        // не должен теряться из-за признака hasCurrentIncoming.
        expect(users).toEqual(['спроси', 'другой вопрос']);
    });

    it('не передаёт провайдеру историю, начавшуюся с середины реплики', async () => {
        const requests: ILlmMessage[][] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                return { text: 'Ответ модели' };
            },
        };
        const { bot, history, tempDir, error } = setup(
            provider,
            { historyLimit: 4 },
            { historyOptions: { record: { incoming: false, outgoing: false } } },
        );
        await appendHistory(history, [
            { role: 'user', text: 'вопрос 1' },
            { role: 'assistant', text: 'ответ 1' },
            { role: 'tool', text: 'результат инструмента' },
            { role: 'user', text: 'вопрос 2' },
            { role: 'assistant', text: 'ответ 2' },
        ]);
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);
        expect(error()).toBeUndefined();
        // latest(4) вернул ответ 1 без вопроса 1 и tool-запись: неполная
        // реплика отбрасывается, tool-сообщение в контекст не попадает.
        expect(requests[0]).toEqual([
            { role: 'user', content: 'вопрос 2' },
            { role: 'assistant', content: 'ответ 2' },
            { role: 'user', content: 'спроси' },
        ]);
    });

    it('обрезает историю целыми репликами пользователя', async () => {
        const requests: ILlmMessage[][] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                return { text: 'Ответ модели' };
            },
        };
        const { bot, history, tempDir, error } = setup(
            provider,
            // 5 + 5 + 3 + 3 + 6 («спроси») = 22: лимит требует удалить
            // старую реплику целиком, а не только её user-сообщение.
            { maxHistoryChars: 17 },
            { historyOptions: { record: { incoming: false, outgoing: false } } },
        );
        await appendHistory(history, [
            { role: 'user', text: '11111' },
            { role: 'assistant', text: '22222' },
            { role: 'user', text: '333' },
            { role: 'assistant', text: '444' },
        ]);
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);
        expect(error()).toBeUndefined();
        expect(requests[0]).toEqual([
            { role: 'user', content: '333' },
            { role: 'assistant', content: '444' },
            { role: 'user', content: 'спроси' },
        ]);
    });

    it('выполняет tool-цикл и возвращает финальный текст', async () => {
        const execute = jest.fn(async (_args: unknown) => ({ temp: 20 }));
        const tool: ILlmTool = {
            name: 'weather',
            description: 'Погода',
            execute,
        };
        let call = 0;
        const toolContents: string[] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                call += 1;
                if (call === 1) {
                    return {
                        text: '',
                        toolCalls: [{ id: '1', name: 'weather', arguments: { city: 'Москва' } }],
                    };
                }
                const toolMessage = request.messages.find((message) => message.role === 'tool');
                toolContents.push(String(toolMessage?.content));
                return { text: 'Готово' };
            },
        };
        const { bot, tempDir, error } = setup(provider, { tools: [tool] });
        const response = (await bot.run(T_ALISA, getContent())) as IAlisaWebhookResponse;
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeUndefined();
        expect(call).toBe(2);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0]?.[0]).toEqual({ city: 'Москва' });
        expect(toolContents).toEqual(['{"temp":20}']);
        expect(response.response?.text).toBe('Готово');
    });

    it('не выполняет одинаковый tool call дважды в одном reply', async () => {
        const execute = jest.fn(async (_args: unknown) => 'ok');
        const tool: ILlmTool = { name: 'ping', execute };
        let call = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                call += 1;
                if (call === 1) {
                    return {
                        text: '',
                        toolCalls: [
                            { id: '1', name: 'ping', arguments: { a: 1, b: 2 } },
                            { id: '2', name: 'ping', arguments: { b: 2, a: 1 } },
                        ],
                    };
                }
                return { text: 'Готово' };
            },
        };
        const { bot, tempDir, error } = setup(provider, { tools: [tool] });
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeUndefined();
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it('по таймауту отменяет провайдера и бросает LlmError(timeout)', async () => {
        let signal: AbortSignal | undefined;
        const provider: ILlmProvider = {
            complete: (request) => {
                signal = request.signal;
                return new Promise<ILlmResponse>(() => {});
            },
        };
        const { bot, tempDir, error } = setup(provider, { timeoutMs: 20 });
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('timeout');
        expect(signal?.aborted).toBe(true);
    });

    it('не повторяет запрос раньше срока Retry-After при превышении лимита ожидания', async () => {
        const complete = jest
            .fn()
            .mockRejectedValue(
                new BotPlatformError('limit', { kind: 'rate_limit', retryAfterMs: 120 }),
            );
        const { bot, tempDir, error } = setup({ complete });
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);
        expect(complete).toHaveBeenCalledTimes(1);
        expect(error()).toBeInstanceOf(LlmError);
    });

    it('повторяет retryable-ошибку провайдера', async () => {
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                if (calls === 1) {
                    throw new BotPlatformError('rate limit', {
                        kind: 'rate_limit',
                        retryAfterMs: 1,
                    });
                }
                return { text: 'После повтора' };
            },
        };
        const { bot, tempDir, error } = setup(provider);
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeUndefined();
        expect(calls).toBe(2);
    });

    it('повторяет LlmError с retryable: true', async () => {
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                if (calls === 1) {
                    throw new LlmError('rate limit', {
                        kind: 'rate_limit',
                        retryable: true,
                        retryAfterMs: 1,
                    });
                }
                return { text: 'После повтора' };
            },
        };
        const { bot, tempDir, error } = setup(provider);
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeUndefined();
        expect(calls).toBe(2);
    });

    it('не повторяет LlmError с retryable: false', async () => {
        let calls = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                calls += 1;
                throw new LlmError('bad response', { kind: 'invalid_response' });
            },
        };
        const { bot, tempDir, error } = setup(provider);
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect((error() as LlmError).kind).toBe('invalid_response');
        expect(calls).toBe(1);
    });

    it('возвращает последний отказ после исчерпания попыток провайдера', async () => {
        const first = new LlmError('первая попытка', { kind: 'rate_limit', retryable: true });
        const last = new LlmError('последняя попытка', { kind: 'rate_limit', retryable: true });
        const complete = jest.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(last);
        const { bot, tempDir, error } = setup({ complete });
        try {
            await bot.run(T_ALISA, getContent());

            expect(error()).toBe(last);
            expect(complete).toHaveBeenCalledTimes(2);
        } finally {
            await bot.close();
            await removeTestDir(tempDir);
        }
    });

    it('отмена во время ожидания retry не запускает повторный запрос', async () => {
        jest.useFakeTimers();
        try {
            const complete = jest
                .fn()
                .mockRejectedValue(
                    new LlmError('первая попытка', { kind: 'rate_limit', retryable: true }),
                );
            const llm = createLlmConnector({
                provider: { complete },
                timeoutMs: 2000,
                retry: { attempts: 2, baseDelayMs: 500, maxDelayMs: 500 },
            });
            const abort = new AbortController();
            const result = llm.complete([{ role: 'user', content: 'Вопрос' }], {
                signal: abort.signal,
            });
            const rejected = expect(result).rejects.toMatchObject({ kind: 'aborted' });
            await jest.advanceTimersByTimeAsync(1);
            abort.abort();
            await rejected;
            await jest.advanceTimersByTimeAsync(1000);

            expect(complete).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    it('не принимает malformed tool calls', async () => {
        const provider: ILlmProvider = {
            complete: async () => ({ text: '', toolCalls: 'bad' }) as unknown as ILlmResponse,
        };
        const { bot, tempDir, error } = setup(provider);
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('invalid_response');
    });

    it.each([new Error('нет данных'), new LlmError('нет данных', { kind: 'provider' })])(
        'возвращает ошибку инструмента модели в режиме result (%#)',
        async (failure) => {
            const tool: ILlmTool = {
                name: 'fail',
                execute: () => {
                    throw failure;
                },
            };
            let call = 0;
            const toolContents: string[] = [];
            const provider: ILlmProvider = {
                complete: async (request) => {
                    call += 1;
                    if (call === 1) {
                        return { text: '', toolCalls: [{ id: '1', name: 'fail', arguments: {} }] };
                    }
                    const toolMessage = request.messages.find((message) => message.role === 'tool');
                    toolContents.push(String(toolMessage?.content));
                    return { text: 'Готово' };
                },
            };
            const { bot, tempDir, error } = setup(provider, { tools: [tool] });
            const response = (await bot.run(T_ALISA, getContent())) as IAlisaWebhookResponse;
            await bot.close();
            await removeTestDir(tempDir);

            expect(error()).toBeUndefined();
            expect(call).toBe(2);
            expect(toolContents).toHaveLength(1);
            expect(toolContents[0]).toContain('нет данных');
            expect(response.response?.text).toBe('Готово');
        },
    );

    it.each([new Error('нет данных'), new LlmError('нет данных', { kind: 'provider' })])(
        'прерывает reply при toolError=throw (%#)',
        async (failure) => {
            const tool: ILlmTool = {
                name: 'fail',
                execute: () => {
                    throw failure;
                },
            };
            const provider: ILlmProvider = {
                complete: async () => ({
                    text: '',
                    toolCalls: [{ id: '1', name: 'fail', arguments: {} }],
                }),
            };
            const { bot, tempDir, error } = setup(provider, { tools: [tool], toolError: 'throw' });
            await bot.run(T_ALISA, getContent());
            await bot.close();
            await removeTestDir(tempDir);

            expect(error()).toBeInstanceOf(LlmError);
            expect((error() as LlmError).kind).toBe('tool');
        },
    );

    it('ограничивает число tool-вызовов', async () => {
        const tool: ILlmTool = { name: 'loop', execute: async () => 'ok' };
        const provider: ILlmProvider = {
            complete: async () => ({
                text: '',
                toolCalls: [{ id: String(Math.random()), name: 'loop', arguments: {} }],
            }),
        };
        const { bot, tempDir, error } = setup(provider, {
            tools: [tool],
            maxToolCalls: 1,
            maxIterations: 3,
        });
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('budget');
    });

    it('запускает «печатает» до ответа провайдера и останавливает его после', async () => {
        const tempDir = createTestDir('llmTyping');
        const bot = new Bot();
        bot.setAppConfig({ isLocalStorage: true, json: tempDir });
        bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
        bot.use(new AlisaAdapter());
        let releaseProvider!: (value: ILlmResponse) => void;
        const provider: ILlmProvider = {
            complete: () =>
                new Promise<ILlmResponse>((resolve) => {
                    releaseProvider = resolve;
                }),
        };
        const typing = jest.spyOn(bot, 'typing').mockResolvedValue(true);
        const llm = createLlmConnector({
            provider,
            typing: true,
            typingIntervalMs: 10,
        });
        bot.use(llm.plugin);
        bot.addCommand('ask', ['спроси'], async (_, ctx) => {
            ctx.text = await llm.reply(ctx);
        });

        const running = bot.run(T_ALISA, getContent());
        try {
            await new Promise((resolve) => setTimeout(resolve, 20));
            // Индикатор запущен, пока провайдер ещё не ответил.
            expect(typing).toHaveBeenCalledTimes(1);
            releaseProvider({ text: 'Готово' });
            await running;
            const calls = typing.mock.calls.length;
            // Интервал остановлен: повторных «печатает» после ответа нет.
            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(typing).toHaveBeenCalledTimes(calls);
        } finally {
            releaseProvider?.({ text: 'Готово' });
            await running.catch(() => undefined);
            await bot.close();
            await removeTestDir(tempDir);
        }
    });

    it('внешняя отмена даёт LlmError(aborted)', async () => {
        let captured: unknown;
        const { bot, llm, tempDir } = setup(PROVIDER_OK);
        bot.addCommand('outer', ['внешняя'], async (_, ctx) => {
            const external = new AbortController();
            external.abort();
            try {
                ctx.text = await llm.reply(ctx, undefined, { signal: external.signal });
            } catch (error) {
                captured = error;
                ctx.text = 'Ошибка';
            }
        });

        await bot.run(T_ALISA, getContent('внешняя'));
        await bot.close();
        await removeTestDir(tempDir);

        expect(captured).toBeInstanceOf(LlmError);
        expect((captured as LlmError).kind).toBe('aborted');
    });

    it('complete() передаёт maxOutputTokens и signal провайдеру', async () => {
        const requests: ILlmRequest[] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push(request);
                return { text: 'Ответ' };
            },
        };
        const { bot, llm, tempDir } = setup(provider);

        const response = await llm.complete([{ role: 'user', content: 'привет' }], {
            maxOutputTokens: 42,
        });
        await bot.close();
        await removeTestDir(tempDir);

        expect(response.text).toBe('Ответ');
        expect(requests).toHaveLength(1);
        expect(requests[0]?.maxOutputTokens).toBe(42);
        expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
    });

    it('превышение maxIterations даёт LlmError(budget)', async () => {
        const tool: ILlmTool = { name: 'loop', execute: async () => 'ok' };
        const provider: ILlmProvider = {
            complete: async () => ({
                text: '',
                toolCalls: [{ id: String(Math.random()), name: 'loop', arguments: {} }],
            }),
        };
        const { bot, tempDir, error } = setup(provider, {
            tools: [tool],
            maxToolCalls: 10,
            maxIterations: 2,
        });

        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('budget');
        expect(String((error() as LlmError).message)).toContain('2 итераций');
    });

    it('пустой текущий ввод при непустой истории — LlmError(input)', async () => {
        const state: { input?: string } = {};
        const { bot, tempDir, error } = setup(
            PROVIDER_OK,
            {},
            {
                replyInput: () => state.input,
            },
        );
        // Первый turn наполняет историю пользовательским сообщением.
        await bot.run(T_ALISA, getContent('спроси'));
        state.input = '';
        await bot.run(T_ALISA, getContent('спроси'));
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('input');
    });

    it('повторный одинаковый ввод при выключенной записи входящих не теряется', async () => {
        const requests: ILlmMessage[][] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                return { text: 'Ответ модели' };
            },
        };
        const { bot, history, tempDir } = setup(
            provider,
            {},
            {
                historyOptions: { record: { incoming: false } },
            },
        );
        // Пользовательское сообщение добавлено вручную: повтор того же текста
        // не должен считаться дублем, которого нет в истории.
        await history.append(
            { platform: 'alisa', conversationKey: 'test', userId: 'test' },
            { role: 'user', text: 'спроси' },
        );
        await bot.run(T_ALISA, getContent('спроси'));
        await bot.close();
        await removeTestDir(tempDir);

        const users = requests[0]?.filter((message) => message.role === 'user') ?? [];
        expect(users.map((message) => message.content)).toEqual(['спроси', 'спроси']);
    });

    it('медленное чтение истории обрывается дедлайном reply', async () => {
        const hangingStore = {
            append: (): void => {},
            list: (): Promise<never> => new Promise<never>(() => {}),
            trim: (): void => {},
        };
        const { bot, tempDir, error } = setup(
            PROVIDER_OK,
            {},
            {
                historyOptions: { store: hangingStore },
            },
        );
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('timeout');
    });

    it('медленная запись tool-сообщения не держит reply за дедлайном', async () => {
        const hangingAppendStore = {
            append: (): Promise<never> => new Promise<never>(() => {}),
            list: (): Promise<{
                messages: readonly never[];
                hasMore: boolean;
                nextBefore: null;
            }> => Promise.resolve({ messages: [], hasMore: false, nextBefore: null }),
            trim: (): void => {},
        };
        let call = 0;
        const provider: ILlmProvider = {
            complete: async () => {
                call += 1;
                return call === 1
                    ? {
                          text: '',
                          toolCalls: [{ id: '1', name: 'ping', arguments: {} }],
                      }
                    : { text: 'Ответ модели' };
            },
        };
        const { bot, tempDir, error } = setup(
            provider,
            {
                tools: [{ name: 'ping', execute: async (): Promise<string> => 'pong' }],
                recordToolMessages: true,
            },
            // storeTimeoutMs меньше тестового ожидания close: зависшая запись
            // снимается таймаутом store, а reply уже оборван дедлайном.
            { historyOptions: { store: hangingAppendStore, storeTimeoutMs: 250 } },
        );
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(error()).toBeInstanceOf(LlmError);
        expect((error() as LlmError).kind).toBe('timeout');
    });

    it('tool-результат сериализуется порциями, а не целиком до обрезки', async () => {
        const stringify = jest.spyOn(JSON, 'stringify');
        const readUnused = jest.fn(() => 'лишнее поле');
        const huge = {
            data: 'x'.repeat(100_000),
            nested: { list: Array.from({ length: 1_000 }, (_, index) => index) },
            get unused(): string {
                return readUnused();
            },
        };
        const requests: ILlmMessage[][] = [];
        let call = 0;
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                call += 1;
                return call === 1
                    ? {
                          text: '',
                          toolCalls: [{ id: '1', name: 'big', arguments: {} }],
                      }
                    : { text: 'Ответ модели' };
            },
        };
        const { bot, tempDir } = setup(
            provider,
            {
                tools: [{ name: 'big', execute: async (): Promise<typeof huge> => huge }],
                maxToolResultChars: 50,
            },
            {},
        );
        try {
            await bot.run(T_ALISA, getContent());
        } finally {
            await bot.close();
            await removeTestDir(tempDir);
            stringify.mockRestore();
        }

        const toolMessage = requests[1]?.find((message) => message.role === 'tool');
        expect(toolMessage?.content.length).toBeLessThanOrEqual(50);
        // Полный объект в JSON.stringify не попадал: лимит применяется до сборки строки.
        expect(stringify).not.toHaveBeenCalledWith(huge);
        expect(stringify).not.toHaveBeenCalledWith(huge.nested);
        expect(readUnused).not.toHaveBeenCalled();
    });

    it('toJSON, вернувший undefined, не оставляет оборванный JSON', async () => {
        const value = { skipped: { toJSON: (): undefined => undefined }, kept: 1 };
        const requests: ILlmMessage[][] = [];
        let call = 0;
        const provider: ILlmProvider = {
            complete: async (request) => {
                requests.push([...request.messages]);
                call += 1;
                return call === 1
                    ? {
                          text: '',
                          toolCalls: [{ id: '1', name: 'weird', arguments: {} }],
                      }
                    : { text: 'Ответ модели' };
            },
        };
        const { bot, tempDir } = setup(provider, {
            tools: [{ name: 'weird', execute: async (): Promise<typeof value> => value }],
        });
        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        const toolMessage = requests[1]?.find((message) => message.role === 'tool');
        expect(toolMessage?.content).toBe('{"skipped":null,"kept":1}');
    });

    it.each([7, 8, 9])(
        'обрезка JSON-результата инструмента при лимите %i не разрезает суррогатную пару',
        async (limit) => {
            const value = { a: '😀😀' };
            const requests: ILlmMessage[][] = [];
            let call = 0;
            const provider: ILlmProvider = {
                complete: async (request) => {
                    requests.push([...request.messages]);
                    call += 1;
                    return call === 1
                        ? {
                              text: '',
                              toolCalls: [{ id: '1', name: 'emoji', arguments: {} }],
                          }
                        : { text: 'Ответ модели' };
                },
            };
            const { bot, tempDir } = setup(provider, {
                tools: [{ name: 'emoji', execute: async (): Promise<typeof value> => value }],
                maxToolResultChars: limit,
            });
            try {
                await bot.run(T_ALISA, getContent());
            } finally {
                await bot.close();
                await removeTestDir(tempDir);
            }

            const content = requests[1]?.find((message) => message.role === 'tool')?.content ?? '';
            expect(content.length).toBeLessThanOrEqual(limit);
            expect(hasLoneSurrogate(content)).toBe(false);
        },
    );
});

/**
 * Есть ли в строке одиночный суррогат UTF-16 (разорванная пара).
 * @param value Проверяемая строка
 * @returns true при одиночном старшем или младшем суррогате
 */
function hasLoneSurrogate(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(i + 1);
            if (next < 0xdc00 || next > 0xdfff) {
                return true;
            }
            i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}
