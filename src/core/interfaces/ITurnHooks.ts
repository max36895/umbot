/**
 * Хуки вокруг обработки одного запроса (turn).
 *
 * Middleware выполняется только до бизнес-логики: код после `await next()` ещё не
 * видит ни результат handler'а, ни сформированный ответ, ни сохранение состояния.
 * Эти хуки дают явные стадии вокруг всего turn, не меняя семантику `next`.
 *
 * Порядок успешного запроса:
 * `beforeTurn → NLU → middleware → handler → afterHandler → ответ адаптера → afterResponse → сохранение → afterSave`.
 * При ошибке handler'а вызывается `afterHandler` с `outcome: 'error'`, при ошибке
 * формирования ответа — `afterResponse` с `outcome: 'error'`; `afterSave` вызывается
 * в любом случае, когда состояние запроса уже сохранено.
 *
 * Хуки — наблюдатели и пост-обработка: их ошибка логируется и не меняет ответ
 * пользователю. Медленный хук задерживает завершение turn — тяжёлую работу
 * выносите в фон.
 *
 * Состав подписок фиксируется на входе turn: `onTurn`/отписка во время обработки
 * действуют со следующего запроса, а начатый turn завершает стадии прежним
 * набором.
 *
 * Служебное событие без `addEvent` (`platformOptions.eventHandlersOnly`) не
 * создаёт обычного turn: middleware, очередь и сохранение userData не выполняются.
 * Подписчики получают сокращённый turn
 * `beforeTurn → afterHandler(skipped) → afterResponse('ok') → afterSave(skipped)`;
 * `beforeTurn` в этом случае вызывается без загруженных userData.
 *
 * @module core/interfaces/ITurnHooks
 * @group Основное
 */

import type { BotController } from '../../controller';

/**
 * Стадия turn.
 *
 * - `beforeTurn` — userData загружены, NLU и middleware ещё не выполнялись (у
 *   служебного события без handler'а userData не загружаются);
 * - `afterHandler` — event/step/command/intent handler завершён (включая ошибку);
 * - `afterResponse` — ответ адаптера сформирован; у chat-платформ сообщение уже
 *   отправлено, у голосовых/webhook-платформ ответ только возвращается хосту;
 * - `afterSave` — состояние запроса сохранено, очередь ещё не освобождена.
 *
 * @example
 * ```ts
 * const off = bot.onTurn({
 *     afterHandler: (ctx) => console.log(ctx.stage, ctx.outcome),
 * });
 * ```
 */
export type TTurnStage = 'beforeTurn' | 'afterHandler' | 'afterResponse' | 'afterSave';

/**
 * Итог стадии turn.
 *
 * - `ok` — обработка прошла штатно;
 * - `skipped` — handler не запускался: middleware/beforeCommand его остановил или
 *   turn служебный (`eventHandlersOnly` без `addEvent`);
 * - `error` — стадия завершилась исключением.
 *
 * @example
 * ```ts
 * const off = bot.onTurn({
 *     afterHandler: (ctx) => {
 *         if (ctx.outcome === 'error') {
 *             audit.write({ error: ctx.error });
 *         }
 *     },
 * });
 * ```
 */
export type TTurnOutcome = 'ok' | 'skipped' | 'error';

/**
 * Общие поля контекста любого хука.
 *
 * @group Основное
 */
export interface ITurnHookContextBase {
    /** Стадия, на которой вызван хук. */
    readonly stage: TTurnStage;
    /** Контроллер текущего запроса: текст, адрес, userData и сформированный ответ. */
    readonly controller: BotController;
    /** Имя платформы (`'telegram'`, `'alisa'`, …). */
    readonly platform: string;
    /**
     * Ключ разговорной сессии (`userId_chatId[_threadId]` или значение
     * `conversationKey`), либо `null`, если запрос не привязан к пользователю.
     */
    readonly conversationKey: string | null;
    /** Время от начала turn до вызова хука, мс. */
    readonly durationMs: number;
}

/**
 * Контекст стадии `beforeTurn`.
 *
 * @example
 * ```ts
 * bot.onTurn({
 *     beforeTurn: (ctx) => {
 *         // Трассировка или подготовка данных до middleware и handler'а
 *         console.log(ctx.platform, ctx.conversationKey);
 *     },
 * });
 * ```
 *
 * @group Основное
 */
export interface IBeforeTurnContext extends ITurnHookContextBase {
    readonly stage: 'beforeTurn';
}

/**
 * Контекст стадии `afterHandler`.
 *
 * @example
 * ```ts
 * const off = bot.onTurn({
 *     afterHandler: (ctx) => {
 *         if (ctx.outcome === 'error') {
 *             console.error(ctx.error);
 *         }
 *     },
 * });
 * ```
 *
 * @group Основное
 */
export interface IAfterHandlerContext extends ITurnHookContextBase {
    readonly stage: 'afterHandler';
    /**
     * `ok` — handler выполнен; `skipped` — middleware/beforeCommand запретил запуск
     * или turn служебный; `error` — handler бросил исключение.
     */
    readonly outcome: 'ok' | 'skipped' | 'error';
    /** Исключение handler'а; `undefined`, если стадия завершилась без ошибки. */
    readonly error: unknown;
}

/**
 * Контекст стадии `afterResponse`.
 *
 * @example
 * ```ts
 * const off = bot.onTurn({
 *     afterResponse: (ctx) => {
 *         metrics.observe('response', ctx.durationMs);
 *     },
 * });
 * ```
 *
 * @group Основное
 */
export interface IAfterResponseContext extends ITurnHookContextBase {
    readonly stage: 'afterResponse';
    /** Ответ адаптера; `null`, если сформировать его не удалось. */
    readonly content: string | object | null;
    /** `ok` — ответ сформирован, `error` — `getContent()` бросил исключение. */
    readonly outcome: 'ok' | 'error';
    /** Исключение формирования ответа; `undefined` при успехе. */
    readonly error: unknown;
}

/**
 * Контекст стадии `afterSave`.
 *
 * @example
 * ```ts
 * const off = bot.onTurn({
 *     afterSave: (ctx) => {
 *         // Состояние сохранено: можно отправлять уведомление в фон
 *         void audit.flush(ctx.conversationKey);
 *     },
 * });
 * ```
 *
 * @group Основное
 */
export interface IAfterSaveContext extends ITurnHookContextBase {
    readonly stage: 'afterSave';
    /** Итог обработки запроса к моменту сохранения. */
    readonly outcome: TTurnOutcome;
    /** Исключение, из-за которого turn завершился ошибкой; `undefined` при успехе. */
    readonly error: unknown;
}

/**
 * Контекст хука turn — размеченное объединение по `stage`.
 *
 * @group Основное
 */
export type TTurnHookContext =
    IBeforeTurnContext | IAfterHandlerContext | IAfterResponseContext | IAfterSaveContext;

/**
 * Набор хуков вокруг turn. Каждая стадия необязательна; регистрация одного
 * объекта добавляет все его стадии атомарно.
 *
 * Хуки одной стадии вызываются в порядке регистрации. Ошибка отдельного хука
 * логируется и не прерывает остальные хуки и сам запрос.
 *
 * @example
 * ```ts
 * const off = bot.onTurn({
 *     afterHandler: (ctx) => {
 *         if (ctx.outcome === 'ok') {
 *             console.log(`Обработано за ${ctx.durationMs.toFixed(1)} мс`);
 *         }
 *     },
 *     afterSave: async (ctx) => {
 *         await audit.write({ platform: ctx.platform, outcome: ctx.outcome });
 *     },
 * });
 * // later: off();
 * ```
 *
 * @group Основное
 */
export interface ITurnHooks {
    /** Вызывается после загрузки userData, до NLU и middleware. */
    beforeTurn?(context: IBeforeTurnContext): void | Promise<void>;
    /** Вызывается после handler'а, до формирования ответа адаптера. */
    afterHandler?(context: IAfterHandlerContext): void | Promise<void>;
    /** Вызывается после формирования ответа, до сохранения состояния. */
    afterResponse?(context: IAfterResponseContext): void | Promise<void>;
    /** Вызывается после сохранения состояния, до освобождения очереди разговора. */
    afterSave?(context: IAfterSaveContext): void | Promise<void>;
}
