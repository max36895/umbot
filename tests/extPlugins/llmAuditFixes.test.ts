/**
 * Регрессия аудита 24.12.2026: несериализуемые аргументы tool call не
 * совпадают по ключу memo и выполняются отдельно.
 */
import { Bot } from '../../src';
import { AlisaAdapter, T_ALISA } from '../../src/plugins';
import {
    createLlmConnector,
    createMessageHistory,
    MemoryMessageHistoryStore,
} from '../../src/extPlugins';
import type { ILlmProvider, ILlmResponse, ILlmTool } from '../../src/extPlugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

function getContent(): string {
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
            command: 'спроси',
            original_utterance: 'спроси',
            nlu: {},
            type: 'SimpleUtterance',
        },
        state: { session: {} },
        version: '1.0',
    });
}

describe('createLlmConnector: memo не склеивает несериализуемые аргументы', () => {
    it('два циклических вызова одного инструмента выполняются оба', async () => {
        const tempDir = createTestDir('llm-cyclic');
        const bot = new Bot();
        bot.setAppConfig({ isLocalStorage: true, json: tempDir });
        bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
        bot.use(new AlisaAdapter());
        const history = createMessageHistory({ store: new MemoryMessageHistoryStore() });
        bot.use(history.plugin);

        const execute = jest.fn(async (args: unknown) => String((args as { x: number }).x));
        const tool: ILlmTool = { name: 'ping', execute };
        const first: Record<string, unknown> = { x: 1 };
        first.self = first;
        const second: Record<string, unknown> = { x: 2 };
        second.self = second;
        const toolOutputs: string[] = [];
        let call = 0;
        const provider: ILlmProvider = {
            complete: async (request): Promise<ILlmResponse> => {
                call += 1;
                if (call === 1) {
                    return {
                        text: '',
                        toolCalls: [
                            { id: '1', name: 'ping', arguments: first },
                            { id: '2', name: 'ping', arguments: second },
                        ],
                    };
                }
                for (const message of request.messages) {
                    if (message.role === 'tool') {
                        toolOutputs.push(String(message.content));
                    }
                }
                return { text: 'Готово' };
            },
        };
        const llm = createLlmConnector({
            provider,
            history,
            typing: false,
            timeoutMs: 100,
            retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 5 },
            tools: [tool],
        });
        bot.use(llm.plugin);
        bot.addCommand('ask', ['спроси'], async (_, ctx) => {
            ctx.text = await llm.reply(ctx);
        });

        await bot.run(T_ALISA, getContent());
        await bot.close();
        await removeTestDir(tempDir);

        expect(execute).toHaveBeenCalledTimes(2);
        expect(toolOutputs).toEqual(['1', '2']);
    });
});
