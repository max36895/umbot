import { BotController, AppContext, IDatabaseInfo } from 'umbot';
import { BasePlatformAdapter, TContent } from 'umbot/plugins';
import { buttonProcessing } from '../Components/UserButton';
import { cardProcessing } from '../Components/UserCard';

/**
 * Тело запроса
 */
interface IUserResponse {
    /**
     * Идентификатор пользователя
     */
    userId: string;
    /**
     * Адрес чата текущего запроса (umbot 3.2). У демо-платформы чаты только
     * личные, поэтому он совпадает с `userId`.
     */
    chatId?: string;
    /**
     * Информация о запросе пользователя
     */
    data: {
        /**
         * Сообщение пользователя
         */
        text: string;
        /**
         * Порядковый номер сообщения
         */
        messageCount: number;
    };
    /**
     * Локальное хранилище
     */
    store?: Record<string, unknown>;
}

/**
 * Пользовательский адаптер для платформы
 */
export class UserAdapter extends BasePlatformAdapter<IUserResponse> {
    /**
     * Имя платформы
     */
    platformName: string = 'my_platform';
    isVoice = false;

    /**
     * Инициализация адаптера.
     * Определять не обязательно. Стоит указывать в случаях, когда нужно выполнить доп логику, например указать токены или писать какую-то статистику по использованию.
     * @param appContext
     */
    init(appContext: AppContext<IDatabaseInfo>): void {
        super.init(appContext);
        if (this._token) {
            appContext.appConfig.tokens[this.platformName].token = this._token;
        }
    }

    /**
     * Возвращает демо результат запроса, который будет приходить от платформы
     * @param query Запрос пользователя
     * @param userId Идентификатор пользователя
     * @param count Порядковый номер запроса
     * @param state Данные из локального хранилища
     */
    getQueryExample(
        query: string,
        userId: string,
        count: number,
        state: Record<string, unknown> | string,
    ): Record<string, unknown> {
        return {
            userId,
            // chatId — адрес чата текущего запроса (umbot 3.2): у демо-платформы
            // чаты только личные, поэтому он совпадает с userId.
            chatId: userId,
            data: {
                text: query.toLowerCase(),
                messageCount: count,
            },
            store: state,
        };
    }

    /**
     * Возвращает признак того, соответствует ли запрос текущей платформе или нет
     * @param query
     * @param headers
     */
    isPlatformOnQuery(query: IUserResponse, headers?: Record<string, unknown>): boolean {
        return query.data?.messageCount !== undefined;
    }

    /**
     * Обработка полученного запроса. В данном методе необходимо настроить botController, необходимыми данными
     * @param query Запрос от платформы
     * @param controller Контроллер приложения
     */
    setQueryData(query: IUserResponse | string, controller: BotController): boolean {
        if (!query) {
            // Ошибка разборки попадёт в лог ядра: platformOptions.error ядро
            // логирует через appContext уже после разбора.
            controller.platformOptions.error =
                'UserAdapter.setQueryData(): Отправлен пустой запрос!';
            return false;
        }
        const content = typeof query === 'string' ? (JSON.parse(query) as IUserResponse) : query;

        controller.requestObject = content;
        controller.userId = content.userId;
        // Адрес чата (umbot 3.2): из пары «пользователь + чат» ядро строит ключ
        // разговорной сессии и `controller.messageRef`. У демо-платформы чаты
        // только личные, поэтому chatId совпадает с userId.
        controller.chatId = content.chatId ?? content.userId;
        controller.userCommand = content.data.text;
        controller.originalUserCommand = content.data.text;
        controller.messageId = content.data.messageCount;

        if (content.store) {
            controller.state = content.store;
        }

        controller.isScreen = false;

        // Проверка на то, что пришел служебный запрос
        if (content.data.text === 'ping' && content.data.messageCount === -1) {
            // Если отправлено служебное сообщение, то отправляем подготовленный шаблон
            controller.platformOptions.sendInInit = {
                text: 'pong',
            };
        }

        return true;
    }

    /**
     * Платформа умеет хранить состояние между запросами: демо возвращает его
     * в поле `store` ответа, а клиент присылает обратно в следующем запросе.
     */
    isLocalStorage(): boolean {
        return true;
    }

    /**
     * Читает состояние из запроса. Ядро вызывает метод после `setQueryData`,
     * поэтому `requestObject` уже заполнен.
     * @param controller Контроллер приложения
     */
    getLocalStorage<TStorageResult = unknown>(controller: BotController): TStorageResult {
        const query = controller.requestObject as IUserResponse | null;
        return (query?.store ?? {}) as TStorageResult;
    }

    /**
     * Сохранять отдельно не нужно: `getContent` кладёт `userData` в `store`
     * ответа, и платформа вернёт его следующим запросом.
     */
    setLocalStorage(): void {
        // Состояние уезжает клиенту в ответе (поле store).
    }

    /**
     * Возвращает результат, который будет отправлен платформе.
     * @param controller
     */
    getContent(controller: BotController): TContent {
        return {
            text: controller.text,
            tts: controller.tts,
            buttons: controller.buttons.getButtons(buttonProcessing),
            card: controller.card.getCards(cardProcessing, controller),
            store: controller.userData,
        };
    }

    /**
     * Возвращает признак того, что платформа является чат ботом
     * @returns
     */
    static isVoice(): boolean {
        return false;
    }

    /**
     * Индикатор «печатает» (umbot 3.2): у демо-платформы такого API нет, поэтому
     * метод не переопределяется — базовая реализация возвращает `false`, и
     * `bot.typing()`/`bot.streaming()` просто не показывают индикатор. Для своей
     * платформы переопределите метод и вызовите её API: образцы — TelegramAdapter
     * (`sendChatAction`), VkAdapter (`messages.setActivity`), MaxAdapter
     * (`POST /chats/{chatId}/actions`).
     */
}
