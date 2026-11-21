import { AppContext, BotController, IDatabaseInfo, IMessageRef } from 'umbot';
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
 * Демо-платформа с полным набором адресации: идентификатор отправленного
 * сообщения (`getSentMessageId`), правка (`editMessage`) и удаление
 * (`deleteMessage`). Все действия печатаются в консоль, поэтому механику
 * `bot.sendTo` → `IMessageRef` → `bot.editMessage`/`bot.deleteMessage` видно глазами.
 */
export class DemoAdapter extends BasePlatformAdapter<IDemoQuery> {
    platformName = 'demo_addr';
    isVoice = false;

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
        return true;
    }

    getContent(controller: BotController): TContent {
        const text = controller.text;
        if (!text) {
            return 'ok';
        }
        const messageId = ++this.#nextMessageId;
        console.log(
            `  [демо-платформа] отправлено сообщение #${messageId} в чат ${String(controller.platformOptions.chatId ?? controller.userId)}: «${text}»`,
        );
        const result = { ok: true, message_id: messageId };
        // Контракт отправки: без checkSendResult bot.sendTo не вернёт IMessageRef.
        this.checkSendResult(controller, result);
        return result;
    }

    /** Источник `IMessageRef`: id сообщения из ответа «API». */
    getSentMessageId(result: unknown): string | number | null {
        const id = (result as { message_id?: number } | null)?.message_id;
        return typeof id === 'number' ? id : null;
    }

    editMessage(ref: IMessageRef, controller: BotController): IMessageRef {
        console.log(
            `  [демо-платформа] правка сообщения #${String(ref.messageId)}: «${controller.text}»`,
        );
        return ref;
    }

    deleteMessage(ref: IMessageRef): boolean {
        console.log(`  [демо-платформа] удаление сообщения #${String(ref.messageId)}`);
        return true;
    }

    static isVoice(): boolean {
        return false;
    }
}
