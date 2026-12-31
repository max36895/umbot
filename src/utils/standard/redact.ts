/**
 * Редакция URL для логов: убирает учётные данные, секретные query-параметры
 * и похожие на секреты сегменты пути. Сам запрос не изменяется.
 */

const SENSITIVE_PARAM_PATTERNS = [
    'token',
    'secret',
    'password',
    'passwd',
    'pass',
    'key',
    'api[-_]?key',
    'access[-_]?key',
    'private[-_]?key',
    'authorization',
    'cookie',
    'hash',
    'rhash',
    'sig',
    'signature',
    'response[-_]?url',
    'credential',
    'client[-_]?secret',
    'salt',
    'session(?:[-_]?id)?',
    'auth(?:[-_]?code)?',
    'jwt',
    'code',
];
const SENSITIVE_PARAM = new RegExp(`^(?:${SENSITIVE_PARAM_PATTERNS.join('|')})$`, 'i');
const SENSITIVE_WORDS = new Set([
    'token',
    'secret',
    'password',
    'passwd',
    'pass',
    'authorization',
    'cookie',
    'hash',
    'rhash',
    'sig',
    'signature',
    'credential',
    'salt',
]);
const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/gi;
const FALLBACK_PARAM = /([?&#])([^=&?#\s]+)=([^&#\s]*)/g;

/**
 * Декодирует имя параметра, не падая на битой percent-последовательности.
 * @param name Имя параметра
 * @returns Декодированное имя или исходное при ошибке
 */
function decodeParamName(name: string): string {
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
}

/**
 * Похоже ли имя параметра на секретное: точное совпадение или составное
 * (`secret_key`, `access_token`, `accessToken`, `x-api-key`, `client_secret`).
 * Имя декодируется из percent-формы, camelCase разбивается на слова; проверяются
 * отдельные секретные слова и соседние пары слов. Без сложных регулярок.
 * @param name Имя query-параметра или поля
 * @returns true, если значение параметра нужно скрыть
 */
export function isSensitiveParamName(name: string): boolean {
    const decoded = decodeParamName(name);
    const lower = decoded.toLowerCase();
    if (SENSITIVE_PARAM.test(lower)) {
        return true;
    }
    const normalized = decoded
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    const parts = normalized ? normalized.split('_').filter(Boolean) : [];
    if (parts.some((part) => SENSITIVE_WORDS.has(part))) {
        return true;
    }
    // Составные из двух слов: api-key/x-api-key, access_key, client-secret и т.п.
    for (let i = 0; i + 1 < parts.length; i++) {
        if (SENSITIVE_PARAM.test(`${parts[i]}_${parts[i + 1]}`)) {
            return true;
        }
    }
    return false;
}

/** Декодирует сегмент пути, не падая на битой последовательности. */
function decodeSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

/**
 * Похож ли сегмент пути на секрет: короткий префикс ключа, sk_/pk_ или
 * длинная смешанная строка. Ресурсные id в логах тоже скрываются.
 */
function isSecretPathSegment(segment: string): boolean {
    const value = decodeSegment(segment);
    if (value.length < 4) {
        return false;
    }
    if (/^(?:key|token|secret|api[-_]?key)[-_]?[a-z0-9]{3,}$/i.test(value)) {
        return true;
    }
    if (/^(?:sk|pk|rk)_[a-z0-9]{8,}$/i.test(value)) {
        return true;
    }
    return value.length >= 32 && /[a-z]/i.test(value) && /\d/.test(value);
}

/** Telegram помещает секрет в путь API и URL загрузки файлов независимо от формата. */
function redactTelegramPath(hostname: string, segments: string[]): void {
    if (hostname !== 'api.telegram.org') {
        return;
    }
    const tokenIndex = segments[1] === 'file' ? 2 : 1;
    const tokenSegment = segments[tokenIndex];
    if (tokenSegment?.startsWith('bot') && tokenSegment.length > 3) {
        segments[tokenIndex] = 'bot***';
    }
}

/** Редакция без разбора URL: userinfo и секретные параметры регуляркой. */
function redactUrlFallback(raw: string): string {
    const withoutUserinfo = raw.replace(/\/\/[^/@\s]+@/g, '//***@');
    return withoutUserinfo.replace(
        FALLBACK_PARAM,
        (_match, separator: string, key: string, value: string) =>
            isSensitiveParamName(key) ? `${separator}${key}=***` : `${separator}${key}=${value}`,
    );
}

/**
 * Возвращает URL, безопасный для логов.
 * @param raw Исходный URL
 * @returns URL без userinfo, секретных параметров и секретных сегментов пути
 *
 * @example
 * ```ts
 * const safe = redactUrl('https://user:pass@api.example.com/v1/KEY123/run?token=abc');
 * // userinfo, секретный сегмент пути и token заменяются на '***'
 * ```
 */
export function redactUrl(raw: string): string {
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        return redactUrlFallback(raw);
    }
    if (parsed.username || parsed.password) {
        parsed.username = '***';
        if (parsed.password) {
            parsed.password = '***';
        }
    }
    for (const key of new Set(parsed.searchParams.keys())) {
        if (isSensitiveParamName(key)) {
            parsed.searchParams.set(key, '***');
        }
    }
    const segments = parsed.pathname.split('/');
    redactTelegramPath(parsed.hostname, segments);
    for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        if (segment !== undefined && isSecretPathSegment(segment)) {
            segments[i] = '***';
        }
    }
    parsed.pathname = segments.join('/');
    if (parsed.hash) {
        const rawFragment = parsed.hash.slice(1);
        const queryIndex = rawFragment.indexOf('?');
        // SPA-маршрут в fragment (`#/route?token=...`) сохраняет путь: разбираем
        // только часть после `?`, а не весь fragment как query-строку.
        const prefix = queryIndex === -1 ? '' : rawFragment.slice(0, queryIndex);
        const queryPart = queryIndex === -1 ? rawFragment : rawFragment.slice(queryIndex + 1);
        if (queryIndex !== -1 || queryPart.includes('=')) {
            const fragment = new URLSearchParams(queryPart);
            for (const key of new Set(fragment.keys())) {
                if (isSensitiveParamName(key)) {
                    fragment.set(key, '***');
                }
            }
            const suffix = fragment.toString();
            parsed.hash = prefix ? `${prefix}?${suffix}` : suffix;
        }
    }
    return parsed.toString();
}

/**
 * Редактирует все URL внутри текста ошибки.
 * @param text Текст с URL или без них
 * @returns Текст, в котором каждый URL прошёл {@link redactUrl}
 *
 * @example
 * ```ts
 * redactUrlsInText('Запрос https://user:pass@example.com/?token=abc не удался');
 * ```
 */
export function redactUrlsInText(text: string): string {
    return text.replace(URL_IN_TEXT, (url) => redactUrl(url));
}
