/**
 * Внешний адаптер платформы, которому доступен публичный контракт без приведения
 * типов: `this.appContext` передаётся в `Request`, `BaseBotController` и хелперы
 * напрямую, служебное событие включает `eventHandlersOnly`, а `getSentMessageRef`
 * уточняет адрес доставки. Кадр проверяется компилятором против dist/.
 */
import {
    AppContext,
    BaseBotController,
    BotController,
    getButton,
    getImage,
    getLinkButton,
    IMessageDestination,
    IMessageRef,
    Request,
    TEventType,
} from 'umbot';
import { BasePlatformAdapter, pUtils, VkRequest } from 'umbot/plugins';
import type { IMaxAttachment, TOutgoingDocument } from 'umbot/plugins';

export async function callVk(vk: VkRequest): Promise<void> {
    const number: number | null = await vk.call<number>('messages.send');
    const flag: boolean | null = await vk.call<boolean>('messages.edit');
    const users: { id: number }[] | null = await vk.call<{ id: number }[]>('users.get');
    // @ts-expect-error Без объявления типа результат метода нужно сначала сузить.
    (await vk.call('test'))?.response;
    void [number, flag, users];
}

interface IMyQuery {
    type?: string;
    user_id?: string;
    text?: string;
    message_id?: number;
}

/** Ответ условного API: фактический канал и id сообщения. */
interface IMySendResult {
    message_id?: number;
    channel?: string;
}

// Публичные типы описывают поля, которые читает адаптер: имя/размер файла MAX
// лежат на уровне вложения, а исходящий URL может разрешить внутренний хост.
const maxFile: IMaxAttachment = {
    type: 'file',
    filename: 'report.pdf',
    size: 1024,
    payload: { url: 'https://files.example/report.pdf' },
};
const outgoing: TOutgoingDocument = {
    url: 'http://127.0.0.1/report.pdf',
    size: 1,
    allowPrivateHosts: true,
};
void maxFile;
void outgoing;

export class MyAdapter extends BasePlatformAdapter<IMyQuery> {
    platformName = 'my_platform';
    isVoice = false;
    supportedEvents: readonly TEventType[] = ['message', 'message_edited'];

    /**
     * Инициализация с каноническим контекстом: без `AppContext<unknown, IMyQuery>`
     * и без приведения к `AppContext` в наследнике.
     * @param appContext Контекст приложения
     */
    init(appContext: AppContext): void {
        super.init(appContext);
    }

    /**
     * Опознаёт запрос платформы.
     * @param query Тело запроса
     * @returns true, если запрос наш
     */
    isPlatformOnQuery(query: IMyQuery): boolean {
        return query.type === 'my_platform';
    }

    /**
     * Разбирает запрос: служебное событие идёт только в `addEvent`.
     * @param query Тело запроса
     * @param controller Контроллер запроса
     * @returns true, если запрос разобран
     */
    setQueryData(query: IMyQuery, controller: BotController): boolean {
        if (query.type === 'message_edited') {
            controller.eventType = 'message_edited';
            controller.platformOptions.eventHandlersOnly = true;
            return true;
        }
        if (query.type !== 'message') {
            controller.skipAutoReply = true;
            return true;
        }
        controller.userId = query.user_id ?? '';
        controller.userCommand = (query.text ?? '').toLowerCase();
        controller.originalUserCommand = query.text ?? '';
        controller.messageId = query.message_id ?? 0;
        return true;
    }

    /**
     * Отправляет ответ через публичные хелперы.
     * @param controller Контроллер с ответом
     * @returns Тело ответа на вебхук
     */
    getContent(controller: BotController): string {
        const appContext = this.appContext;
        if (!appContext) {
            return 'ok';
        }
        const request = new Request(appContext);
        const local = new BaseBotController(appContext);
        const buttons = controller.buttons.getButtons((items) =>
            items.map((item) => getButton(appContext, item.title ?? '')),
        );
        const link = getLinkButton(appContext, 'Открыть', 'https://example.com');
        const image = getImage(appContext, null, 'Заголовок');
        void request;
        void local;
        void buttons;
        void link;
        void image;
        return pUtils.getChatText(controller.text, controller.tts);
    }

    /**
     * Уточняет адрес: в ответе API приходит фактический канал.
     * @param result Ответ API
     * @param destination Адрес отправки
     * @returns Уточнённые поля ссылки
     */
    getSentMessageRef(
        result: unknown,
        destination: IMessageDestination,
    ): Partial<IMessageRef> | null {
        const response = result as IMySendResult | null;
        if (response?.message_id === undefined) {
            return null;
        }
        const chatId = response.channel ?? destination.chatId;
        return {
            messageId: response.message_id,
            ...(chatId !== undefined ? { chatId } : {}),
        };
    }
}
