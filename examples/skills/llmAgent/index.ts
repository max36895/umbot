import { BotTest, IBotTestParams } from 'umbot/test';
import {
    createLlmConnector,
    createMessageHistory,
    MemoryMessageHistoryStore,
} from 'umbot/extPlugins';
import type { ILlmProvider, ILlmTool } from 'umbot/extPlugins';
import skillDefaultConfig from '../../config/skillDefaultConfig';
import { DemoAdapter } from '../streaming/DemoPlatform/DemoAdapter';

/**
 * История + LLM-агент без сети: mock-провайдер отвечает детерминированно,
 * инструмент `weather` показывает tool-цикл, история хранится в памяти.
 *
 * Реальный провайдер (OpenAI-совместимый) и store — в `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm` и
 * `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history`.
 */
const bot = new BotTest();
bot.use(new DemoAdapter());
bot.setAppConfig(skillDefaultConfig());

const history = createMessageHistory({
    store: new MemoryMessageHistoryStore(),
    maxMessages: 20,
    trimEvery: 4,
});
bot.use(history.plugin);

const weatherTool: ILlmTool = {
    name: 'weather',
    description: 'Погода в городе',
    parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
    },
    execute: (args) => {
        const city = (args as { city?: string }).city ?? 'Москва';
        return { city, temp: 20, summary: 'ясно' };
    },
};

const provider: ILlmProvider = {
    async complete(request) {
        const last = request.messages[request.messages.length - 1];
        if (last?.role === 'tool') {
            return { text: `Погода: ${last.content}` };
        }
        const user = [...request.messages].reverse().find((message) => message.role === 'user');
        if (user?.content.toLowerCase().includes('погода')) {
            return {
                text: '',
                toolCalls: [{ id: 'weather-1', name: 'weather', arguments: { city: 'Москва' } }],
            };
        }
        return { text: `Эхо модели: ${user?.content ?? ''}` };
    },
};

const llm = createLlmConnector({
    provider,
    history,
    system: 'Ты — демонстрационный ассистент. Отвечай кратко.',
    tools: [weatherTool],
    timeoutMs: 5000,
    typing: false, // демо-платформа не умеет «печатает»
});
bot.use(llm.plugin);

// Специфичные команды регистрируем раньше общего «привет»: побеждает
// команда, зарегистрированная первой, поэтому «спроси привет» уйдёт в
// «спроси», а не в welcome по слову «привет».
bot.addCommand('спроси', ['спроси'], async (_, ctx) => {
    ctx.text = await llm.reply(ctx);
});

bot.addCommand('погода', ['погода'], async (_, ctx) => {
    ctx.text = await llm.reply(ctx, 'Какая погода в Москве?');
});

bot.addCommand('история', ['история'], async (_, ctx) => {
    const page = await history.list(ctx, { limit: 10 });
    ctx.text =
        page.messages.map((message) => `${message.role}: ${message.text}`).join('\n') ||
        'История пока пуста.';
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text = 'Команды: "спроси <текст>", "погода", "история".';
});

bot.addCommand('exit', [/^пока$/], (_, ctx) => {
    ctx.isEnd = true;
    ctx.text = 'Пока!';
});

const params: IBotTestParams = {
    isShowResult: true,
    isShowStorage: false,
    isShowTime: true,
};
bot.test(params).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
