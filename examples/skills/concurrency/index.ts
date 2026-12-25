import { BaseBotController, Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';

/**
 * Очередь конкурентности разговора: что происходит, когда новый запрос того же
 * разговора приходит, пока предыдущий ещё выполняется.
 *
 * Демо неинтерактивное: три запроса одного пользователя отправляются
 * одновременно, а handler намеренно работает 150 мс. По журналу start/end видно
 * поведение каждого режима. Telegram выбран как обычная чат-платформа; httpClient
 * замокан, поэтому сеть не нужна.
 */
const quiet = { log: (): void => {}, warn: (): void => {}, error: (): void => {} };
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type TMode = 'wait' | 'serial' | 'drop' | 'latest';

interface IUpdate {
    update_id: number;
    message: {
        message_id: number;
        from: { id: number; is_bot: boolean; first_name: string };
        chat: { id: number; type: string };
        date: number;
        text: string;
    };
}

function update(userId: number, chatId: number, updateId: number): IUpdate {
    return {
        update_id: updateId,
        message: {
            message_id: updateId,
            from: { id: userId, is_bot: false, first_name: 'U' },
            chat: { id: chatId, type: 'supergroup' },
            date: 1,
            text: 'работай',
        },
    };
}

const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });

interface IRunResult {
    log: string[];
    elapsedMs: number;
}

/** Создаёт Bot в нужном режиме и прогоняет один сценарий. */
async function makeBot(mode: TMode, useChatKey = false): Promise<Bot> {
    const bot = new Bot();
    bot.setLogger(quiet);
    bot.setAppConfig({
        turnConcurrency: { mode, maxWait: 50, maxQueue: 10 },
        // Свой ключ: вся группа — один разговор (по умолчанию ключ — пользователь + чат).
        ...(useChatKey ? { conversationKey: (ctx) => String(ctx.chatId ?? ctx.userId) } : {}),
        tokens: { telegram: { token: '1:test' } },
    });
    bot.use(new TelegramAdapter());
    bot.initBotController(BaseBotController);
    bot.getAppContext().httpClient = async () => json({ ok: true, result: { message_id: 1 } });
    return bot;
}

/** Три одновременных запроса одного пользователя в одном чате. */
async function runSameUser(mode: TMode): Promise<IRunResult> {
    const bot = await makeBot(mode);
    const log: string[] = [];
    bot.addCommand('работай', ['работай'], async (_, ctx) => {
        log.push(`start #${String(ctx.messageId)}`);
        await delay(150);
        log.push(`end #${String(ctx.messageId)}`);
        ctx.text = `готов #${String(ctx.messageId)}`;
    });
    const started = Date.now();
    try {
        await Promise.all(
            [1, 2, 3].map((id) => bot.run(null, JSON.stringify(update(42, -1001, id)))),
        );
    } finally {
        await bot.close();
    }
    return { log, elapsedMs: Date.now() - started };
}

/** Два разных пользователя в одном чате: общий ключ разговора или раздельный. */
async function runTwoActors(useChatKey: boolean): Promise<IRunResult> {
    const bot = await makeBot('serial', useChatKey);
    const log: string[] = [];
    bot.addCommand('работай', ['работай'], async (_, ctx) => {
        log.push(`start user ${String(ctx.userId)}`);
        await delay(150);
        log.push(`end user ${String(ctx.userId)}`);
        ctx.text = `готов user ${String(ctx.userId)}`;
    });
    const started = Date.now();
    try {
        await Promise.all([
            bot.run(null, JSON.stringify(update(42, -1001, 1))),
            bot.run(null, JSON.stringify(update(7, -1001, 2))),
        ]);
    } finally {
        await bot.close();
    }
    return { log, elapsedMs: Date.now() - started };
}

async function main(): Promise<void> {
    for (const mode of ['wait', 'serial', 'drop', 'latest'] as const) {
        const result = await runSameUser(mode);
        console.log(`\n--- turnConcurrency: ${mode} (${result.elapsedMs} мс) ---`);
        console.log(result.log.join(' → ') || '(handler не выполнялся)');
    }

    console.log('\n--- conversationKey: раздельный ключ (по умолчанию) ---');
    const separate = await runTwoActors(false);
    console.log(`${separate.log.join(' → ')} (${separate.elapsedMs} мс)`);

    console.log('\n--- conversationKey: общий чат ---');
    const shared = await runTwoActors(true);
    console.log(`${shared.log.join(' → ')} (${shared.elapsedMs} мс)`);
}

void main().catch((error: unknown) => {
    console.error('[ошибка]', error);
    process.exitCode = 1;
});
