import { Request } from 'umbot';
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import skillDefaultConfig from '../../config/skillDefaultConfig';
import { StandardController } from './controller/StandardController';

const bot = new BotTest();
bot.use(fullPlatforms);
bot.setAppConfig(skillDefaultConfig());
bot.initBotController(StandardController);

const appContext = bot.getAppContext();
const MOCK_URL = 'https://api.example.com/ping';

/**
 * Подменяем встроенный HTTP-клиент (глобальный fetch) своей функцией:
 * здесь можно добавить retry, тайм-ауты, tracing или мок для тестов.
 * Запросы framework'а (адаптеры, Request, sendDocument) пойдут через неё.
 */
appContext.httpClient = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    console.log(`[http-client] ${init?.method ?? 'GET'} ${url}`);
    if (url === MOCK_URL) {
        // Офлайн-мок: демонстрационный API отвечает без сети.
        return new Response(JSON.stringify({ ok: true, service: 'demo' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    }
    // Остальные запросы уходят в настоящий fetch.
    return fetch(input, init);
};

/**
 * Показывает, что встроенный Request использует подменённый клиент:
 * в консоли появится строка [http-client], а ответ придёт от мока.
 */
bot.addCommand('запрос', ['запрос'], async (_, ctx) => {
    const res = await new Request(ctx.appContext).send<{ ok: boolean; service: string }>(MOCK_URL);
    ctx.text = res.status
        ? `Ответ API: ${JSON.stringify(res.data)}`
        : `Ошибка запроса: ${String(res.err)}`;
});

// Добавляем команду для выхода
bot.addCommand('exit', [/^пока$/], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Пока, пока!';
});

bot.test().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
