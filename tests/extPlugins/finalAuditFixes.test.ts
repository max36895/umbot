/**
 * Регрессионные тесты финальных исправлений: история сообщений, LLM-бюджет по оценке
 * входа и предзагрузка медиа для MAX.
 */
import { AppContext, BaseBotController, Bot, ImageTokens, SoundTokens } from '../../src';
import { MaxRequest, TelegramRequest, T_MAX_APP, T_TELEGRAM } from '../../src/plugins';
import { Preload } from '../../src/Preload';
import { createLlmConnector, createMessageHistory } from '../../src/extPlugins';
import type {
    IHistoryMessage,
    IHistoryScope,
    IMessageHistory,
    IMessageHistoryStore,
    ILlmMessage,
    ILlmProvider,
} from '../../src/extPlugins';

const logger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };
const SCOPE: IHistoryScope = { platform: 'alisa', conversationKey: 'test', userId: 'test' };

describe('MessageHistory: строгий append', () => {
    it('ручной append пробрасывает ошибку store и восстанавливает очередь', async () => {
        let fail = true;
        const stored: IHistoryMessage[] = [];
        const store: IMessageHistoryStore = {
            append: (_scope, messages) => {
                if (fail) {
                    throw new Error('store fail');
                }
                stored.push(...messages);
            },
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store });
        const bot = new Bot();
        bot.setLogger(logger);
        bot.use(history.plugin);
        await expect(history.append(SCOPE, { role: 'user', text: 'первое' })).rejects.toThrow(
            'store fail',
        );
        fail = false;
        await expect(
            history.append(SCOPE, { role: 'user', text: 'второе' }),
        ).resolves.toBeUndefined();
        expect(stored.map((item) => item.text)).toEqual(['второе']);
        await bot.close();
    });

    it('ручной append уважает storeTimeoutMs и отклоняется по таймауту', async () => {
        const store: IMessageHistoryStore = {
            append: () => new Promise<void>(() => {}),
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, storeTimeoutMs: 20 });
        const bot = new Bot();
        bot.setLogger(logger);
        bot.use(history.plugin);
        await expect(history.append(SCOPE, { role: 'user', text: 'x' })).rejects.toThrow(
            'не ответил за 20 мс',
        );
        await bot.close();
    });
});

describe('LLM-коннектор: бюджет разговора считает вход без usage', () => {
    it('длинный ввод без usage исчерпывает maxTokensPerConversation за два хода', async () => {
        const context = new AppContext();
        context.setLogger(logger);
        const controller = new BaseBotController(context);
        controller.appType = 'alisa';
        controller.userId = 'u1';
        const provider: ILlmProvider = {
            complete: async () => ({ text: 'ok' }),
        };
        const llm = createLlmConnector({
            provider,
            typing: false,
            timeoutMs: 1000,
            retry: { attempts: 1 },
            budget: { maxTokensPerConversation: 150 },
        });
        const input = 'x'.repeat(400);
        await expect(llm.reply(controller, input)).resolves.toBe('ok');
        await expect(llm.reply(controller, input)).rejects.toMatchObject({
            kind: 'budget',
        });
    });
});

describe('LLM-коннектор: повторный ввод при своём store без признака hasCurrentIncoming', () => {
    it('добавляет текущий ввод после ответа ассистента, даже если текст совпал', async () => {
        const context = new AppContext();
        context.setLogger(logger);
        const controller = new BaseBotController(context);
        controller.appType = 'alisa';
        controller.userId = 'u2';
        const captured: ILlmMessage[][] = [];
        const provider: ILlmProvider = {
            complete: async (request) => {
                captured.push([...request.messages]);
                return { text: 'ok' };
            },
        };
        const history = {
            latest: async (): Promise<IHistoryMessage[]> => [
                { id: '1', role: 'user', text: 'да', at: 1 },
                { id: '2', role: 'assistant', text: 'Прошлый ответ', at: 2 },
            ],
            append: async (): Promise<void> => {},
        } as unknown as IMessageHistory;
        const llm = createLlmConnector({
            provider,
            history,
            typing: false,
            timeoutMs: 1000,
            retry: { attempts: 1 },
        });
        await expect(llm.reply(controller, 'да')).resolves.toBe('ok');
        const messages = captured[0] ?? [];
        expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'да' });
        expect(messages.filter((item) => item.role === 'user')).toHaveLength(2);
    });
});

describe('Preload: ключ токена MAX — max_app', () => {
    class ProbePreload extends Preload {
        public platforms(platforms: Parameters<Preload['loadImages']>[1]): string[] {
            return this._getPlatforms(platforms);
        }
    }

    it('кэш Telegram исключает повторную отправку, MAX получает токен аудио', async () => {
        const context = new AppContext();
        context.setLogger(logger);
        context.appConfig.tokens.telegram = { token: 'test' };
        context.appConfig.tokens.max_app = { token: 'test' };
        const preload = new Preload(context);
        const photo = jest.spyOn(TelegramRequest.prototype, 'sendPhoto').mockResolvedValue(null);
        const audio = jest.spyOn(TelegramRequest.prototype, 'sendAudio').mockResolvedValue(null);
        jest.spyOn(ImageTokens.prototype, 'whereOne').mockImplementation(async function (
            this: ImageTokens,
        ) {
            this.imageToken = 'img';
            return true;
        });
        jest.spyOn(SoundTokens.prototype, 'whereOne').mockImplementation(async function (
            this: SoundTokens,
        ) {
            this.soundToken = 'snd';
            return this.platform === T_TELEGRAM;
        });
        jest.spyOn(MaxRequest.prototype, 'upload').mockResolvedValue({
            token: 'max',
            url: 'https://example.org',
        });
        try {
            const opts = { telegramUseId: 1 };
            expect(await Promise.all(preload.loadImages(['pic'], [T_TELEGRAM], opts))).toEqual([
                'img',
            ]);
            expect(await Promise.all(preload.loadSounds(['sound'], [T_TELEGRAM], opts))).toEqual([
                'snd',
            ]);
            expect(photo).not.toHaveBeenCalled();
            expect(audio).not.toHaveBeenCalled();
            expect(await Promise.all(preload.loadSounds(['sound'], [T_MAX_APP]))).toEqual(['max']);
        } finally {
            jest.restoreAllMocks();
        }
    });

    it('находит max_app по tokens.max_app и не ищет tokens.max', () => {
        const context = new AppContext();
        context.setLogger(logger);
        context.appConfig.tokens.max_app = { token: 'max-token' } as never;
        const preload = new ProbePreload(context);
        expect(preload.platforms([T_MAX_APP, T_TELEGRAM])).toEqual([T_MAX_APP]);

        const oldContext = new AppContext();
        oldContext.setLogger(logger);
        oldContext.appConfig.tokens.max = { token: 'old-token' } as never;
        expect(new ProbePreload(oldContext).platforms([T_MAX_APP])).toEqual([]);
    });
});
