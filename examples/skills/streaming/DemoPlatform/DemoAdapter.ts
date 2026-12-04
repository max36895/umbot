import { AppContext, BotController, IDatabaseInfo, IMessageRef } from 'umbot';
import { BasePlatformAdapter, TContent } from 'umbot/plugins';

/**
 * Тело запроса демо-платформы
 */
interface IDemoQuery {
    /** Идентификатор пользователя */
    userId: string;
    /** Адрес чата (у демо-платформы чаты только личные) */
    chatId: string;
    /** Сообщение пользователя */
    text: string;
    /** Порядковый номер сообщения */
    messageCount: number;
}

/**
 * Демо-платформа для показа механик umbot 3.2: «печатает», отправка, правка.
 *
 * Настоящего API у платформы нет — все действия печатаются в консоль, поэтому
 * поток сообщений виден глазами. Обратите внимание: бизнес-логика в
 * `index.ts` работает через общее API (`bot.typing`, `bot.streaming`, `ctx.text`)
 * и не знает, как именно платформа показывает «печатает» — это решает адаптер.
 */
export class DemoAdapter extends BasePlatformAdapter<IDemoQuery> {
    platformName = 'demo_stream';
    isVoice = false;

    /** Счётчик «отправленных» сообщений — источник message_id для правок */
    #nextMessageId = 0;

    init(appContext: AppContext<IDatabaseInfo>): void {
        super.init(appContext);
    }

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
        // У демо-платформы нет реального API: ответ «доставлен» печатью в
        // консоль, поэтому плагинам (история сообщений) его можно считать
        // доставленным. В BotTest ядро по умолчанию ставит skipAutoReply=true.
        controller.skipAutoReply = false;
        return true;
    }

    /**
     * Показывает «печатает» — capability, которую читают `bot.typing()` и
     * `bot.streaming()`. Настоящий адаптер вызвал бы здесь API платформы
     * (см. TelegramAdapter/VkAdapter/MaxAdapter), демо печатает строку в консоль.
     */
    sendTyping(): boolean {
        console.log('  [демо-платформа] печатает…');
        return true;
    }

    /**
     * Извлекает id отправленного сообщения — источник `IMessageRef` для
     * `bot.sendTo()` и правок `bot.streaming()`.
     */
    getSentMessageId(result: unknown): string | number | null {
        const id = (result as { message_id?: number } | null)?.message_id;
        return typeof id === 'number' ? id : null;
    }

    /**
     * Отправляет «сообщение» и возвращает ответ в формате демо-платформы.
     * Ответ уходит через «API» (console.log), как у Telegram; тело вебхука — 'ok'.
     */
    getContent(controller: BotController): TContent {
        const text = controller.text;
        if (!text) {
            // Ответ на вебхук без содержимого (поток доставил текст сам).
            return 'ok';
        }
        const messageId = ++this.#nextMessageId;
        console.log(`  [демо-платформа] отправлено сообщение #${messageId}: «${text}»`);
        const result = { ok: true, message_id: messageId };
        // Контракт отправки: checkSendResult читает getSentMessageId и заполняет
        // platformOptions.sentMessageId — без этого bot.sendTo не вернёт IMessageRef
        // и правки bot.streaming() не смогут адресовать сообщение.
        this.checkSendResult(controller, result);
        return result;
    }

    /**
     * Правка доставленного сообщения — второй компонент `bot.streaming()`.
     * @param ref Ссылка на сообщение
     * @param controller Контроллер с новым текстом
     */
    editMessage(ref: IMessageRef, controller: BotController): IMessageRef {
        console.log(
            `  [демо-платформа] правка сообщения #${String(ref.messageId)}: «${controller.text}»`,
        );
        return ref;
    }

    static isVoice(): boolean {
        return false;
    }
}
