/**
 * Нормализация отказов HTTP-клиента в типизированные ошибки платформы.
 * Помощник для авторов адаптеров и прямых вызовов API: классификация по
 * HTTP-статусу и телу отказа без разбора текста ошибки каждой платформы.
 */
import { BotPlatformError, TBotPlatformErrorKind } from '../../core/utils/errors';
import { IRequestSend } from '../interfaces/IRequest';

/** Опции сборки {@link BotPlatformError} из результата запроса. */
export interface IPlatformErrorOptions {
    /** Имя платформы (`'telegram'`, `'vk'`, …) — попадает в ошибку и логи. */
    platform?: string;
    /** Вызванный метод API платформы (`'sendMessage'`, `'messages.send'`, …). */
    action?: string;
    /** Исходный код ошибки платформы, извлечённый адаптером из тела отказа. */
    nativeCode?: string | number;
    /**
     * Явная пауза до повтора (мс); без неё для 429 берётся `Retry-After`
     * из заголовков ответа, затем `retry_after` из тела.
     */
    retryAfterMs?: number;
    /** Дополнительный контекст (объект ответа API), сохраняется в `cause`. */
    cause?: unknown;
}

/**
 * Достаёт паузу повтора из тела ответа 429: `parameters.retry_after` (Telegram)
 * или `retry_after` на верхнем уровне (некоторые API кладут его без обёртки).
 * @param errorBody Тело ответа со статусом 429
 * @returns Пауза в секундах или `null`, если её нет
 */
export function extractRetryAfterSeconds(errorBody: string | undefined): number | null {
    if (!errorBody) {
        return null;
    }
    try {
        const parsed = JSON.parse(errorBody) as {
            parameters?: { retry_after?: unknown };
            retry_after?: unknown;
        };
        const retryAfter = parsed.parameters?.retry_after ?? parsed.retry_after;
        return typeof retryAfter === 'number' && retryAfter >= 0 && Number.isFinite(retryAfter)
            ? retryAfter
            : null;
    } catch {
        // Тело не JSON (HTML-страница ошибки, текст) — паузы повтора в нём нет.
        return null;
    }
}

/**
 * Разбирает заголовок `Retry-After` (RFC 7231): секунды либо HTTP-дата.
 *
 * Slack и часть других API сообщают паузу только заголовком: разбор нужен,
 * чтобы `platformErrorFromRequest` заполнил `retryAfterMs` и из него.
 *
 * @param value Значение заголовка
 * @returns Пауза в миллисекундах или `null`, если заголовка нет либо он не разобран
 *
 * @example
 * ```ts
 * parseRetryAfterHeader('5'); // 5000
 * parseRetryAfterHeader('Wed, 21 Oct 2015 07:28:00 GMT'); // мс до указанной даты
 * ```
 */
export function parseRetryAfterHeader(value: string | undefined): number | null {
    if (value === undefined || value.trim() === '') {
        return null;
    }
    const seconds = Number(value);
    if (Number.isFinite(seconds)) {
        return seconds >= 0 ? seconds * 1000 : null;
    }
    const dateMs = Date.parse(value);
    return Number.isNaN(dateMs) ? null : Math.max(0, dateMs - Date.now());
}

/**
 * Ищет заголовок без учёта регистра: Request отдаёт имена в нижнем регистре,
 * но `IRequestSend` может собрать и внешний код.
 * @param headers Заголовки ответа
 * @param name Имя в нижнем регистре
 * @returns Значение или `undefined`
 */
function getResponseHeader(
    headers: Readonly<Record<string, string>> | undefined,
    name: string,
): string | undefined {
    if (!headers) {
        return undefined;
    }
    const direct = headers[name];
    if (typeof direct === 'string') {
        return direct;
    }
    for (const key of Object.keys(headers)) {
        const value = headers[key];
        if (key.toLowerCase() === name && typeof value === 'string') {
            return value;
        }
    }
    return undefined;
}

/**
 * Классифицирует HTTP-статус отказа API.
 * @param status HTTP-статус ответа; `undefined` — ответа не было (сеть, тайм-аут)
 * @returns Категория {@link TBotPlatformErrorKind}
 */
function classifyStatus(status: number | undefined): TBotPlatformErrorKind {
    if (status === undefined) {
        return 'network';
    }
    if (status === 401) {
        return 'auth';
    }
    if (status === 403) {
        return 'permission';
    }
    if (status === 429) {
        return 'rate_limit';
    }
    if (status >= 400 && status < 500) {
        return 'bad_request';
    }
    if (status >= 500 && status < 600) {
        return 'server';
    }
    return 'unknown';
}

/**
 * Собирает {@link BotPlatformError} из неуспешного результата `Request.send()`.
 *
 * Адаптер может проверить `res.status` после вызова API и вместо ручной записи
 * в `sendFailed`/лог отдать вызывающему коду (`Bot.sendTo`, `bot.editMessage`)
 * категорию отказа, нативный код и паузу повтора. Нативная причина из `Request`
 * (текст с уже скрытым токеном, статус и тело отказа) сохраняется в `message`
 * и `cause`. Это опциональная типизация: встроенные адаптеры возвращают
 * `null`/`false`, а `getContent` не бросает на отказ API — иначе платформа
 * повторит доставку вебхука.
 *
 * @param result Неуспешный результат запроса (`status: false`)
 * @param options Платформа, метод API и известный адаптеру нативный код
 * @returns Ошибка для `throw` из адаптера
 *
 * @example
 * ```ts
 * // Внутри адаптера или прямого вызова API платформы
 * const res = await myApi.sendMessage(chatId, text);
 * if (!res.status) {
 *     throw platformErrorFromRequest(res, { platform: 'telegram', action: 'sendMessage' });
 * }
 * ```
 */
export function platformErrorFromRequest<T>(
    result: IRequestSend<T>,
    options: IPlatformErrorOptions = {},
): BotPlatformError {
    if (result.status) {
        // Смешение успешного результата с ошибкой — ошибка вызывающего кода:
        // молча возвращать её как отказ нельзя, диагноз в сообщении.
        throw new Error(
            'platformErrorFromRequest(): результат запроса успешен — вызовите метод только для status: false.',
        );
    }
    const kind = classifyStatus(result.httpStatus);
    // Пауза повтора в мс: явное значение опций главнее; для rate_limit без него —
    // заголовок Retry-After (так делает Slack), затем retry_after из тела
    // (Telegram). Отсутствует — поле станет null.
    let retryAfterMs: number | undefined = options.retryAfterMs;
    if (retryAfterMs === undefined && kind === 'rate_limit') {
        const headerMs = parseRetryAfterHeader(getResponseHeader(result.headers, 'retry-after'));
        if (headerMs !== null) {
            retryAfterMs = headerMs;
        } else {
            const seconds = extractRetryAfterSeconds(result.errorBody);
            if (seconds !== null) {
                retryAfterMs = seconds * 1000;
            }
        }
    }
    const reason = result.err !== undefined ? String(result.err) : 'Ответ API без ошибки клиента';
    const scope = [options.platform, options.action].filter(Boolean).join(' ');
    return new BotPlatformError(scope ? `${scope}: ${reason}` : reason, {
        kind,
        // exactOptionalPropertyTypes: поля без значения не добавляем, чтобы
        // не протаскивать undefined в типизированные опции.
        ...(options.platform !== undefined ? { platform: options.platform } : {}),
        ...(options.action !== undefined ? { action: options.action } : {}),
        ...(options.nativeCode !== undefined ? { nativeCode: options.nativeCode } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        cause: result,
    });
}
