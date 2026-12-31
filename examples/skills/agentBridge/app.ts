import { Bot, FALLBACK_COMMAND } from 'umbot';
import { TelegramAdapter, ViberAdapter } from 'umbot/plugins';
import {
    createLlmConnector,
    createMessageHistory,
    LlmError,
    MemoryMessageHistoryStore,
    type ILlmProvider,
    type ILlmTool,
} from 'umbot/extPlugins';

export interface IAgentBotOptions {
    telegramToken: string;
    telegramWebhookSecret: string;
    viberToken: string;
    provider: ILlmProvider;
    tools?: readonly ILlmTool[];
    timeoutMs?: number;
}

const maxInputChars = 2000;
const unavailableText = 'The assistant is unavailable. Please try again.';

/** The complete platform-independent message handler, shared by both adapters. */
export function createAgentBot(options: IAgentBotOptions): Bot {
    const bot = new Bot();
    bot.setAppConfig({
        tokens: {
            telegram: {
                token: options.telegramToken,
                webhookSecret: options.telegramWebhookSecret,
            },
            viber: { token: options.viberToken, sender: 'Demo Assistant' },
        },
        // Serialize turns within each conversation, with a bounded queue.
        turnConcurrency: { mode: 'serial', maxQueue: 8 },
    });
    bot.use(new TelegramAdapter());
    bot.use(new ViberAdapter());

    // Default history scope includes platform + conversation (user/chat/thread).
    // No global agent session is shared between users or platforms.
    const history = createMessageHistory({
        store: new MemoryMessageHistoryStore({ maxConversations: 1000 }),
        maxMessages: 20,
        maxAgeMs: 30 * 60 * 1000,
        maxConversations: 1000,
        maxTextChars: maxInputChars,
        trimEvery: 2,
    });
    bot.use(history.plugin);
    const llm = createLlmConnector({
        provider: options.provider,
        history,
        system: 'You are a concise support assistant. Never invent service status.',
        tools: options.tools ?? [],
        historyLimit: 12,
        maxHistoryChars: 6000,
        maxOutputTokens: 300,
        timeoutMs: options.timeoutMs ?? 4000,
        maxIterations: 3,
        maxToolCalls: 2,
        retry: { attempts: 1 }, // an existing agent may have its own retry policy
        typing: false,
    });
    bot.use(llm.plugin);

    // Every ordinary text message goes through the same function on both platforms.
    bot.addCommand(FALLBACK_COMMAND, [], async (_, ctx) => {
        const input = (ctx.originalUserCommand ?? ctx.userCommand ?? '').trim();
        if (!input || input === '/start') {
            ctx.text = 'Hi! Send me a text question.';
            return;
        }
        if (input.length > maxInputChars) {
            ctx.text = 'Please send a shorter question (up to 2000 characters).';
            return;
        }
        try {
            ctx.text = await llm.reply(ctx, input);
        } catch (error) {
            if (!(error instanceof LlmError)) {
                throw error;
            }
            // Do not show credentials, prompts, or raw provider errors to the user.
            ctx.text = unavailableText;
        }
    });
    return bot;
}

/** Start the same application with real platform credentials from environment variables. */
export function serveAgentBot(provider: ILlmProvider, tools: readonly ILlmTool[] = []): Bot {
    const { TELEGRAM_TOKEN, TELEGRAM_WEBHOOK_SECRET, VIBER_TOKEN } = process.env;
    if (!TELEGRAM_TOKEN || !TELEGRAM_WEBHOOK_SECRET || !VIBER_TOKEN) {
        throw new Error('Set TELEGRAM_TOKEN, TELEGRAM_WEBHOOK_SECRET and VIBER_TOKEN.');
    }
    if (!/^[A-Za-z0-9_-]{1,256}$/u.test(TELEGRAM_WEBHOOK_SECRET)) {
        throw new Error(
            'TELEGRAM_WEBHOOK_SECRET must be 1–256 letters, digits, underscores or hyphens.',
        );
    }
    const bot = createAgentBot({
        telegramToken: TELEGRAM_TOKEN,
        telegramWebhookSecret: TELEGRAM_WEBHOOK_SECRET,
        viberToken: VIBER_TOKEN,
        provider,
        tools,
    });
    // Terminate HTTPS at a reverse proxy and forward requests to this local server.
    bot.start('127.0.0.1', 3000);
    return bot;
}
