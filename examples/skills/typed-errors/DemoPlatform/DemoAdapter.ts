import {
    AppContext,
    BotController,
    BotPlatformError,
    IDatabaseInfo,
    platformErrorFromRequest,
} from 'umbot';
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
        const messageId = ++this.#nextMessageId;
        console.log(`  [демо-платформа] отправлено сообщение #${messageId}: «${text}»`);
        const result = { ok: true, message_id: messageId };
        // Без checkSendResult bot.sendTo() не соберёт IMessageRef (getSentMessageId).
        this.checkSendResult(controller, result);
        return result;
    }

    /**
     * Проактивная отправка (`bot.sendTo`/`bot.replyTo`): только здесь «API»
     * платформы отказывает. Обычный ответ на входящий запрос идёт через
     * `getContent` и не должен падать из-за текста приветствия.
     */
    send(userId: string | number, controllerOrText: BotController | string): TContent | boolean {
        const text =
            typeof controllerOrText === 'string' ? controllerOrText : controllerOrText.text;
        if (text.includes('тест лимит')) {
            // Обычный HTTP-отказ: помощник сам классифицирует статус 429 и
            // возьмёт паузу повтора из заголовка Retry-After или тела ответа.
            throw platformErrorFromRequest(
                {
                    status: false,
                    data: null,
                    err: 'Too Many Requests',
                    httpStatus: 429,
                    errorBody: '{"error":"Too Many Requests"}',
                    headers: { 'retry-after': '2' },
                },
                { platform: 'demo_err', action: 'sendMessage', nativeCode: 429 },
            );
        }
        if (text.includes('тест сеть')) {
            // Ответа не было: сетевая ошибка, повтор имеет смысл.
            throw new BotPlatformError('demo_err sendMessage: ECONNRESET', {
                kind: 'network',
                platform: 'demo_err',
                action: 'sendMessage',
            });
        }
        return super.send(userId, controllerOrText);
    }

    getSentMessageId(result: unknown): string | number | null {
        const id = (result as { message_id?: number } | null)?.message_id;
        return typeof id === 'number' ? id : null;
    }

    static isVoice(): boolean {
        return false;
    }
}
