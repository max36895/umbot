/**
 * Контракты истории сообщений `extPlugins/messageHistory`.
 *
 * История — отдельное opt-in хранилище, а не `userData`: записи ограничены по
 * количеству и возрасту, ключ включает платформу и разговор, а источником
 * данных служит выбранный store. Native history платформы не обещается:
 * адаптер не восстановит то, чего не сохранил.
 *
 * @module extPlugins/messageHistory/types
 * @group Дополнительные плагины
 */

import type { AppContext } from '../../core/AppContext';
import type { BotController } from '../../controller';
import type { IPluginFn } from '../../core/interfaces/IBot';

/**
 * Область хранения истории: платформа и разговор.
 *
 * `conversationKey` совпадает с ключом разговорной сессии (`userId_chatId[_threadId]`
 * или значение `conversationKey` из конфигурации), поэтому история не смешивает
 * личные чаты, группы и threads.
 *
 * @group Дополнительные плагины
 */
export interface IHistoryScope {
    /** Имя платформы (`'telegram'`, `'vk'`, …). */
    readonly platform: string;
    /** Ключ разговора, совпадающий с ключом сессии. */
    readonly conversationKey: string;
    /** Отправитель (для фильтрации и отображения). */
    readonly userId?: string | number;
    /** Чат или группа. */
    readonly chatId?: string | number;
    /** Тема/thread. */
    readonly threadId?: string | number;
}

/**
 * Роль автора сообщения.
 * @group Дополнительные плагины
 */
export type THistoryRole = 'user' | 'assistant' | 'system' | 'tool';

/**
 * Сохранённое сообщение.
 * @group Дополнительные плагины
 */
export interface IHistoryMessage {
    /** Уникальный идентификатор записи в истории. */
    readonly id: string;
    /** Автор сообщения. */
    readonly role: THistoryRole;
    /** Текст сообщения (может быть пустым для служебных записей). */
    readonly text: string;
    /** Время сообщения (epoch ms); используется для порядка и пагинации. */
    readonly at: number;
    /** Идентификатор сообщения на платформе, если он известен. */
    readonly platformMessageId?: string | number;
    /** Событие платформы, в рамках которого появилось сообщение. */
    readonly eventType?: string;
    /** Дополнительные данные приложения (без секретов и токенов). */
    readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Новое сообщение для ручной записи.
 * @group Дополнительные плагины
 */
export interface IHistoryAppend {
    /** Автор сообщения. */
    readonly role: THistoryRole;
    /** Текст сообщения. */
    readonly text: string;
    /** Время сообщения; по умолчанию `Date.now()`. */
    readonly at?: number;
    /** Идентификатор сообщения на платформе. */
    readonly platformMessageId?: string | number;
    /** Событие платформы. */
    readonly eventType?: string;
    /** Дополнительные данные приложения. */
    readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Изменения записи истории.
 * @group Дополнительные плагины
 */
export interface IHistoryPatch {
    /** Новый текст сообщения. */
    readonly text?: string;
    /** Новые метаданные (полностью заменяют прежние). */
    readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Параметры страницы истории.
 * @group Дополнительные плагины
 */
export interface IHistoryListOptions {
    /** Размер страницы; по умолчанию 50. */
    readonly limit?: number;
    /**
     * Курсор: вернуть сообщения старше записи с этим `id`.
     * `undefined` — самая свежая страница.
     */
    readonly before?: string;
    /**
     * Нижняя граница времени сообщения (epoch ms, включительно): записи с `at`
     * меньше не участвуют в пагинации. Плагин истории передаёт cutoff при
     * `maxAgeMs > 0`; store обязан применить фильтр до `limit`/`before`, иначе
     * страница может оказаться пустой при `hasMore: true`.
     */
    readonly minAt?: number;
}

/**
 * Страница истории в хронологическом порядке.
 * @group Дополнительные плагины
 */
export interface IHistoryPage {
    /** Сообщения страницы от старых к новым. */
    readonly messages: readonly IHistoryMessage[];
    /** Есть ли ещё более старые сообщения. */
    readonly hasMore: boolean;
    /** Курсор следующей (более старой) страницы; `null` — страниц больше нет. */
    readonly nextBefore: string | null;
}

/**
 * Политика хранения, которую store обязан применить в `trim`.
 * @group Дополнительные плагины
 */
export interface IHistoryTrimPolicy {
    /** Максимум сообщений на разговор; `0` — без ограничения по количеству. */
    readonly maxMessages: number;
    /** Максимальный возраст сообщения, мс; `0` — без ограничения по возрасту. */
    readonly maxAgeMs: number;
}

/**
 * Хранилище истории. Реализуйте интерфейс для Redis, SQL, S3 и т.п.
 *
 * `append/list/trim` обязательны. `update/delete/clear` нужны для
 * редактирования и очистки; без них соответствующие методы истории
 * возвращают отказ.
 *
 * Store не должен смешивать области: все операции получают `scope`.
 *
 * @example
 * ```ts
 * const store: IMessageHistoryStore = {
 *     async append(scope, messages) {
 *         await redis.rpush(key(scope), ...messages.map(JSON.stringify));
 *     },
 *     async list(scope, options) {
 *         // реализация по контракту
 *     },
 *     async trim(scope, policy) {
 *         await redis.ltrim(key(scope), -policy.maxMessages, -1);
 *     },
 * };
 * ```
 *
 * @group Дополнительные плагины
 */
export interface IMessageHistoryStore {
    /** Добавляет сообщения (пакетом, в порядке переданного массива). */
    append(scope: IHistoryScope, messages: readonly IHistoryMessage[]): void | Promise<void>;
    /** Возвращает страницу истории от старых к новым. */
    list(scope: IHistoryScope, options?: IHistoryListOptions): Promise<IHistoryPage>;
    /** Применяет политику хранения; вызывается периодически. */
    trim(scope: IHistoryScope, policy: IHistoryTrimPolicy): void | Promise<void>;
    /** Обновляет запись; `false` — запись не найдена или операция не поддерживается. */
    update?(scope: IHistoryScope, id: string, patch: IHistoryPatch): boolean | Promise<boolean>;
    /** Удаляет запись; `false` — запись не найдена или операция не поддерживается. */
    delete?(scope: IHistoryScope, id: string): boolean | Promise<boolean>;
    /** Удаляет всю историю разговора. */
    clear?(scope: IHistoryScope): void | Promise<void>;
    /** Освобождает ресурсы store при закрытии бота. */
    close?(): void | Promise<void>;
}

/**
 * Адрес истории: готовый scope или контроллер текущего запроса.
 * @group Дополнительные плагины
 */
export type THistoryTarget = BotController | IHistoryScope;

/**
 * Что записывать автоматически.
 * @group Дополнительные плагины
 */
export interface IHistoryRecordOptions {
    /** Записывать входящие сообщения; по умолчанию `true`. */
    readonly incoming?: boolean;
    /** Записывать ответы бота; по умолчанию `true`. */
    readonly outgoing?: boolean;
    /**
     * События, которые считаются входящим сообщением.
     * По умолчанию — текст, медиа с подписью (`photo`, `voice`, `video`,
     * `document`), `callback`, `channel_post` и `start`. Медиа без подписи
     * пропускается: текста для истории нет.
     * `message_edited` обрабатывается отдельно — как правка существующей записи.
     */
    readonly events?: readonly string[];
}

/**
 * Настройки `createMessageHistory`.
 * @group Дополнительные плагины
 */
export interface IMessageHistoryOptions {
    /**
     * Хранилище истории. Функция получает `AppContext` и создаёт store при
     * подключении плагина. Без опции: DB-адаптер → `DbMessageHistoryStore`,
     * иначе `MemoryMessageHistoryStore` (данные теряются при перезапуске).
     */
    readonly store?: IMessageHistoryStore | ((appContext: AppContext) => IMessageHistoryStore);
    /** Максимум сообщений на разговор; по умолчанию 100. */
    readonly maxMessages?: number;
    /** Максимальный возраст сообщения, мс; по умолчанию 0 — без ограничения. */
    readonly maxAgeMs?: number;
    /**
     * Как часто применять `trim`, в записях; по умолчанию 32. Счётчик ведётся
     * по записям (turn обычно пишет две — вход и ответ), поэтому trim срабатывает
     * примерно каждые 16 turn'ов. Новый или вытесненный из кеша счётчиков
     * разговор очищается при первой записи.
     */
    readonly trimEvery?: number;
    /**
     * Ждать запись истории до завершения turn; по умолчанию `true`.
     * `false` — запись в фоне (быстрее, но возможна потеря при падении
     * процесса/serverless-заморозке; `close()` всё равно дожидается `flush`).
     */
    readonly awaitWrites?: boolean;
    /** Предел ожидания одной операции store, мс; по умолчанию 5000. */
    readonly storeTimeoutMs?: number;
    /** Максимум незавершённых записей в очереди; по умолчанию 1000. */
    readonly maxPendingWrites?: number;
    /** Максимум символов текста в записи; по умолчанию 4096. */
    readonly maxTextChars?: number;
    /**
     * Максимум разговоров в `MemoryMessageHistoryStore` на платформу и общий
     * предел кеша счётчиков retention для любого store; по умолчанию 1000.
     */
    readonly maxConversations?: number;
    /** Какие сообщения записывать автоматически. */
    readonly record?: IHistoryRecordOptions;
    /**
     * Свой ключ разговора. По умолчанию используется `conversationKey` из хуков
     * turn (тот же ключ, что у сессии и очереди). Нужен только для нестандартных
     * областей; должен совпадать с ключом, который вы передаёте в ручных вызовах.
     */
    readonly conversationKey?: (controller: BotController) => string;
}

/**
 * История сообщений: плагин, автоматическая запись и ручной доступ.
 * @group Дополнительные плагины
 */
export interface IMessageHistory {
    /** Плагин для `bot.use()`. */
    readonly plugin: IPluginFn;
    /** Область истории текущего контроллера. */
    scope(controller: BotController): IHistoryScope;
    /** Добавляет сообщение вручную (например, для проактивной отправки). */
    append(target: THistoryTarget, message: IHistoryAppend): Promise<void>;
    /**
     * Записала ли история входящее сообщение этого контроллера в текущем turn
     * (стадия `beforeTurn`, запись в store подтверждена). Нужен LLM-коннектору:
     * без признака он дублировал текущий ввод в контексте модели при включённой
     * записи входящих и терял повторный ввод при выключенной. Необязателен: без
     * метода коннектор сравнивает текст с последним сообщением истории.
     */
    hasCurrentIncoming?(controller: BotController): boolean;
    /** Страница истории от старых к новым. */
    list(target: THistoryTarget, options?: IHistoryListOptions): Promise<IHistoryPage>;
    /** Последние `limit` сообщений в хронологическом порядке. */
    latest(target: THistoryTarget, limit?: number): Promise<readonly IHistoryMessage[]>;
    /** Обновляет запись; `false` — store не поддерживает операцию или запись не найдена. */
    update(target: THistoryTarget, id: string, patch: IHistoryPatch): Promise<boolean>;
    /** Удаляет запись; `false` — store не поддерживает операцию или запись не найдена. */
    remove(target: THistoryTarget, id: string): Promise<boolean>;
    /** Очищает историю разговора. */
    clear(target: THistoryTarget): Promise<void>;
    /**
     * Дожидается записей, поставленных в очередь до вызова. Записи, добавленные
     * во время ожидания, не учитываются — под живым трафиком метод конечен.
     */
    flush(): Promise<void>;
    /** Дожидается всех записей и закрывает store. */
    close(): Promise<void>;
}
