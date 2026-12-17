/**
 * Ошибка «запрос платформы не может быть обработан».
 * Webhook отвечает на неё 400: проблема в самом запросе, а не в сервере. Повтор
 * такой доставки не спасает, но Telegram и MAX повторяют любой ответ, кроме 2xx,
 * поэтому адаптеры мессенджеров не возвращают `false` для служебных событий,
 * а подтверждают их через `skipAutoReply`.
 *
 * @example
 * ```ts
 * import { BotBadRequestError } from 'umbot';
 *
 * // Свой ingress: битый запрос отвечает 400, а не 500
 * if (typeof body !== 'object') {
 *     throw new BotBadRequestError('Тело запроса не является JSON-объектом.');
 * }
 * ```
 */
export class BotBadRequestError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BotBadRequestError';
    }
}

/**
 * Ошибка «операция не поддерживается платформой».
 *
 * Бросается операциями `editMessage`/`deleteMessage`/`ephemeral`, когда у адаптера
 * нет соответствующей capability: молчаливого успеха нет — вызывающий код обязан
 * обработать отказ. `replyTo` на платформе без нативного reply отправляет обычное
 * сообщение с предупреждением. Отличать ошибку нужно от `null`-результата: `null`
 * означает, что платформа попыталась выполнить операцию, но отказала (сеть, отказ API).
 *
 * @example
 * ```ts
 * try {
 *     await bot.editMessage(ref, 'Готово');
 * } catch (e) {
 *     if (e instanceof BotUnsupportedError) {
 *         // Платформа не умеет редактировать сообщения — отправим новое
 *         await bot.sendTo(ref, 'Готово (новым сообщением)');
 *     }
 * }
 * ```
 */
export class BotUnsupportedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BotUnsupportedError';
    }
}

/**
 * Категория ошибки взаимодействия с API платформы.
 *
 * Категория нормализована между платформами, а конкретная причина остаётся
 * доступной в `message`, `nativeCode` и `cause` — терять её нельзя: диагностика
 * платформенных отказов по ней, а не только по категории.
 *
 * - `'auth'` — токен недействителен или истёк (HTTP 401);
 * - `'permission'` — операция запрещена правами/настройками приложения (HTTP 403);
 * - `'rate_limit'` — превышен лимит запросов (HTTP 429), `retryAfterMs` подскажет паузу;
 * - `'unsupported'` — API платформы не поддерживает саму операцию;
 * - `'network'` — ответа нет: тайм-аут, обрыв соединения, отказ DNS;
 * - `'bad_request'` — запрос отклонён валидацией API (прочие 4xx);
 * - `'server'` — сбой на стороне платформы (5xx);
 * - `'unknown'` — не подошло ни одно из вышеперечисленных.
 */
export type TBotPlatformErrorKind =
    | 'auth'
    | 'permission'
    | 'rate_limit'
    | 'unsupported'
    | 'network'
    | 'bad_request'
    | 'server'
    | 'unknown';

/** Опции конструктора {@link BotPlatformError}. */
export interface IBotPlatformErrorOptions {
    /** Категория ошибки — см. {@link TBotPlatformErrorKind}. */
    kind: TBotPlatformErrorKind;
    /** Имя платформы (`'telegram'`, `'vk'`, …), чей API отказал. */
    platform?: string;
    /** Вызванный метод API платформы (`'sendMessage'`, `'messages.send'`, …). */
    action?: string;
    /** Исходный код ошибки платформы — то, что платформа вернула в теле отказа. */
    nativeCode?: string | number;
    /** Пауза до повторной попытки, мс; платформа передаёт её только для `rate_limit`. */
    retryAfterMs?: number;
    /** Исходная ошибка (Error из HTTP-клиента, тело ответа), не теряется из-за нормализации. */
    cause?: unknown;
}

/**
 * Нормализованная ошибка API платформы.
 *
 * Единый тип для исходящих операций адаптеров: вызывающий код отличает auth,
 * permission, rate limit, unsupported и сетевой сбой одним сравнением `kind`,
 * не разбирая тексты ошибок каждой платформы. Нативная причина сохраняется
 * в `nativeCode`/`cause`/`message`, для `rate_limit` — пауза в `retryAfterMs`.
 *
 * Поле `retryable` подсказывает, стоит ли повторять операцию: сетевые сбои,
 * 5xx и rate limit — временные; auth, permission, bad_request и unsupported —
 * нет. Политика повтора (сколько раз, с каким backoff) остаётся за вызывающим
 * кодом: тип не повтаряет ничего сам, поэтому неидемпотентные операции
 * не выполняются дважды без явного решения.
 *
 * Может бросаться адаптером из `editMessage`/`deleteMessage` (и всплывает через
 * `Bot.sendTo`/`editMessage`/`deleteMessage` без изменений). Это опциональная
 * типизация отказа, а не замена `null`/`false`: встроенные адаптеры сохраняют
 * старый контракт — `editMessage` → `null`, `deleteMessage` → `false`, причина
 * в логе; `editMessage` дополнительно может заполнить `IPlatformOperationOutcome`.
 * `getContent` не бросает на отказ API: иначе платформа повторит доставку
 * вебхука. Собрать ошибку из ответа HTTP-клиента помогает
 * {@link platformErrorFromRequest}.
 *
 * @example
 * ```ts
 * try {
 *     await bot.sendTo({ platform: 'telegram', chatId }, 'Готово');
 * } catch (e) {
 *     if (e instanceof BotPlatformError) {
 *         if (e.kind === 'rate_limit') {
 *             await delay(e.retryAfterMs ?? 1000);
 *             // повторяет вызывающий код: send не идемпотентна, автоматических
 *             // повторов без политики у фреймворка нет
 *         } else if (!e.retryable) {
 *             // auth/permission/bad_request — повторять бессмысленно
 *         }
 *     }
 * }
 * ```
 */
export class BotPlatformError extends Error {
    /** Категория ошибки — см. {@link TBotPlatformErrorKind}. */
    readonly kind: TBotPlatformErrorKind;
    /** Имя платформы или `null`, если адаптер его не передал. */
    readonly platform: string | null;
    /** Метод API платформы или `null`. */
    readonly action: string | null;
    /** Исходный код ошибки платформы или `null`. */
    readonly nativeCode: string | number | null;
    /** Пауза до повторной попытки в мс или `null`. */
    readonly retryAfterMs: number | null;
    /** Временный ли отказ: повтор имеет смысл (сеть, 5xx, rate limit). */
    readonly retryable: boolean;

    constructor(message: string, options: IBotPlatformErrorOptions) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'BotPlatformError';
        this.kind = options.kind;
        this.platform = options.platform ?? null;
        this.action = options.action ?? null;
        this.nativeCode = options.nativeCode ?? null;
        this.retryAfterMs = options.retryAfterMs ?? null;
        this.retryable =
            options.kind === 'rate_limit' ||
            options.kind === 'network' ||
            options.kind === 'server';
    }
}
