import { BotController } from 'umbot';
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

/** Подписи кнопок ответа — чтобы в консоли было видно, что ушло вместе с текстом. */
function buttonTitles(controller: BotController): string[] {
    const titles = controller.buttons.getButtons((buttons) =>
        buttons
            .map((button) => button.title)
            .filter((title): title is string => typeof title === 'string' && title.length > 0),
    );
    return titles ?? [];
}

/**
 * Демо-платформа для проактивных отправок: `bot.send`, `bot.broadcast` и
 * `bot.ephemeral` работают без реального API — всё печатается в консоль.
 * Capability скрытых сообщений — метод `sendEphemeral`: без него
 * `bot.ephemeral()` бросил бы `BotUnsupportedError`.
 */
export class DemoAdapter extends BasePlatformAdapter<IDemoQuery> {
    platformName = 'demo_push';
    isVoice = false;
    /** Исходящие (рассылка) без искусственного темпа. `limit` — входящий rate limiter, не broadcast. */
    sendLimit = null;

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
        const text = controller.text;
        if (!text) {
            return 'ok';
        }
        const messageId = ++this.#nextMessageId;
        const target = String(controller.platformOptions.chatId ?? controller.userId);
        const buttons = buttonTitles(controller);
        const withButtons = buttons.length ? `, кнопки: ${buttons.join(', ')}` : '';
        console.log(
            `  [демо-платформа] сообщение #${messageId} → ${target}: «${text}»${withButtons}`,
        );
        const result = { ok: true, message_id: messageId };
        // Контракт отправки: без checkSendResult bot.sendTo не вернёт IMessageRef.
        this.checkSendResult(controller, result);
        return result;
    }

    /**
     * Скрытое сообщение: видит только получатель. Ядро проверяет наличие
     * метода до вызова — это и есть capability `sendEphemeral`.
     */
    sendEphemeral(userId: string | number, controllerOrText: BotController | string): boolean {
        const text =
            typeof controllerOrText === 'string' ? controllerOrText : controllerOrText.text;
        console.log(`  [демо-платформа] скрытое сообщение → ${String(userId)}: «${text}»`);
        return true;
    }

    static isVoice(): boolean {
        return false;
    }
}
