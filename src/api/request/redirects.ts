/** Общая политика редиректов HTTP-клиента и потоковых загрузок. @internal */
export const MAX_REDIRECTS = 3;
/** @internal */
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
    'authorization',
    'cookie',
    'proxy-authorization',
    'referer',
    'x-viber-auth-token',
]);

/** Проверяет точный host:port, протокол и отсутствие URL-учётных данных. @internal */
export function resolveRedirectUrl(
    currentUrl: string,
    location: string,
    allowRedirectHosts: readonly string[],
): { url: string; crossOrigin: boolean } {
    let next: URL;
    try {
        next = new URL(location, currentUrl);
    } catch {
        throw new Error('Request: редирект содержит некорректный Location.');
    }
    const current = new URL(currentUrl);
    if (next.username || next.password) {
        throw new Error('Request: редирект с логином или паролем в URL запрещён.');
    }
    // Понижение https → http унесло бы заголовки с секретами открытым текстом.
    if (
        next.protocol !== 'https:' &&
        !(current.protocol === 'http:' && next.protocol === 'http:')
    ) {
        throw new Error('Request: редирект с понижением протокола запрещён.');
    }
    const host = next.hostname.toLowerCase();
    const hostWithPort = next.host.toLowerCase();
    const allowed = allowRedirectHosts.some((item) => {
        const allowedHost = item.trim().toLowerCase();
        if (allowedHost.length === 0) {
            return false;
        }
        // Запись с портом — точное совпадение hostname:port; без порта —
        // только порт протокола по умолчанию (URL нормализует его в '').
        if (!allowedHost.includes(':')) {
            return allowedHost === host && next.port === '';
        }
        // URL нормализует явные :443/:80 в пустой port.
        const defaultPort = next.protocol === 'https:' ? '443' : '80';
        return (
            allowedHost === hostWithPort ||
            (next.port === '' && allowedHost === `${host}:${defaultPort}`)
        );
    });
    if (!allowed) {
        throw new Error(
            `Request: редирект на адрес "${hostWithPort}" не разрешён (allowRedirectHosts).`,
        );
    }
    return { url: next.href, crossOrigin: next.origin !== current.origin };
}

/** Не переносит учётные данные и Referer на другой origin. @internal */
export function withoutSensitiveHeaders(options: RequestInit): RequestInit {
    if (!options.headers) {
        return options;
    }
    if (options.headers instanceof Headers || Array.isArray(options.headers)) {
        const copy = new Headers(options.headers);
        for (const name of SENSITIVE_REDIRECT_HEADERS) {
            copy.delete(name);
        }
        return { ...options, headers: copy };
    }
    const copy: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers)) {
        if (!SENSITIVE_REDIRECT_HEADERS.has(name.toLowerCase())) {
            copy[name] = value;
        }
    }
    return { ...options, headers: copy };
}
