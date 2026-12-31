import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

/**
 * Serverless-режим: `bot.webhookEvent` принимает тело вебхука напрямую и
 * возвращает HTTP-ответ — без собственного сервера. Это тот же разбор,
 * подпись, дедупликация и состояние, что у `webhookHandle`, но вызывается
 * из обработчика облачной функции.
 *
 * Для Express/Fastify/собственного HTTP-сервера используйте `webhookHandle`
 * (он читает IncomingMessage) или `bot.start()` — встроенный сервер.
 */
const bot = new Bot();
bot.use(fullPlatforms);
bot.setAppConfig({
    json: './data',
    error_log: './logs',
});
bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text = 'Привет из serverless-обработчика! Команда "помощь" — что я умею.';
    ctx.buttons.addBtn('Помощь');
});
bot.addCommand('помощь', ['помощь'], (_, ctx) => {
    ctx.text = 'Я отвечаю на вебхуки без HTTP-сервера: webhookEvent → ответ функции.';
});

/** Один запрос Алисы: новый диалог и следующий шаг. */
const alisaRequest = (messageId: number, command: string): string =>
    JSON.stringify({
        meta: {
            // client_id с yandex.searchplugin — однозначный признак Алисы,
            // иначе адаптер предупреждает о неоднозначности Алиса/Маруся.
            client_id: 'yandex.searchplugin.demo',
            session_id: 'demo-session',
            user_id: 'demo-user',
            interfaces: {},
            locale: 'ru-RU',
            timezone: 'UTC',
        },
        session: {
            message_id: messageId,
            session_id: 'demo-session',
            skill_id: 'demo-skill',
            user_id: 'demo-user',
            new: messageId === 0,
        },
        request: {
            command,
            original_utterance: command,
            type: 'SimpleUtterance',
        },
        version: '1.0',
    });

async function main(): Promise<void> {
    // Тот же вызов выполняет облачная функция: тело + заголовки (+ IP клиента
    // для ipFilter, + { method, url } для ingress form-urlencoded/GET-challenge).
    const first = await bot.webhookEvent(alisaRequest(0, 'привет'), {});
    console.log('[webhookEvent #1] status:', first.statusCode);
    console.log('[webhookEvent #1] body:', first.body);

    const second = await bot.webhookEvent(alisaRequest(1, 'помощь'), {});
    console.log('[webhookEvent #2] status:', second.statusCode);
    console.log('[webhookEvent #2] body:', second.body);

    await bot.close();
}

void main().catch((error: unknown) => {
    console.error('[ошибка]', error);
    process.exitCode = 1;
});
