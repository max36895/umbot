import type { IncomingHttpHeaders } from 'node:http';
import type { IIngressResult, IPlatformAdapter } from '../interfaces/IBot';
import type { IRequestData } from './http';
import { isPromise } from '../../utils/isPromise';

/**
 * Минимальные поля HTTP-запроса для ingress-хука. `webhookHandle` передаёт
 * `IncomingMessage`, `webhookEvent` — восстановленный запрос serverless-события.
 */
export interface IIngressTransport {
    method?: string | undefined;
    url?: string | undefined;
    headers: IncomingHttpHeaders;
}

interface IIngressMatch {
    appType: string;
    adapter: IPlatformAdapter;
    result: IIngressResult;
}

/** Ingress в порядке регистрации. JSON-путь не создаёт промис или объект запроса. */
export function routeIngress(
    platforms: Record<string, IPlatformAdapter>,
    request: IIngressTransport,
    data: IRequestData,
    skip = 0,
): IIngressMatch | null | Promise<IIngressMatch | null> {
    let position = 0;
    for (const appType in platforms) {
        if (position++ < skip) {
            continue;
        }
        const adapter = platforms[appType];
        if (!adapter?.handleIngress) {
            continue;
        }
        const result = adapter.handleIngress({
            method: request.method ?? '',
            url: request.url ?? '',
            headers: request.headers,
            rawBodyBuffer: data.buffer,
            rawBody: data.text,
        });
        if (isPromise(result)) {
            return result.then((resolved) =>
                resolved === null
                    ? routeIngress(platforms, request, data, position)
                    : { appType, adapter, result: resolved },
            );
        }
        if (result !== null) {
            return { appType, adapter, result };
        }
    }
    return null;
}
