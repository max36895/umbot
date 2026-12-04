import { Bot } from 'umbot';
import type { IWebhookEventResult } from 'umbot';
import { AlisaAdapter } from 'umbot/plugins';
import { authGuard, ipFilter, maintenance, requestId } from 'umbot/middleware';

/**
 * Встроенные middleware на одном экране: authGuard, maintenance, ipFilter,
 * requestId. Все проверки идут через `webhookEvent`, поэтому демо офлайновое
 * и детерминированное: IP клиента передаётся явно, ответ API не нужен.
 *
 * Порядок `bot.use(...)` = порядок выполнения: middleware, зарегистрированное
 * раньше, может остановить цепочку до следующих.
 */
const quiet = { log: (): void => {}, warn: (): void => {}, error: (): void => {} };
let updateId = 0;

function makeBot(): Bot {
    const bot = new Bot();
    bot.setLogger(quiet);
    bot.use(new AlisaAdapter());
    bot.setAppConfig({ json: './data', error_log: './logs' });
    bot.addCommand('привет', ['привет'], (_, ctx) => {
        ctx.text =
            `OK: user=${String(ctx.userId)}, ` +
            `requestId=${String(ctx.platformOptions.requestId ?? '—')}`;
    });
    return bot;
}

/** Запрос Алисы от указанного пользователя. */
function alisaRequest(userId: string, text = 'привет'): string {
    updateId += 1;
    return JSON.stringify({
        meta: {
            client_id: 'yandex.searchplugin.demo',
            session_id: 'demo-session',
            user_id: userId,
            interfaces: {},
            locale: 'ru-RU',
            timezone: 'UTC',
        },
        session: {
            message_id: updateId,
            session_id: 'demo-session',
            skill_id: 'demo-skill',
            user_id: userId,
            new: updateId === 1,
        },
        request: {
            command: text,
            original_utterance: text,
            type: 'SimpleUtterance',
        },
        version: '1.0',
    });
}

interface IAlisaReply {
    response?: { text?: string };
}

/** Текст ответа Алисы из результата webhookEvent. */
function replyText(result: IWebhookEventResult): string {
    if (result.body && typeof result.body === 'object') {
        return (result.body as IAlisaReply).response?.text ?? '';
    }
    return String(result.body ?? '');
}

async function call(
    bot: Bot,
    userId: string,
    clientIp?: string,
): Promise<{ status: number; text: string }> {
    const result = await bot.webhookEvent(alisaRequest(userId), {}, clientIp);
    return { status: result.statusCode, text: replyText(result) };
}

async function main(): Promise<void> {
    // ===== authGuard: проверка прав на синтетических запросах =====
    {
        const bot = makeBot();
        // Запросы формирует демо. На публичном вебхуке ID из тела требует подтверждения личности.
        bot.use(
            authGuard((ctx) => ctx.userId === 'admin', {
                deniedText: 'Нет доступа: authGuard.',
            }),
        );
        console.log('--- authGuard ---');
        console.log('admin:', await call(bot, 'admin'));
        console.log('guest:', await call(bot, 'guest'));
        await bot.close();
    }

    // ===== maintenance: переключаемый режим «на обслуживании» =====
    {
        const bot = makeBot();
        let isDown = true;
        bot.use(
            maintenance(() => isDown, {
                message: 'Бот обновляется, вернитесь через минуту.',
            }),
        );
        console.log('--- maintenance ---');
        console.log('во время обслуживания:', await call(bot, 'user-1'));
        isDown = false; // миграция закончилась — проверка на следующем запросе
        console.log('после обслуживания:', await call(bot, 'user-1'));
        await bot.close();
    }

    // ===== ipFilter: белый список сетей (IP передаёт webhookEvent) =====
    {
        const bot = makeBot();
        bot.use(
            ipFilter({
                whitelist: ['10.0.0.0/8'],
                deniedText: 'Forbidden: ipFilter.',
            }),
        );
        console.log('--- ipFilter ---');
        console.log('10.1.2.3:', await call(bot, 'user-1', '10.1.2.3'));
        console.log('203.0.113.9:', await call(bot, 'user-1', '203.0.113.9'));
        await bot.close();
    }

    // ===== requestId: сквозной ID запроса для логов и трейсинга =====
    {
        const bot = makeBot();
        bot.use(requestId());
        console.log('--- requestId ---');
        console.log('запрос 1:', await call(bot, 'user-1'));
        console.log('запрос 2:', await call(bot, 'user-1'));
        await bot.close();
    }
}

void main().catch((error: unknown) => {
    console.error('[ошибка]', error);
    process.exitCode = 1;
});
