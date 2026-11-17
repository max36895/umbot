import type { IncomingMessage } from 'node:http';
import type { IIngressResult, IPlatformAdapter } from '../interfaces/IBot';
import type { IRequestData } from './http';
import { isPromise } from '../../utils/isPromise';

interface IIngressMatch {
    appType: string;
    adapter: IPlatformAdapter;
    result: IIngressResult;
}

/** Ingress в порядке регистрации. JSON-путь не создаёт промис или объект запроса. */
export function routeIngress(
    platforms: Record<string, IPlatformAdapter>,
    req: IncomingMessage,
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
            method: req.method ?? '',
            url: req.url ?? '',
            headers: req.headers,
            rawBodyBuffer: data.buffer,
            rawBody: data.text,
        });
        if (isPromise(result)) {
            return result.then((resolved) =>
                resolved === null
                    ? routeIngress(platforms, req, data, position)
                    : { appType, adapter, result: resolved },
            );
        }
        if (result !== null) {
            return { appType, adapter, result };
        }
    }
    return null;
}
