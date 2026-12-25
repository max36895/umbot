import { Bot, type THttpClient } from '../../src';
import { TelegramAdapter } from '../../src/plugins';
import { replayConversation, type IReplayResult, type IReplayStep } from '../../src/test';
import fixture from './fixtures/conversation.json';

const quiet = { log: (): void => {}, warn: (): void => {}, error: (): void => {} };
const reply: THttpClient = async () =>
    new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));

function createBot(): Bot {
    const bot = new Bot();
    bot.setLogger(quiet);
    bot.setAppConfig({ isLocalStorage: true });
    bot.use(new TelegramAdapter('test-token'));
    return bot;
}

function sentBody(result: IReplayResult): unknown {
    const message = result.outgoing.find((request) => request.url.endsWith('/sendMessage'));
    return message ? JSON.parse(String(message.body)) : null;
}

describe('replayConversation', () => {
    it('изолирует акторов и чаты, продолжает форму, дедуплицирует callback и повторяется на новом Bot', async () => {
        jest.useFakeTimers({ doNotFake: ['performance', 'nextTick', 'setImmediate'] });
        const realFetch = jest
            .spyOn(globalThis, 'fetch')
            .mockRejectedValue(new Error('сеть запрещена'));
        const runs: IReplayResult[][] = [];
        try {
            for (let run = 0; run < 2; run++) {
                const bot = createBot();
                const originalClient = bot.getAppContext().httpClient;
                const effects: unknown[] = [];
                bot.addForm('profile', {
                    fields: [{ name: 'label', prompt: 'Метка?' }],
                    onComplete: (ctx, answers) => {
                        ctx.userData.label = answers.label;
                        ctx.text = `Готово: ${answers.label}`;
                        effects.push({
                            user: ctx.userId,
                            chat: ctx.chatId,
                            label: answers.label,
                            time: Date.now(),
                        });
                    },
                });
                bot.addCommand('start', ['начать'], (_text, ctx) => {
                    bot.startForm(ctx, 'profile');
                });
                bot.addCommand('hello', ['привет'], (_text, ctx) => {
                    ctx.text = 'Привет';
                });
                bot.addEvent('callback', (ctx) => {
                    effects.push({ callback: ctx.payload, label: ctx.userData.label });
                    ctx.text = 'Подтверждено';
                });
                try {
                    const results = await replayConversation(bot, fixture, {
                        httpClient: reply,
                        beforeStep: (_step, index) => {
                            jest.setSystemTime(1_800_000_000_000 + index * 1000);
                        },
                        afterStep: (result, index) => {
                            expect(result.response.statusCode).toBe(200);
                            expect(effects).toHaveLength(index < 3 ? 0 : index < 4 ? 1 : 2);
                        },
                    });
                    expect(results.map(sentBody)).toEqual([
                        expect.objectContaining({ chat_id: -1001, text: 'Метка?' }),
                        expect.objectContaining({ chat_id: -1002, text: 'Привет' }),
                        expect.objectContaining({ chat_id: -1001, text: 'Привет' }),
                        expect.objectContaining({ chat_id: -1001, text: 'Готово: участник' }),
                        expect.objectContaining({ chat_id: -1001, text: 'Подтверждено' }),
                        null,
                    ]);
                    expect(effects).toEqual([
                        { user: 101, chat: -1001, label: 'участник', time: 1_800_000_003_000 },
                        { callback: 'confirm', label: 'участник' },
                    ]);
                    expect(results[5]?.outgoing).toEqual([]);
                    expect(bot.getAppContext().httpClient).toBe(originalClient);
                    runs.push(results);
                } finally {
                    await bot.close();
                }
            }
            expect(runs[0]).toEqual(runs[1]);
            expect(realFetch).not.toHaveBeenCalled();
        } finally {
            realFetch.mockRestore();
            jest.useRealTimers();
        }
    });

    it('сохраняет отрицательные HTTP-ответы и поддерживает пустой сценарий', async () => {
        const bot = createBot();
        const httpClient = jest.fn(reply);
        try {
            expect(await replayConversation(bot, [], { httpClient })).toEqual([]);
            const result = await replayConversation(bot, [{ name: 'битый JSON', body: '{' }], {
                httpClient,
            });
            expect(result[0]?.response).toEqual({ statusCode: 400, body: 'Invalid JSON' });
            expect(httpClient).not.toHaveBeenCalled();
        } finally {
            await bot.close();
        }
    });

    it.each(['beforeStep', 'afterStep'] as const)(
        'ошибка %s сохраняет причину и восстанавливает клиент',
        async (hook) => {
            const bot = createBot();
            const original = bot.getAppContext().httpClient;
            const cause = new Error('проверка сценария');
            try {
                await expect(
                    replayConversation(bot, fixture.slice(0, 1), {
                        httpClient: reply,
                        [hook]: () => {
                            throw cause;
                        },
                    }),
                ).rejects.toMatchObject({
                    message: 'replayConversation: шаг 1 «форма в чате A».',
                    cause,
                });
                expect(bot.getAppContext().httpClient).toBe(original);
                await expect(replayConversation(bot, [], { httpClient: reply })).resolves.toEqual(
                    [],
                );
            } finally {
                await bot.close();
            }
        },
    );

    it('отклоняет пересекающиеся replay на одном Bot без повреждения клиента', async () => {
        const bot = createBot();
        const original = bot.getAppContext().httpClient;
        let resume!: () => void;
        const gate = new Promise<void>((resolve) => {
            resume = resolve;
        });
        const steps: IReplayStep[] = [{ name: 'пустое тело', body: null }];
        const first = replayConversation(bot, steps, { httpClient: reply, beforeStep: () => gate });
        try {
            await expect(replayConversation(bot, steps, { httpClient: reply })).rejects.toThrow(
                'отдельный Bot',
            );
        } finally {
            resume();
            await first;
            expect(bot.getAppContext().httpClient).toBe(original);
            await bot.close();
        }
    });
});
