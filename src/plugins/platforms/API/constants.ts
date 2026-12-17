import { isSensitiveParamName, redactUrl, redactUrlsInText } from '../../../utils/standard/redact';

/**
 * Формирует сообщение об ошибке запроса к API платформы.
 * @param error Текст ошибки или объект Error (Request возвращает оба варианта)
 * @param path Имя класса/метода, из которого логируется ошибка
 * @param url URL запроса
 * @returns Готовое сообщение об ошибке с именем источника, URL и текстом ошибки
 */
export function getErrorMsg(error: Error | string, path: string, url: string | null): string {
    const safeUrl = url === null ? url : redactUrl(url);
    return `[${path}]: Произошла ошибка при отправке запроса "${safeUrl}"\nОшибка: ${error}`;
}

/**
 * Готовит значение ошибки платформы к безопасной сериализации в лог:
 * убирает секретные поля и `request_params` (VK дублирует там access_token),
 * ограничивает глубину и длину массивов. Строки дополнительно чистятся от
 * секретных URL в {@link getApiErrorLogMeta}.
 * @param value Значение payload ошибки
 * @param depth Текущая глубина рекурсии
 * @returns Очищенное значение
 */
function sanitizeErrorValue(value: unknown, depth: number = 0): unknown {
    if (depth > 3) {
        return '[truncated]';
    }
    if (value instanceof Error) {
        return value.message;
    }
    if (Array.isArray(value)) {
        return value.slice(0, 10).map((item) => sanitizeErrorValue(item, depth + 1));
    }
    if (value && typeof value === 'object') {
        const result: Record<string, unknown> = {};
        let count = 0;
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (isSensitiveParamName(key) || key === 'request_params') {
                continue;
            }
            result[key] = sanitizeErrorValue(item, depth + 1);
            count++;
            if (count >= 20) {
                break;
            }
        }
        return result;
    }
    return value;
}

/**
 * Извлекает payload ошибки из конверта ответа `data` (VK/Маруся/Viber).
 * @param data Значение поля `data` ответа API
 * @returns Payload ошибки или undefined
 */
function extractDataErrorPayload(data: unknown): unknown {
    if (!data || typeof data !== 'object') {
        return undefined;
    }
    const envelope = data as Record<string, unknown>;
    if (envelope.error !== undefined) {
        return envelope.error;
    }
    const failedList = Array.isArray(envelope.failed_list) ? envelope.failed_list : undefined;
    const hasFailedList = Boolean(failedList && failedList.length > 0);
    const statusFailed =
        envelope.status !== undefined &&
        envelope.status !== 0 &&
        typeof envelope.status_message === 'string';
    if (!hasFailedList && !statusFailed) {
        return undefined;
    }
    return {
        ...(envelope.status !== undefined ? { status: envelope.status } : {}),
        ...(typeof envelope.status_message === 'string'
            ? { status_message: envelope.status_message }
            : {}),
        ...(hasFailedList ? { failed_list: failedList } : {}),
    };
}

/**
 * Извлекает поля ошибки верхнего уровня `{ error_code, error_msg }`.
 * @param record Объект ответа/ошибки
 * @returns Безопасный объект ошибки или undefined
 */
function extractTopLevelErrorPayload(record: Record<string, unknown>): unknown {
    if (record.error_code === undefined && record.error_msg === undefined) {
        return undefined;
    }
    return {
        ...(record.error_code !== undefined ? { error_code: record.error_code } : {}),
        ...(record.error_msg !== undefined ? { error_msg: record.error_msg } : {}),
        ...(record.error_description !== undefined
            ? { error_description: record.error_description }
            : {}),
    };
}

/**
 * Сериализует payload ошибки в строку для лога.
 * @param payload Payload ошибки
 * @returns Строка или undefined
 */
function stringifyErrorPayload(payload: unknown): string | undefined {
    if (payload === undefined) {
        return undefined;
    }
    if (typeof payload === 'string') {
        return payload;
    }
    if (payload instanceof Error) {
        return payload.message;
    }
    try {
        return JSON.stringify(sanitizeErrorValue(payload));
    } catch {
        return undefined;
    }
}

/**
 * Извлекает безопасный текст ошибки платформы из обёртки API-клиента.
 * VK/Маруся возвращают ошибку конвертом `{ data: { error: {...} } }` в HTTP 200;
 * Viber кладёт подробности доставки в `failed_list`. Без разбора конверта в лог
 * попадал только общий текст без error_code/error_msg.
 * @param value Значение поля ошибки клиента
 * @returns Текст ошибки платформы или undefined
 */
function extractPlatformErrorBody(value: object): string | undefined {
    const record = value as Record<string, unknown>;
    if (typeof record.errorBody === 'string') {
        return record.errorBody;
    }
    const payload = extractDataErrorPayload(record.data) ?? extractTopLevelErrorPayload(record);
    return stringifyErrorPayload(payload);
}

/**
 * Безопасные метаданные неуспешного запроса для лога.
 *
 * API-клиенты хранят в поле ошибки как строку, так и весь `IRequestSend`.
 * Логировать объект целиком нельзя: в нём заголовки, URL и параметры платформы.
 * @param value Значение поля ошибки клиента
 * @returns HTTP-статус и тело отказа; для строки/Error — пустой объект
 */
export function getApiErrorLogMeta(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object') {
        return {};
    }
    const result = value as { httpStatus?: unknown; errorBody?: unknown };
    const rawErrorBody = extractPlatformErrorBody(value);
    const errorBody = rawErrorBody === undefined ? undefined : redactUrlsInText(rawErrorBody);
    return {
        ...(typeof result.httpStatus === 'number' ? { httpStatus: result.httpStatus } : {}),
        ...(errorBody === undefined
            ? {}
            : { errorBody: errorBody.length > 1000 ? `${errorBody.slice(0, 1000)}…` : errorBody }),
    };
}

/**
 * Формирует сообщение об ошибке при отсутствии токена платформы.
 * @param platform Идентификатор платформы (например, константа T_VK)
 * @param methodName Имя метода, который попытался выполнить запрос без токена
 * @returns Сообщение об ошибке с подсказкой проверить конфигурацию приложения
 */
export function getErrorToken(platform: string, methodName: string): string {
    return `[${methodName}]: Не указан токен для платформы "${platform}". Убедитесь что приложение настроено корректно, и указаны все необходимые для работы токены.`;
}
