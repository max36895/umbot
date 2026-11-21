import { AppContext, BotController, BotPlatformError, IDatabaseInfo } from 'umbot';
import { BasePlatformAdapter, TContent } from 'umbot/plugins';

/**
 * Тело запроса демо-платформы
 */
interface IDemoQuery {
    userId: string;
    chatId: string;
    text: string;
    messageCount: number;
}

/**
 * Демо-платформа, чей «API» иногда отказывает: по слову в тексте сообщения
 * она бросает типизированную `BotPlatformError` — так выглядит интеграция
 * umbot 3.2 у адаптера, который классифицирует отказы.
 */
export class DemoAdapter extends BasePlatformAdapter<IDemoQuery> {
    platformName = 'demo_err';
    isVoice = false;

    #nextMessageId = 0;

    getQueryExample(
        query: string,
        userId: string,
        count: number,
        state: Record<string, unknown> | string,
    ): Record<string, unknown> {
        return { userId, chatId: userId, text: query.toLowerCase(), messageCount: count, state };
    }

    isPlatformOnQuery(query: IDemoQuery): boolean {
        return typeof query?.messageCount === 'number';
    }

    setQueryData(query: IDemoQuery, controller: BotController): boolean {
        if (!query) {
            controller.platformOptions.error = 'DemoAdapter: отправлен пустой запрос!';
            return false;
        }
        controller.requestObject = query;
        controller.userId = query.userId;
        controller.chatId = query.chatId;
        controller.userCommand = query.text;
        controller.originalUserCommand = query.text;
        controller.messageId = query.messageCount;
        controller.eventType = 'message';
        return true;
    }

    getContent(controller: BotController): TContent {
        const text = controller.text ?? '';
        if (text.includes('лимит')) {
            // Превышен лимит запросов: платформа сообщила паузу повтора.
            throw new BotPlatformError('demo_err sendMessage: Too Many Requests', {
                kind: 'rate_limit',
                platform: 'demo_err',
                action: 'sendMessage',
                nativeCode: 429,
                retryAfterMs: 2000,
            });
        }
        if (text.includes('сеть')) {
            // Ответа нет вовсе: тайм-аут или обрыв соединения.
            throw new BotPlatformError('demo_err sendMessage: ECONNRESET', {
                kind: 'network',
                platform: 'demo_err',
                action: 'sendMessage',
            });
        }
        const messageId = ++this.#nextMessageId;
        console.log(`  [демо-платформа] отправлено сообщение #${messageId}: «${text}»`);
        return { ok: true, message_id: messageId };
    }

    getSentMessageId(result: unknown): string | number | null {
        const id = (result as { message_id?: number } | null)?.message_id;
        return typeof id === 'number' ? id : null;
    }

    static isVoice(): boolean {
        return false;
    }
}
