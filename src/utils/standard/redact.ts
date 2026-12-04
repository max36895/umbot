/**
 * Редакция URL для логов: убирает учётные данные, секретные query-параметры
 * и похожие на секреты сегменты пути. Сам запрос не изменяется.
 */

const SENSITIVE_PARAM_NAMES =
    'token|secret|password|passwd|pass|api[-_]?key|access[-_]?key|private[-_]?key|' +
    'authorization|cookie|hash|rhash|sig|signature|response[-_]?url|credential|' +
    'client[-_]?secret|salt';
const SENSITIVE_PARAM = new RegExp(`^(?:${SENSITIVE_PARAM_NAMES})$`, 'i');
const SENSITIVE_PARAM_IN_TEXT = new RegExp(`([?&#](?:${SENSITIVE_PARAM_NAMES})=)[^&#\\s]*`, 'gi');
const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/gi;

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

/** Редакция без разбора URL: userinfo и секретные параметры регуляркой. */
function redactUrlFallback(raw: string): string {
    return raw.replace(/\/\/[^/@\s]+@/g, '//***@').replace(SENSITIVE_PARAM_IN_TEXT, '$1***');
}

/**
 * Возвращает URL, безопасный для логов.
 * @param raw Исходный URL
 * @returns URL без userinfo, секретных параметров и секретных сегментов пути
 *
 * @example
 * ```ts
 * redactUrl('https://user:pass@api.example.com/v1/KEY123/run?token=abc');
 * // 'https://***:***@api.example.com/v1/<hidden>/run?token=***'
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
        if (SENSITIVE_PARAM.test(key)) {
            parsed.searchParams.set(key, '***');
        }
    }
    const segments = parsed.pathname.split('/');
    for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        if (segment !== undefined && isSecretPathSegment(segment)) {
            segments[i] = '***';
        }
    }
    parsed.pathname = segments.join('/');
    if (parsed.hash.includes('=')) {
        const fragment = new URLSearchParams(parsed.hash.slice(1));
        for (const key of new Set(fragment.keys())) {
            if (SENSITIVE_PARAM.test(key)) {
                fragment.set(key, '***');
            }
        }
        parsed.hash = fragment.toString();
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
