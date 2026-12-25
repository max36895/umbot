import { Request } from 'umbot';
import type { THttpClient } from 'umbot';
import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms, outboundRetry } from 'umbot/plugins';
import skillDefaultConfig from '../../config/skillDefaultConfig';

const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });

/**
 * «API» с временными 429 и постоянным лимитом. Счётчики попыток позволяют
 * увидеть, что повтор делает плагин, а не команда.
 */
let flakyAttempts = 0;
let limitedAttempts = 0;
const flakyClient: THttpClient = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/flaky')) {
        flakyAttempts += 1;
        if (flakyAttempts < 3) {
            return json({ error: 'Too Many Requests', retry_after: 0 }, 429);
        }
        return json({ ok: true, attempt: flakyAttempts });
    }
    if (url.includes('/always-limited')) {
        limitedAttempts += 1;
        return json({ error: 'Too Many Requests', retry_after: 0 }, 429);
    }
    return json({ ok: true });
};

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем все доступные платформы
bot.setAppConfig(skillDefaultConfig());
// Клиент настраивается ДО плагина: outboundRetry оборачивает тот, что был
// установлен на момент bot.use(outboundRetry(...)).
bot.getAppContext().httpClient = flakyClient;
bot.use(
    outboundRetry({
        maxAttempts: 3, // включая первую; 1 — повторов нет
        baseDelayMs: 10, // пауза без Retry-After
        maxDelayMs: 100, // потолок паузы
    }),
);

bot.addCommand('welcome', ['привет'], (_, ctx) => {
    ctx.text = 'Команды: "запрос" (временный 429), "лимит" (постоянный 429).';
});

// Временный лимит: плагин повторяет 429 и возвращает успех с третьей попытки.
bot.addCommand('flaky', ['запрос'], async (_, ctx) => {
    flakyAttempts = 0; // повторный запуск команды начинает сценарий заново
    const res = await new Request(ctx.appContext).send<{ ok: boolean; attempt: number }>(
        'https://api.example.com/flaky',
    );
    ctx.text = res.status
        ? `Успех на попытке ${String(res.data?.attempt)}; всего попыток: ${flakyAttempts}.`
        : `Отказ после ${flakyAttempts} попыток: HTTP ${String(res.httpStatus)}.`;
});

// Постоянный лимит: после maxAttempts отказ возвращается вызывающему коду.
bot.addCommand('limited', ['лимит'], async (_, ctx) => {
    limitedAttempts = 0;
    const res = await new Request(ctx.appContext).send('https://api.example.com/always-limited');
    ctx.text = res.status
        ? 'Неожиданный успех.'
        : `Отказ: HTTP ${String(res.httpStatus)}, попыток: ${limitedAttempts}. ` +
          `Вызывающий код решает, повторять ли позже.`;
});

// Добавляем команду для выхода
bot.addCommand('exit', [/^пока$/], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Пока, пока!';
});

/**
 * Отображаем ответ навыка в консоли.
 */
const params: IBotTestParams = {
    isShowResult: true,
    isShowStorage: false,
    isShowTime: true,
};
bot.test(params).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
