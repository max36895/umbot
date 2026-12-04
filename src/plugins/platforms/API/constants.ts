import { redactUrl, redactUrlsInText } from '../../../utils/standard/redact';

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
    const errorBody =
        typeof result.errorBody === 'string' ? redactUrlsInText(result.errorBody) : undefined;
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
