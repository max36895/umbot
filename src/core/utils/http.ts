import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IBotResponse, IBotResponseState, TBotAuth, TBotResponseCb } from '../interfaces/IBot';

/** Максимальный размер тела входящего запроса (2 МБ). */
export const MAX_REQUEST_SIZE = 1024 * 1024 * 2;

/**
 * Тело входящего запроса превысило {@link MAX_REQUEST_SIZE}.
 * Вебхук отвечает на неё 413: это ошибка клиента, а не сбой сервера.
 */
export class RequestBodyTooLargeError extends Error {
    constructor() {
        super('Request too large');
        this.name = 'RequestBodyTooLargeError';
    }
}

/**
 * Токен из заголовка Authorization (префикс `Bearer ` отбрасывается).
 * @param header Значение заголовка
 * @returns Токен или `null`, если заголовка нет
 */
export function getBearerToken(header: unknown): TBotAuth {
    if (header === null || header === undefined) {
        return null;
    }
    const raw = Array.isArray(header) ? (header.length === 1 ? header[0] : undefined) : header;
    if (typeof raw !== 'string') {
        return null;
    }
    const value = raw.trim();
    if (!value) {
        return null;
    }
    const match = /^Bearer[ \t]+/i.exec(value);
    return match ? value.slice(match[0].length).trim() : value;
}

/**
 * Отправка ответа платформы по умолчанию: JSON-объект или текст.
 * @param res HTTP-ответ
 * @param state Статус, тело и опциональные заголовки ответа
 */
export function defaultSend(res: ServerResponse, state: IBotResponse): void {
    res.statusCode = state.statusCode;
    // Заголовки ответа задаются до end(): после него Node бросит
    // ERR_HTTP_HEADERS_SENT, а challenge-ответы некоторых протоколов
    // требуют собственных заголовков (например, Content-Type протокола).
    let hasContentType = false;
    const headers = state.headers;
    if (headers) {
        for (const [name, value] of Object.entries(headers)) {
            res.setHeader(name, value);
            hasContentType ||= name.toLowerCase() === 'content-type';
        }
    }
    const isBodyString = typeof state.body === 'string';
    if (!hasContentType) {
        res.setHeader('Content-Type', isBodyString ? 'text/plain' : 'application/json');
    }
    res.end(isBodyString ? state.body : JSON.stringify(state.body));
}

/** Отправляет JSON-ответ и возвращает точное тело для повторной доставки. */
export function sendJsonResponse(
    res: ServerResponse,
    statusCode: number,
    body: object,
): string | undefined {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json');
    const json = JSON.stringify(body);
    res.end(json);
    return json;
}

/**
 * Отправка ответа платформы через пользовательский колбек, если он задан.
 * @param req HTTP-запрос
 * @param res HTTP-ответ
 * @param state Статус и тело ответа
 * @param responseCb Пользовательская обработка ответа
 * @returns Результат колбэка (включая промис) или `undefined` при отправке по умолчанию
 */
export function send(
    req: IncomingMessage,
    res: ServerResponse,
    state: IBotResponseState,
    responseCb?: (...args: Parameters<TBotResponseCb>) => unknown,
): unknown {
    if (responseCb) {
        return responseCb(req, res, state);
    }
    defaultSend(res, state);
}

/** Тело входящего HTTP-запроса: исходные байты и их UTF-8-декодирование. */
export interface IRequestData {
    /**
     * Тело запроса — исходные байты без преобразований. Подписи вебхуков
     * считаются от них: повторное кодирование строки не всегда восстанавливает
     * исходные байты.
     */
    buffer: Buffer;
    /** То же тело, декодированное как UTF-8 — для разбора JSON/form. */
    text: string;
}

/**
 * Читает тело входящего HTTP-запроса целиком, с ограничением размера
 * ({@link MAX_REQUEST_SIZE}) и тайм-аутом 30 секунд — защита от зависших запросов
 * (клиент отключился без end/error).
 * @param req Входящий HTTP-запрос
 * @returns Тело запроса: исходные байты и UTF-8-строка
 */
export function readRequestData(req: IncomingMessage): Promise<IRequestData> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let totalLength = 0;
        let finished = false;

        const cleanup = (): void => {
            if (!finished) {
                finished = true;
                clearTimeout(timeoutId);
                req.removeListener('data', onData);
                req.removeListener('end', onEnd);
                req.removeListener('error', onError);
            }
        };

        const onData = (chunk: Buffer): void => {
            chunks.push(chunk);
            totalLength += chunk.length;
            if (totalLength > MAX_REQUEST_SIZE) {
                cleanup();
                // Остаток тела выбрасываем без буферизации: ответ 413 можно
                // отправить, только пока сокет открыт.
                const discard = (): void => undefined;
                req.on('data', discard);
                req.on('error', discard);
                req.resume?.();
                reject(new RequestBodyTooLargeError());
            }
        };

        const onEnd = (): void => {
            cleanup();
            // Тело из одного чанка (типичный вебхук) — без копирования в Buffer.concat.
            const buffer = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks);
            resolve({ buffer, text: buffer.toString() });
        };

        const onError = (err: Error): void => {
            cleanup();
            reject(err);
        };

        const timeoutId = setTimeout(() => {
            if (!finished) {
                cleanup();
                req.destroy(new Error('Request timeout'));
                reject(new Error('Request timeout'));
            }
        }, 30000).unref();

        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onError);
    });
}

/** Нормализует регистр заголовков внешнего входа, исключая прототипно-опасные ключи. */
export function normalizeWebhookHeaders(headers: Record<string, unknown>): Record<string, unknown> {
    // Внешний transport может сохранить регистр имён из исходного запроса;
    // единый нижний регистр позволяет адаптерам одинаково проверять заголовки.
    const normalizedHeaders: Record<string, unknown> = {};
    for (const name of Object.keys(headers)) {
        const lowerName = name.toLowerCase();
        // Прототипные ключи не копируем: заголовки serverless-события приходят
        // от отправителя запроса; присваивание по ключу __proto__ способно
        // подменить прототип объекта и повлиять на проверку подписи.
        if (lowerName === '__proto__' || lowerName === 'constructor' || lowerName === 'prototype') {
            continue;
        }
        normalizedHeaders[lowerName] = headers[name];
    }

    return normalizedHeaders;
}
