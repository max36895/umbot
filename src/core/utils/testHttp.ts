import type { AppContext } from '../AppContext';
import type { IBotTestOutgoingRequest } from '../BotTest';
import type { THttpClient } from '../interfaces/IAppContext';

// Подмена клиента требует исключительного доступа к контексту на время теста.
const activeCaptures = new WeakSet<AppContext>();

/** Читает копию тела Request, сохраняя исходный поток доступным вызывающему коду. */
async function readRequestBody(request: Request): Promise<unknown> {
    if (request.body === null) {
        return null;
    }
    const copy = request.clone();
    const type = request.headers.get('content-type') ?? '';
    if (type.startsWith('multipart/form-data')) {
        return copy.formData();
    }
    if (/^(text\/|application\/(json|[^;]+\+json|xml|x-www-form-urlencoded))/.test(type)) {
        return copy.text();
    }
    return Buffer.from(await copy.arrayBuffer());
}

/** Записывает параметры fetch и передаёт запрос только заданному тестовому клиенту. */
function captureClient(outgoing: IBotTestOutgoingRequest[], respond: THttpClient): THttpClient {
    return async (input, init) => {
        const request = input instanceof Request ? input : null;
        const headers: Record<string, string> = {};
        new Headers(init?.headers ?? request?.headers).forEach((value, name) => {
            headers[name] = value;
        });
        const recorded: IBotTestOutgoingRequest = {
            url: request?.url ?? String(input),
            method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
            headers,
            body: init?.body ?? null,
        };
        outgoing.push(recorded);
        if (recorded.body === null && request !== null) {
            recorded.body = await readRequestBody(request);
        }
        return respond(input, init);
    };
}

/** Подменяет HTTP-клиент на время операции и восстанавливает его при любом исходе. */
export async function withHttpCapture<T>(
    context: AppContext,
    outgoing: IBotTestOutgoingRequest[],
    respond: THttpClient,
    operation: () => Promise<T>,
): Promise<T> {
    if (activeCaptures.has(context)) {
        throw new Error('HTTP capture: используйте отдельный Bot для параллельных сценариев.');
    }
    activeCaptures.add(context);
    const original = context.httpClient;
    context.httpClient = captureClient(outgoing, respond);
    const restore = (): void => {
        context.httpClient = original;
        activeCaptures.delete(context);
    };
    try {
        return await operation();
    } finally {
        restore();
    }
}

/** Ответ простого captureOutgoing без пользовательского HTTP-сценария. */
export function successfulTestResponse(input: Parameters<THttpClient>[0]): Promise<Response> {
    const url = input instanceof Request ? input.url : String(input);
    // VK подтверждает отправку числовым ID, а редактирование и обработку события — единицей.
    const response = /\/method\/messages\.(?:send|edit|sendMessageEventAnswer)(?:[?#]|$)/u.test(url)
        ? 1
        : {};
    return Promise.resolve(
        new Response(JSON.stringify({ ok: true, result: {}, response, status: 0 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }),
    );
}
