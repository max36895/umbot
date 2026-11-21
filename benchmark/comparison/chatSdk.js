const { TelegramAdapter } = require('../../dist/plugins');
const { asRegExp, runBench, slotFor } = require('./runner');
const { tgUpdate } = require('./telegram');

const TOKEN = '1:bench';
const SECRET = 'bench-secret';
const HEADERS = {
    'content-type': 'application/json',
    'x-telegram-bot-api-secret-token': SECRET,
};
const WEBHOOK_URL = 'https://benchmark.invalid/telegram';
const BOT_INFO = { id: 1, is_bot: true, first_name: 'Bench', username: 'bench_bot' };
// Ответ getMe на старте встроен в URL. Фрагмент вмещает путь, добавляемый адаптером.
const API_URL =
    'data:application/json,' +
    encodeURIComponent(JSON.stringify({ ok: true, result: BOT_INFO })) +
    '#';

function makeUpdate(text, id, userId = 1000) {
    const update = tgUpdate(text, id + 1, userId);
    // Групповые сообщения идут в onNewMessage и не отправляют индикатор набора.
    update.message.chat = { id: -userId, type: 'group', title: 'Bench' };
    return update;
}

function buildBenchOptions() {
    return {
        platform: 'Telegram (Vercel Chat SDK)',
        makeUpdate,
        umbot: {
            botType: 'telegram',
            adapter: new TelegramAdapter(TOKEN),
            extraConfig: { tokens: { telegram: { webhookSecret: SECRET } } },
            webhookHeaders: HEADERS,
        },
        competitors: [
            {
                name: 'chat-sdk',
                make: async () => {
                    const [
                        { Chat, ConsoleLogger },
                        { createTelegramAdapter },
                        { createMemoryState },
                    ] = await Promise.all([
                        import('chat'),
                        import('@chat-adapter/telegram'),
                        import('@chat-adapter/state-memory'),
                    ]);
                    const logger = new ConsoleLogger('silent');
                    const telegram = createTelegramAdapter({
                        apiUrl: API_URL,
                        mode: 'webhook',
                        botToken: TOKEN,
                        secretToken: SECRET,
                        userName: BOT_INFO.username,
                        allowedUserIds: [],
                        persistThreadHistory: false,
                        logger,
                    });
                    return new Chat({
                        adapters: { telegram },
                        state: createMemoryState(),
                        concurrency: 'concurrent',
                        logger,
                    });
                },
                setup: (bot, sc) => {
                    const matched = sc.hit === 'fallback' ? new WeakSet() : null;
                    const handle = (_, message) => {
                        matched?.add(message);
                    };
                    for (let i = 0; i < sc.cmds; i++) {
                        bot.onNewMessage(asRegExp(slotFor(sc, i)), handle);
                    }
                    if (matched) {
                        bot.onNewMessage((thread, message) => {
                            if (!matched.has(message)) handle(thread, message);
                        });
                    }
                    return bot.initialize();
                },
                run: async (bot, text, id, userId) => {
                    const tasks = [];
                    const response = await bot.webhooks.telegram(
                        new Request(WEBHOOK_URL, {
                            method: 'POST',
                            headers: HEADERS,
                            body: JSON.stringify(makeUpdate(text, id, userId)),
                        }),
                        { waitUntil: (task) => tasks.push(task), propagateHandlerErrors: true },
                    );
                    await Promise.all(tasks);
                    if (!response.ok || tasks.length === 0) {
                        throw new Error(
                            `chat-sdk: HTTP ${response.status}, задач обработки: ${tasks.length}`,
                        );
                    }
                },
            },
        ],
        honestyNoteExtra:
            'Оба участника измеряются через вебхук. Chat SDK использует хранилище в памяти без сохранения истории в нём.',
    };
}

if (require.main === module) {
    runBench(buildBenchOptions()).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { buildBenchOptions };
