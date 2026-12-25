import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import {
    BotTest,
    replayConversation,
    runAdapterConformance,
    type IBotTestOutgoingRequest,
    type IReplayStep,
} from 'umbot/test';

/**
 * Инструменты тестирования umbot без сети и Jest:
 * 1) replayConversation — воспроизведение native-сценария через webhookEvent
 *    с настоящими адаптером, формой и разговорным состоянием;
 * 2) runAdapterConformance — offline-набор проверок контракта адаптера;
 * 3) BotTest.simulate — один запрос с деталями и перехватом исходящих HTTP.
 *
 * Сценарий — маленький бот-кофейня: два актора, форма из двух полей и повтор
 * уже доставленного update (дедупликация).
 */
const quiet = { log: (): void => {}, warn: (): void => {}, error: (): void => {} };

const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });

/** Ответы Telegram API: message_id нужен для исходящих вызовов и правок. */
const httpClient = async (): Promise<Response> => json({ ok: true, result: { message_id: 1 } });

function makeAppBot(): Bot {
    const bot = new Bot();
    bot.setLogger(quiet);
    bot.setAppConfig({
        isLocalStorage: true,
        tokens: { telegram: { token: '1:test' } },
    });
    bot.use(new TelegramAdapter());
    bot.addCommand('привет', ['привет'], (_, ctx) => {
        ctx.text = `Привет, ${String(ctx.userId)}!`;
    });
    bot.addCommand('заказ', ['заказ'], (_, ctx) => {
        bot.startForm(ctx, 'order');
    });
    bot.addForm('order', {
        fields: [
            { name: 'drink', prompt: 'Какой напиток?' },
            { name: 'name', prompt: 'На чьё имя?' },
        ],
        onComplete: (ctx, answers) => {
            ctx.text = `Заказ: ${String(answers.drink)} для ${String(answers.name)}.`;
        },
    });
    return bot;
}

function update(userId: number, chatId: number, updateId: number, text: string): object {
    return {
        update_id: updateId,
        message: {
            message_id: updateId,
            from: { id: userId, is_bot: false, first_name: 'Тест' },
            chat: { id: chatId, type: 'private' },
            date: 1_800_000_000,
            text,
        },
    };
}

/** Текст sendMessage из исходящих запросов шага. */
function sentText(requests: readonly IBotTestOutgoingRequest[]): string {
    const message = requests.find((request) => request.url.endsWith('/sendMessage'));
    if (!message) {
        return '—';
    }
    try {
        const body = typeof message.body === 'string' ? JSON.parse(message.body) : message.body;
        return String((body as { text?: unknown } | null)?.text ?? '—');
    } catch {
        return '—';
    }
}

async function main(): Promise<void> {
    console.log('=== replayConversation: два актора, форма, повтор update ===');
    const bot = makeAppBot();
    const steps: IReplayStep[] = [
        { name: 'актор 42: привет', body: JSON.stringify(update(42, 42, 1, 'привет')) },
        { name: 'актор 42: заказ', body: JSON.stringify(update(42, 42, 2, 'заказ')) },
        { name: 'актор 42: напиток', body: JSON.stringify(update(42, 42, 3, 'кофе')) },
        { name: 'актор 42: имя', body: JSON.stringify(update(42, 42, 4, 'Иван')) },
        { name: 'актор 7: привет', body: JSON.stringify(update(7, 7, 5, 'привет')) },
        // Тот же update_id, что у первого шага: платформа повторила доставку.
        { name: 'повтор шага 1', body: JSON.stringify(update(42, 42, 1, 'привет')) },
    ];
    try {
        const results = await replayConversation(bot, steps, { httpClient });
        for (const result of results) {
            console.log(
                `${result.name}: HTTP ${result.response.statusCode}, ` +
                    `исходящих ${result.outgoing.length}, «${sentText(result.outgoing)}»`,
            );
        }
    } finally {
        await bot.close();
    }

    console.log('\n=== runAdapterConformance: контракт TelegramAdapter ===');
    const report = await runAdapterConformance({
        adapter: new TelegramAdapter('1:test'),
        createAdapter: () => new TelegramAdapter('1:test'),
        fixtures: {
            text: { body: JSON.stringify(update(42, 42, 100, 'привет')) },
        },
    });
    console.log(`adapter: ${report.adapter}`);
    console.log(`passed: ${report.passed.join(', ') || '—'}`);
    console.log(`skipped: ${report.skipped.length}`);
    console.log(`failed: ${report.failed.length}`);
    if (report.failed.length) {
        console.log(JSON.stringify(report.failed, null, 2));
        process.exitCode = 1;
    }

    console.log('\n=== BotTest.simulate: withDetails + captureOutgoing ===');
    const testBot = new BotTest();
    testBot.setLogger(quiet);
    testBot.use(new TelegramAdapter('1:test'));
    testBot.addCommand('отправь', ['отправь'], async (_, ctx) => {
        ctx.buttons.addBtn('Готово');
        await testBot.sendTo(ctx, 'Уходит через API');
        ctx.text = 'Отправлено';
    });
    try {
        const details = await testBot.simulate('отправь', {
            platform: 'telegram',
            userId: '42',
            captureOutgoing: true,
            withDetails: true,
        });
        console.log(
            `text: ${details.text}; buttons: ${details.buttons.length}; ` +
                `outgoing: ${details.outgoing.length}`,
        );
        for (const request of details.outgoing) {
            // В лог — без токена: URL Telegram содержит /bot<токен>/метод.
            console.log(`  ${request.method} ${request.url.replace(/bot[^/]+/, 'bot***')}`);
        }
    } finally {
        await testBot.close();
    }
}

void main().catch((error: unknown) => {
    console.error('[ошибка]', error);
    process.exitCode = 1;
});
