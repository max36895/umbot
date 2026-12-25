import type { TBeforeCommandCb } from 'umbot';
import { commandPermissionGuard, permissionGuard, permissionMap } from 'umbot/middleware';
import { Bot, BotController, type INluProviderContext, type ITurnHooks } from 'umbot';
import {
    createLlmConnector,
    createMessageHistory,
    DbMessageHistoryStore,
    LlmError,
    MESSAGE_HISTORY_TABLE,
    MemoryMessageHistoryStore,
} from 'umbot/extPlugins';
import type {
    ILlmBudgetOptions,
    ILlmProvider,
    IHistoryPage,
    IMessageHistoryOptions,
    THistoryTarget,
} from 'umbot/extPlugins';

const bot = new Bot();

// Хуки turn: все четыре стадии типизируются своим контекстом.
const hooks: ITurnHooks = {
    beforeTurn: (ctx) => {
        void ctx.durationMs;
        void ctx.platform;
        void ctx.conversationKey;
    },
    afterHandler: (ctx) => {
        if (ctx.outcome === 'error') {
            void ctx.error;
        }
    },
    afterResponse: (ctx) => {
        void ctx.content;
    },
    afterSave: (ctx) => {
        void ctx.outcome;
    },
};
const off = bot.onTurn(hooks);
off();

// Async NLU: провайдер получает контекст с сигналом отмены.
const nluProvider = async (
    text: string,
    platformNlu: Record<string, unknown>,
    platform: string,
    request: unknown,
    context: INluProviderContext,
): Promise<Record<string, unknown>> => {
    void text;
    void platform;
    void request;
    void context.signal;
    return platformNlu;
};
void nluProvider;

// История сообщений: значения, опции и контракт store.
const options: IMessageHistoryOptions = {
    maxMessages: 10,
    store: new MemoryMessageHistoryStore(),
};
const history = createMessageHistory(options);
bot.use(history.plugin);

async function page(target: THistoryTarget): Promise<string[]> {
    const result: IHistoryPage = await history.list(target, { limit: 10 });
    return result.messages.map((message) => message.text);
}
void page;

void MESSAGE_HISTORY_TABLE;
void DbMessageHistoryStore;

// LLM-коннектор: провайдер, reply и ветвление по LlmError.
const provider: ILlmProvider = {
    async complete(request) {
        void request.signal;
        return { text: 'ок' };
    },
};
const llmBudget: ILlmBudgetOptions = {
    maxTokensPerTurn: 1000,
    maxTokensPerConversation: 5000,
};
const llm = createLlmConnector({
    provider,
    history,
    system: 'Ты ассистент.',
    timeoutMs: 1000,
    budget: llmBudget,
    preLlmGuard: () => true,
    toolsAllow: (ctx) => (ctx.userId ? ['order_status'] : []),
});
bot.use(llm.plugin);

async function ask(controller: BotController): Promise<string> {
    try {
        return await llm.reply(controller);
    } catch (error) {
        if (error instanceof LlmError) {
            return error.kind;
        }
        throw error;
    }
}
void ask;

// Стадия перед выбранной командой и готовая политика доступны потребителю пакета.
const checkCommand: TBeforeCommandCb = (ctx, name) => {
    ctx.text = name;
    return true;
};
const offCommand: () => void = bot.beforeCommand(checkCommand, 'telegram');
offCommand();
bot.beforeCommand(
    commandPermissionGuard({
        getPermissions: () => ['admin'],
        required: permissionMap({ admin: 'admin' }),
    }),
);
bot.use(permissionGuard({ getPermissions: () => ['read'], required: () => 'read' }));
