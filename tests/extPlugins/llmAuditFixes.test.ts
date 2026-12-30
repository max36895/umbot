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

describe('createLlmConnector: ключ memo аргументов инструмента', () => {
    it.each(['циклические', 'с собственным ключом __proto__'] as const)(
        'разные аргументы (%s) выполняются отдельно',
        async (scenario) => {
            const tempDir = createTestDir('llm-cyclic');
            const bot = new Bot();
            bot.setAppConfig({ isLocalStorage: true, json: tempDir });
            bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
            bot.use(new AlisaAdapter());
            const history = createMessageHistory({ store: new MemoryMessageHistoryStore() });
            bot.use(history.plugin);

            const execute = jest.fn(async (args: unknown) =>
                scenario === 'циклические'
                    ? String((args as { x: number }).x)
                    : String((args as { __proto__: { id: number } }).__proto__.id),
            );
            const tool: ILlmTool = { name: 'ping', execute };
            const first: Record<string, unknown> = { x: 1 };
            first.self = first;
            const second: Record<string, unknown> = { x: 2 };
            second.self = second;
            const argumentsList: unknown[] =
                scenario === 'циклические'
                    ? [first, second]
                    : [
                          JSON.parse('{"__proto__":{"id":1},"nested":[{"a":1,"b":2}]}'),
                          JSON.parse('{"__proto__":{"id":2},"nested":[{"a":1,"b":2}]}'),
                          JSON.parse('{"nested":[{"b":2,"a":1}],"__proto__":{"id":2}}'),
                      ];
            const toolOutputs: string[] = [];
            let call = 0;
            const provider: ILlmProvider = {
                complete: async (request): Promise<ILlmResponse> => {
                    call += 1;
                    if (call === 1) {
                        return {
                            text: '',
                            toolCalls: argumentsList.map((args, index) => ({
                                id: String(index),
                                name: 'ping',
                                arguments: args,
                            })),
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
            expect(toolOutputs).toEqual(scenario === 'циклические' ? ['1', '2'] : ['1', '2', '2']);
        },
    );
});
