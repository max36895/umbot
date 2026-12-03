import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AppContext } from '../AppContext';
import { EMetric, type TAppType } from '../interfaces/IAppContext';
import type {
    IAckEarly,
    IBotResponseState,
    IPlatformAdapter,
    ISplitDeliveryResult,
    TBotAuth,
    TBotContent,
    TBotResponseCb,
    TRunResult,
} from '../interfaces/IBot';
import type {
    IDeliveryDedup,
    IDeliveryHandle,
    TDeliveryAcceptance,
} from '../interfaces/ICoordination';
import { isPromise } from '../../utils/isPromise';
import { createAckContext, type IAckContext } from './AckContext';
import { DeliveryDedup } from './DeliveryDedup';
import type { TraceHost } from './diagnostics/Diagnostics';
import { BotBadRequestError } from './errors';
import {
    defaultSend,
    getBearerToken,
    MAX_REQUEST_SIZE,
    normalizeWebhookHeaders,
    readRequestData,
    send,
    type IRequestData,
} from './http';
import { routeIngress } from './IngressRouter';
import type { PendingOperations } from './PendingOperations';
import { WebhookClientSignal } from './WebhookClientSignal';

/**
 * Результат обработки входящего события серверлесс-платформы (например, Yandex Cloud Functions).
 * Содержит HTTP-статус и тело ответа, которые нужно вернуть из cloud-функции.
 */
export interface IWebhookEventResult {
    /**
     * HTTP-статус ответа (200, 400, 401, 404, 500).
     */
    statusCode: number;
    /**
     * Тело ответа платформы или `null`, если ответ отсутствует.
     */
    body: TRunResult | null;
    /**
     * Заголовки ответа, если их задал ingress-хук (`IIngressAck.headers`):
     * например, `Content-Type` для challenge-ответа.
     */
    headers?: Record<string, string>;
}

/**
 * Опции `webhookEvent` для serverless-события с HTTP-метаданными.
 *
 * Передача объекта включает ingress-путь: `handleIngress` адаптеров получает
 * метод, URL, заголовки и исходные байты тела. Без опций `webhookEvent`
 * разбирает тело как JSON.
 *
 * @example
 * ```ts
 * declare const bot: Bot;
 *
 * const event = {
 *     body: 'payload=%7B%22message%22%3A%7B%22text%22%3A%22hi%22%7D%7D',
 *     headers: { 'content-type': 'application/x-www-form-urlencoded' },
 *     httpMethod: 'POST',
 *     url: '/webhook',
 * };
 * const result = await bot.webhookEvent(event.body, event.headers, '203.0.113.10', {
 *     method: event.httpMethod,
 *     url: event.url,
 * });
 * ```
 */
export interface IWebhookEventOptions {
    /** HTTP-метод исходного запроса; по умолчанию `POST` */
    method?: string;
    /** URL исходного запроса с query-строкой; по умолчанию `/` */
    url?: string;
}

/** Итог ingress для webhookEvent: готовый ответ или продолжение pipeline. */
type TWebhookEventIngressResult =
    { response: IWebhookEventResult } | { ingress: Awaited<ReturnType<typeof routeIngress>> };

interface IBatchDelivery {
    diagnosticHost: TraceHost | undefined;
    req: IncomingMessage;
    res: ServerResponse;
    responseCb: TBotResponseCb | undefined;
    appType: string;
    adapter: IPlatformAdapter;
    auth: TBotAuth;
    clientIp: string | undefined;
    startTimer: number;
    deadlineMs: number | null;
    receiptMs: number;
    split: unknown[] | ISplitDeliveryResult;
    clientAbort: () => AbortSignal;
}

/** Состояние одной принятой HTTP-доставки; не разделяется между запросами. */
interface IWebhookExchange {
    req: IncomingMessage;
    res: ServerResponse;
    responseCb: TBotResponseCb | undefined;
    appType: string | null;
    adapter: IPlatformAdapter | undefined;
    query: TBotContent;
    receiptMs: number;
    startTimer: number;
    delivery: IDeliveryHandle | null;
    serverError: boolean;
    queryParsed: boolean;
    acked: boolean;
    ackContext: IAckContext | null;
}

type TDetectPlatform = (query: unknown, headers: Record<string, unknown>) => TAppType | null;

type TRunTurn = (
    appType: TAppType | null,
    content: TBotContent,
    auth: TBotAuth,
    clientIp: string | undefined,
    onAckEarly?: (ack: IAckEarly) => void,
    host?: TraceHost,
) => Promise<TRunResult>;

/**
 * Ведёт входящую доставку от разбора запроса до финального исхода.
 * @internal
 */
export class WebhookDelivery {
    readonly #appContext: AppContext;
    readonly #operations: PendingOperations;
    readonly #detectPlatform: TDetectPlatform;
    readonly #runTurn: TRunTurn;
    readonly #webhookResponses = new WeakSet<ServerResponse>();
    #deliveryDedup: IDeliveryDedup;
    #dedupUsed = false;

    constructor(
        appContext: AppContext,
        operations: PendingOperations,
        detectPlatform: TDetectPlatform,
        runTurn: TRunTurn,
    ) {
        this.#appContext = appContext;
        this.#operations = operations;
        this.#detectPlatform = detectPlatform;
        this.#runTurn = runTurn;
        this.#deliveryDedup = new DeliveryDedup(appContext);
    }

    get dedupUsed(): boolean {
        return this.#dedupUsed;
    }

    /** Подменяет провайдер до запуска обработки. */
    setDedup(dedup: IDeliveryDedup | null): void {
        this.#deliveryDedup = dedup ?? new DeliveryDedup(this.#appContext);
    }

    /** Освобождает ресурсы провайдера после завершения доставок. */
    destroy(): void | Promise<void> {
        return this.#deliveryDedup.destroy?.();
    }

    /** Принимает HTTP-доставку и владеет ответом до её завершения. */
    handle(req: IncomingMessage, res: ServerResponse, responseCb?: TBotResponseCb): Promise<void> {
        if (this.#operations.closing) {
            this.#webhookHandleError(req, res, 503, responseCb, 'Service Unavailable', false);
            return Promise.resolve();
        }
        if (this.#isWebhookError(req, res, responseCb)) {
            return Promise.resolve();
        }
        return this.#webhookHandleImpl(req, res, responseCb);
    }

    /** Обрабатывает серверлесс-доставку и возвращает ответ для хоста. */
    event(
        data: string | Buffer | object | null,
        headers: Record<string, unknown> = {},
        clientIp?: string,
        options?: IWebhookEventOptions,
    ): Promise<IWebhookEventResult> {
        if (this.#operations.closing) {
            return Promise.resolve({ statusCode: 503, body: 'Service Unavailable' });
        }
        this.#operations.start();
        let result: Promise<IWebhookEventResult>;
        try {
            // JSON-путь обходится без промежуточных обёрток тела и запроса.
            result =
                options === undefined
                    ? this.#webhookEventJson(data, headers, clientIp)
                    : this.#webhookEventImpl(data, headers, clientIp, options);
        } catch (error) {
            // Синхронное исключение JSON-пути обязано стать ответом 500,
            // а не броском из cloud-функции.
            result = Promise.reject(error);
        }
        // Cloud-функция обязана вернуть HTTP-ответ: неожиданное исключение
        // (например, circular-объект в data) не должно стать unhandled rejection.
        const promise = result.catch((error: unknown) => {
            this.#appContext.logError(
                'Bot:webhookEvent(): необработанная ошибка подготовки ответа.',
                { error },
            );
            return { statusCode: 500, body: 'Internal Server Error' };
        });
        void promise.then(this.#operations.finish, this.#operations.finish);
        return promise;
    }

    /**
     * Отправляет HTTP-ответ платформе с защитой от исключений пользовательского
     * `responseCb`: колбэк может бросить синхронно или вернуть отклонённый промис
     * (async-функция). Без защиты исключение выходит из `webhookHandle` как
     * unhandled rejection и валит процесс бота. При сбое колбэка ответ отправляется
     * по умолчанию.
     */
    #sendWebhookResponse(
        req: IncomingMessage,
        res: ServerResponse,
        state: IBotResponseState,
        responseCb?: TBotResponseCb,
        trackResponse = true,
    ): void {
        if (res.writableEnded || (responseCb && this.#webhookResponses.has(res))) {
            return;
        }
        // Владение фиксируется до callback: async-отправка ещё не завершила сокет.
        if (responseCb) {
            this.#webhookResponses.add(res);
        }
        let result: unknown;
        try {
            result = send(req, res, state, responseCb);
        } catch (error) {
            this.#appContext.logError(
                'Bot:webhookHandle(): Пользовательский responseCb выбросил исключение при отправке ответа. Ответ отправлен по умолчанию.',
                { error },
            );
            this.#fallbackSend(res, state);
            return;
        }
        if (
            result &&
            typeof result === 'object' &&
            typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
            const response = (result as Promise<void>).catch((error: unknown) => {
                this.#appContext.logError(
                    'Bot:webhookHandle(): Пользовательский responseCb завершился ошибкой.',
                    { error },
                );
                if (!res.writableEnded) {
                    this.#fallbackSend(res, state);
                }
            });
            if (trackResponse) {
                void this.#operations.track(response);
            }
        }
    }

    /**
     * Резервная отправка ответа, когда колбэк пользователя упал до отправки.
     * Заголовки уже могут быть отправлены частично сработавшим колбэком —
     * тогда Node бросит ERR_HTTP_HEADERS_SENT, что здесь же и гасится.
     */
    #fallbackSend(res: ServerResponse, state: IBotResponseState): void {
        try {
            defaultSend(res, state);
        } catch (error) {
            this.#appContext.logWarn(
                'Bot:webhookHandle(): Не удалось отправить ответ по умолчанию (заголовки уже отправлены).',
                { error },
            );
        }
    }

    #isWebhookError(
        req: IncomingMessage,
        res: ServerResponse,
        responseCb?: TBotResponseCb,
    ): boolean {
        const method = req.method ?? '';
        // GET разрешён только протоколам с ingress-хуком для проверки адреса;
        // прочие методы ядро не принимает вовсе.
        if (
            method !== 'POST' &&
            !(
                method === 'GET' &&
                Object.values(this.#appContext.platforms).some((adapter) => adapter.handleIngress)
            )
        ) {
            // 404, а не «плохое тело»: у не-POST запроса payload нет по определению —
            // так пробы мониторинга получают честный «метод не поддерживается».
            this.#webhookHandleError(req, res, 404, responseCb);
            return true;
        }
        const contentLength = req.headers['content-length'];
        if (contentLength && parseInt(contentLength) > MAX_REQUEST_SIZE) {
            this.#webhookHandleError(req, res, 413, responseCb);
            return true;
        }
        return false;
    }

    #webhookHandleError(
        req: IncomingMessage,
        res: ServerResponse,
        code: number,
        responseCb?: TBotResponseCb,
        customBody?: string,
        trackResponse = true,
    ): void {
        let body = 'Bad Request';
        let statusCode = code;
        switch (code) {
            case 400:
                body = customBody ?? 'Empty request';
                break;
            case 422:
                statusCode = 400;
                body = 'Invalid JSON';
                break;
            case 413:
                body = 'Request entity too large';
                break;
            case 401:
                body = 'Invalid token';
                break;
            case 404:
                body = 'Not found';
                break;
            case 503:
                body = 'Service Unavailable';
                break;
            case 500:
                body = 'Internal Server Error';
                break;
        }
        return this.#sendWebhookResponse(
            req,
            res,
            {
                statusCode,
                body,
                defaultSend,
            },
            responseCb,
            trackResponse,
        );
    }

    /**
     * Доводит обработку доставки до конца, включая запросы с ранним HTTP-подтверждением.
     */
    async #webhookHandleImpl(
        req: IncomingMessage,
        res: ServerResponse,
        responseCb?: TBotResponseCb,
    ): Promise<void> {
        const diagnostics = this.#appContext.diagnostics;
        const ingressHost = diagnostics?.create(null, 'ingress');
        const exchange: IWebhookExchange = {
            req,
            res,
            responseCb,
            receiptMs: Date.now(),
            startTimer: 0,
            appType: null,
            adapter: undefined,
            query: null,
            delivery: null,
            serverError: false,
            queryParsed: false,
            acked: false,
            ackContext: null,
        };
        let clientAbort: WebhookClientSignal | null = null;
        const getClientSignal = (): AbortSignal =>
            (clientAbort ??= new WebhookClientSignal(res)).signal;
        this.#operations.start();
        try {
            exchange.startTimer = this.#startWebhookTimer();
            const data = await readRequestData(req);
            const auth = getBearerToken(req.headers?.authorization);
            const clientIp = req.socket?.remoteAddress;
            const routed = routeIngress(this.#appContext.platforms, req, data);
            const ingress = isPromise(routed) ? await routed : routed;
            if (!this.#resolveWebhookInput(exchange, data, ingress, ingressHost)) {
                return;
            }
            const split = exchange.adapter?.splitDelivery?.(exchange.query);
            if (split !== null && split !== undefined && exchange.adapter) {
                return await this.#processBatchDelivery(
                    this.#createBatchDelivery(
                        exchange,
                        split,
                        getClientSignal,
                        auth,
                        clientIp,
                        ingressHost,
                    ),
                );
            }
            const acceptance = this.#acceptSingleDelivery(exchange, data.text, getClientSignal);
            if (!(isPromise(acceptance) ? await acceptance : acceptance)) {
                return;
            }
            const result = await this.#runTurn(
                exchange.appType,
                exchange.query,
                auth,
                clientIp,
                (ack) => {
                    exchange.ackContext = this.#scheduleWebhookAck(exchange, ack);
                },
                ingressHost,
            );
            this.#completeWebhookTurn(exchange, result);
        } catch (error) {
            diagnostics?.unhandled(ingressHost, error);
            exchange.serverError = this.#handleWebhookFailure(exchange, error);
        } finally {
            diagnostics?.endOptional(ingressHost);
            (clientAbort as WebhookClientSignal | null)?.dispose();
            exchange.ackContext?.dispose();
            const finished = this.#finishDelivery(exchange.delivery, !exchange.serverError);
            if (isPromise(finished)) {
                await finished;
            }
            this.#operations.finish();
        }
    }

    /** Принимает одиночную доставку до запуска логики, сохраняя синхронный in-memory путь. */
    #acceptSingleDelivery(
        exchange: IWebhookExchange,
        body: string,
        clientSignal: () => AbortSignal,
    ): boolean | Promise<boolean> {
        if (!exchange.appType || !exchange.adapter) {
            return true;
        }
        const accepted = this.#acceptDelivery(exchange.adapter, exchange.query, body, clientSignal);
        return isPromise(accepted)
            ? accepted.then((value) => this.#acceptWebhookDelivery(exchange, value))
            : this.#acceptWebhookDelivery(exchange, accepted);
    }

    /** Оба входа регистрируют логическую доставку у одного провайдера. */
    #acceptDelivery(
        adapter: IPlatformAdapter,
        query: unknown,
        body: string | object,
        clientSignal?: () => AbortSignal,
    ): TDeliveryAcceptance | Promise<TDeliveryAcceptance> {
        this.#dedupUsed = true;
        return clientSignal === undefined
            ? this.#deliveryDedup.accept(adapter, query, body)
            : this.#deliveryDedup.accept(adapter, query, body, clientSignal);
    }

    /** Фиксирует принятую доставку либо завершает повтор готовым подтверждением. */
    #acceptWebhookDelivery(exchange: IWebhookExchange, accepted: TDeliveryAcceptance): boolean {
        if (accepted && 'duplicate' in accepted) {
            this.#sendAckResponse(
                exchange.req,
                exchange.res,
                accepted.respond,
                exchange.responseCb,
            );
            return false;
        }
        exchange.delivery = accepted;
        return true;
    }

    /** Разрешает ingress или JSON-вход и завершает challenge/отказы до запуска логики. */
    #resolveWebhookInput(
        exchange: IWebhookExchange,
        data: IRequestData,
        ingress: Awaited<ReturnType<typeof routeIngress>>,
        ingressHost?: TraceHost,
    ): boolean {
        if (ingress?.result.ack) {
            if (ingress.result.ack.statusCode === 401 || ingress.result.ack.statusCode === 403) {
                const diagnostics = this.#appContext.diagnostics;
                if (diagnostics) {
                    const host = ingressHost ?? diagnostics.create(ingress.appType, 'ingress');
                    host.platform = ingress.appType;
                    diagnostics.error(host, 'ingress', undefined, 'webhook.auth_failed', true);
                }
            }
            if (this.#appContext.usedMetric) {
                this.#recordWebhookEnd(
                    ingress.appType,
                    exchange.startTimer,
                    (ingress.result.ack.statusCode ?? 200) < 400,
                );
            }
            this.#sendAckResponse(
                exchange.req,
                exchange.res,
                ingress.result.ack,
                exchange.responseCb,
            );
            return false;
        }
        // Не-POST запросы (GET/HEAD-пробы мониторинга, health-check сторонних
        // систем) на JSON-пути не несут payload: честный 404 вместо падения
        // в JSON.parse пустого тела и 422 «Невозможно распарсить тело».
        if (!ingress && (exchange.req.method ?? '') !== 'POST') {
            this.#webhookHandleError(exchange.req, exchange.res, 404, exchange.responseCb);
            return false;
        }
        exchange.query = ingress ? ingress.result.query! : JSON.parse(data.text);
        // Ingress-адаптер по контракту возвращает payload; null вместо него —
        // нарушение контракта, такому запросу честный 400, а не путь через #runTurn
        if (!exchange.query) {
            this.#webhookHandleError(exchange.req, exchange.res, 400, exchange.responseCb);
            return false;
        }
        exchange.appType = ingress
            ? ingress.appType
            : this.#detectPlatform(exchange.query, exchange.req.headers);
        exchange.adapter = ingress
            ? ingress.adapter
            : exchange.appType
              ? this.#appContext.platforms[exchange.appType]
              : undefined;
        // Ingress уже проверил подлинность; повторная проверка нужна только JSON-пути.
        if (
            !ingress &&
            exchange.adapter &&
            !this.#verifyWebhookQuery(
                exchange.appType!,
                exchange.adapter,
                exchange.req,
                data.text,
                exchange.query,
                ingressHost,
            )
        ) {
            this.#webhookHandleError(exchange.req, exchange.res, 401, exchange.responseCb);
            return false;
        }
        exchange.queryParsed = true;
        return true;
    }

    /** Формирует контекст пачки только для адаптеров, разделяющих доставку на события. */
    #createBatchDelivery(
        exchange: IWebhookExchange,
        split: unknown[] | ISplitDeliveryResult,
        clientAbort: () => AbortSignal,
        auth: TBotAuth,
        clientIp: string | undefined,
        diagnosticHost?: TraceHost,
    ): IBatchDelivery {
        return {
            diagnosticHost,
            req: exchange.req,
            res: exchange.res,
            responseCb: exchange.responseCb,
            appType: exchange.appType!,
            adapter: exchange.adapter!,
            auth,
            clientIp,
            startTimer: exchange.startTimer,
            deadlineMs: this.#getAckDeadlineFor(exchange.adapter, exchange.receiptMs),
            receiptMs: exchange.receiptMs,
            split,
            clientAbort,
        };
    }

    #startWebhookTimer(): number {
        if (!this.#appContext.usedMetric) {
            return 0;
        }
        this.#appContext.logMetric(EMetric.START_WEBHOOK, Date.now(), {});
        return performance.now();
    }

    #recordWebhookEnd(appType: string | null, startTimer: number, success: boolean): void {
        this.#appContext.logMetric(EMetric.END_WEBHOOK, performance.now() - startTimer, {
            appType,
            success,
        });
    }

    /** Проверяет legacy JSON-подпись, не записывая тело и секретные заголовки в лог. */
    #verifyWebhookQuery(
        appType: string,
        adapter: IPlatformAdapter,
        req: IncomingMessage,
        body: string,
        query: TBotContent,
        ingressHost?: TraceHost,
    ): boolean {
        if (adapter.isCorrectQuery(body, req.headers, query)) {
            return true;
        }
        const diagnostics = this.#appContext.diagnostics;
        if (diagnostics) {
            const host = ingressHost ?? diagnostics.create(appType, 'ingress');
            host.platform = appType;
            diagnostics.error(host, 'ingress', undefined, 'webhook.auth_failed', true);
        }
        this.#appContext.logError(
            `Bot:webhookHandle(): Для платформы "${appType}", пришел запрос с неверным токеном. Дальнейшая обработка запроса остановлена.`,
            {
                method: req.method,
                url: req.url,
                remoteAddress: req.socket?.remoteAddress,
                userAgent: req.headers?.['user-agent'],
            },
        );
        return false;
    }

    /** Разрешённый адаптером ack: таймер и уведомление ожидающих повторов. */
    #scheduleWebhookAck(exchange: IWebhookExchange, ack: IAckEarly): IAckContext {
        const { req, res, responseCb, appType, adapter, receiptMs, delivery } = exchange;
        const context = createAckContext(this.#getAckDeadlineFor(adapter, receiptMs), receiptMs);
        context.mark(ack);
        context.promise
            .then((allowed) => {
                exchange.acked = true;
                this.#ackDelivery(delivery, allowed);
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.WEBHOOK_ACK_EARLY, 1, { appType });
                }
                this.#sendAckResponse(req, res, allowed, responseCb);
            })
            .catch((error: unknown) => {
                this.#appContext.logError('Bot:webhookHandle(): Ошибка отправки раннего ack.', {
                    error,
                });
            });
        return context;
    }

    /**
     * Сохраняет ранний ack у провайдера дедупликации. Ответ уже отправляется,
     * поэтому ошибка асинхронного провайдера только логируется.
     * @param delivery Дескриптор доставки
     * @param ack Разрешённое раннее подтверждение
     */
    #ackDelivery(delivery: IDeliveryHandle | null, ack: IAckEarly): void {
        try {
            const stored = this.#deliveryDedup.setDeliveryAck(delivery, ack);
            if (isPromise(stored)) {
                // Запись ack должна завершиться до destroy провайдера в close().
                void this.#operations.track(
                    stored.catch((error: unknown) => {
                        this.#appContext.logError(
                            'Bot: дедупликация не сохранила ранний ack доставки.',
                            { error },
                        );
                    }),
                );
            }
        } catch (error) {
            this.#appContext.logError('Bot: дедупликация не сохранила ранний ack доставки.', {
                error,
            });
        }
    }

    /**
     * Сообщает провайдеру дедупликации исход доставки. Ошибка не должна
     * подменять ответ платформе или ломать batch.
     * @param delivery Дескриптор доставки
     * @param processed `false` — сбой сервера, повтор обрабатывается заново
     */
    #finishDelivery(delivery: IDeliveryHandle | null, processed: boolean): void | Promise<void> {
        try {
            const finished = this.#deliveryDedup.finish(delivery, processed);
            if (isPromise(finished)) {
                return finished.catch((error: unknown) => {
                    this.#appContext.logError('Bot: дедупликация не сохранила исход доставки.', {
                        error,
                    });
                });
            }
        } catch (error) {
            this.#appContext.logError('Bot: дедупликация не сохранила исход доставки.', { error });
        }
    }

    /** Завершает метрики и отправляет результат, если ранний ack ещё не занял ответ. */
    #completeWebhookTurn(exchange: IWebhookExchange, result: TRunResult): void {
        if (exchange.ackContext && exchange.ackContext.blocked() && this.#appContext.usedMetric) {
            this.#appContext.logMetric(EMetric.WEBHOOK_ACK_BLOCKED, 1, {
                appType: exchange.appType,
            });
        }
        const statusCode = result === 'notFound' ? 404 : 200;
        if (this.#appContext.usedMetric && exchange.startTimer) {
            this.#appContext.logMetric(
                EMetric.END_WEBHOOK,
                performance.now() - exchange.startTimer,
                {
                    appType: exchange.appType,
                    success: statusCode === 200,
                },
            );
        }
        if (!exchange.acked && !exchange.res.writableEnded) {
            return this.#sendWebhookResponse(
                exchange.req,
                exchange.res,
                {
                    statusCode,
                    body: result,
                    defaultSend,
                },
                exchange.responseCb,
            );
        }
        // Ack уже ушёл: turn завершился, его результат доставляется
        // native-способом (чат-платформы отвечают через API).
    }

    /** Классифицирует отказ до/после разбора; возвращает признак повторяемой серверной ошибки. */
    #handleWebhookFailure(exchange: IWebhookExchange, error: unknown): boolean {
        const canRespond = !exchange.acked && !exchange.res.writableEnded;
        if (error instanceof SyntaxError && !exchange.queryParsed) {
            this.#appContext.logError(
                `Bot:webhookHandle(): Невозможно распарсить тело запроса как JSON. Убедитесь, что платформа "${exchange.appType}" отправляет корректные данные: ${error.message}`,
                { file: 'Bot:webhookHandle()', error },
            );
            if (canRespond) {
                this.#webhookHandleError(exchange.req, exchange.res, 422, exchange.responseCb);
            }
            return false;
        }
        if (error instanceof BotBadRequestError) {
            if (canRespond) {
                this.#webhookHandleError(
                    exchange.req,
                    exchange.res,
                    400,
                    exchange.responseCb,
                    'Bad Request',
                );
            }
            return false;
        }
        this.#appContext.logError(
            `Bot:webhookHandle(): Произошла ошибка при работе приложения для платформы "${exchange.appType}": ${error instanceof Error ? error.message : String(error)}`,
            { error },
        );
        if (canRespond) {
            this.#webhookHandleError(exchange.req, exchange.res, 500, exchange.responseCb);
        }
        return true;
    }

    /**
     * Отправляет ответ раннего подтверждения (или повтора) с заголовками.
     * @param req HTTP-запрос
     * @param res HTTP-ответ
     * @param ack Дескриптор подтверждения: статус, тело, заголовки
     * @param responseCb Пользовательская обработка ответа
     */
    #sendAckResponse(
        req: IncomingMessage,
        res: ServerResponse,
        ack: { statusCode?: number; body?: TBotContent; headers?: Record<string, string> } | null,
        responseCb?: TBotResponseCb,
    ): void {
        if (ack === null) {
            return;
        }
        this.#sendWebhookResponse(
            req,
            res,
            {
                statusCode: ack.statusCode ?? 200,
                body: ack.body ?? 'ok',
                ...(ack.headers ? { headers: ack.headers } : {}),
                defaultSend,
            },
            responseCb,
        );
    }

    /**
     * Эффективный ack-дедлайн платформы для конкретного запроса: минимум из
     * конфигурации `webhookAckTimeout` и протокольного срока адаптера
     * (`getAckDeadline`). Ни один не задан — `null`, deadline-подтверждение
     * невозможно. Дедлайн — отдельное понятие и на `getResponseTimeout`
     * (очередь голосовых платформ) не влияет.
     * @param adapter Адаптер распознанной платформы
     * @param receiptMs Момент начала приёма запроса
     * @returns Абсолютный дедлайн (`Date.now()`-шкала) или `null`
     */
    #getAckDeadlineFor(adapter: IPlatformAdapter | undefined, receiptMs: number): number | null {
        const config = this.#appContext.appConfig.webhookAckTimeout;
        let deadline = typeof config === 'number' && config > 0 ? receiptMs + config : null;
        const protocol = adapter?.getAckDeadline?.() ?? null;
        if (protocol !== null && protocol > 0) {
            deadline =
                deadline === null ? receiptMs + protocol : Math.min(deadline, receiptMs + protocol);
        }
        return deadline;
    }

    /**
     * Гонит работу против раннего подтверждения. Ошибка работы превращается
     * в результат гонки — unhandled rejection из параллельной ветки гонки
     * недопустим. После отправки ack работа дожидается до конца: от исхода
     * зависит дедупликация.
     * @param work Промис работы (turn или цикл batch)
     * @param ackContext Контекст раннего подтверждения
     * @returns Разрешённый ack или `null`, если работа завершилась раньше
     */
    #awaitWorkWithAck(work: Promise<unknown>, ackContext: IAckContext): Promise<IAckEarly | null> {
        // Резолв по первому исходу: подтверждение отправляется вызвающим сразу,
        // работа дожидается отдельно — ack не может ждать завершения handler'а.
        return new Promise((resolve) => {
            const completed = (): void => resolve(null);
            ackContext.promise.then(resolve, completed);
            work.then(completed, completed);
        });
    }

    /**
     * Batch-конверт: одно HTTP-тело несёт несколько логических событий.
     * Подпись проверена по исходному конверту ДО разделения; события
     * обрабатываются строго последовательно (setQueryData до очереди и
     * асинхронно — параллельный запуск не гарантирует порядок). Сбой одного
     * события не останавливает остальные; HTTP-ответ отправляется один раз.
     */
    async #processBatchDelivery(params: IBatchDelivery): Promise<void> {
        const { req, res, responseCb, appType, deadlineMs } = params;
        const split = params.split;
        const events = Array.isArray(split) ? split : split.events;
        const envelopeAck = Array.isArray(split) ? undefined : split.ack;
        let ackContext: IAckContext | null = null;
        let acked = false;
        if (events.length === 0) {
            // Конверт без событий — пустое подтверждение.
            return this.#sendAckResponse(req, res, envelopeAck ?? {}, responseCb);
        }
        try {
            ackContext = createAckContext(deadlineMs, params.receiptMs);
            // Ack конверта адаптер определяет явно после верификации и разбора
            // структуры — не по первому событию. Per-request ackEarly событий
            // для HTTP-ответа не используется (hook не передаётся).
            if (envelopeAck) {
                ackContext.mark(envelopeAck);
            }
            const loop = this.#runBatchEvents(params, events);
            const earlyAck = await this.#awaitWorkWithAck(loop, ackContext);
            if (earlyAck) {
                acked = true;
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.WEBHOOK_ACK_EARLY, 1, { appType });
                }
                this.#sendAckResponse(req, res, earlyAck, responseCb);
            } else if (ackContext.blocked()) {
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.WEBHOOK_ACK_BLOCKED, 1, { appType });
                }
            }
            // Цикл дожидается после ack: сбои событий уже обработаны внутри.
            const retryable = await loop;
            this.#completeBatchDelivery(params, acked, envelopeAck, retryable);
        } finally {
            ackContext?.dispose();
        }
    }

    /** Завершает метрики пачки и выбирает единственный итоговый ответ конверта. */
    #completeBatchDelivery(
        params: IBatchDelivery,
        acked: boolean,
        envelopeAck: IAckEarly | undefined,
        retryable: number,
    ): void {
        const { req, res, responseCb, appType, adapter, startTimer } = params;
        if (this.#appContext.usedMetric && startTimer) {
            this.#appContext.logMetric(EMetric.END_WEBHOOK, performance.now() - startTimer, {
                appType,
                success: retryable === 0,
            });
        }
        if (acked || res.writableEnded) {
            // Ack уже отправлен: ошибки обработаны в приложении (лог и
            // метрика), повтор платформы на весь конверт не предусмотрен.
            return;
        }
        if (retryable > 0) {
            // Сигнал повторной доставки: успешные события при повторе
            // пропускаются по per-event дедупликации. Переопределяется
            // адаптером, если протокол требует успешного HTTP-ответа
            // даже при отказе прикладной обработки.
            const refused = adapter.getRetryResponse?.() ?? null;
            return this.#sendAckResponse(
                req,
                res,
                {
                    statusCode: refused?.statusCode ?? 500,
                    body: refused?.body ?? 'Internal Server Error',
                },
                responseCb,
            );
        }
        // Все события processed/rejected/skipped — подтверждение конверта.
        return this.#sendAckResponse(req, res, envelopeAck ?? {}, responseCb);
    }

    /** Выполняет события последовательно и считает только временные отказы. */
    async #runBatchEvents(params: IBatchDelivery, events: unknown[]): Promise<number> {
        const { appType, adapter, auth, clientIp, clientAbort } = params;
        let retryable = 0;
        for (const event of events) {
            if (event === null || typeof event !== 'object') {
                // Событие-не-объект в пачке — некорректное: пропускаем
                // без дедупликации (доставки у него нет).
                this.#appContext.logWarn(
                    `Bot:batch(): событие конверта платформы "${appType}" не является JSON-объектом и пропущено.`,
                    { platform: appType },
                );
                continue;
            }
            let delivery: IDeliveryHandle | null | undefined;
            try {
                this.#dedupUsed = true;
                const accepted = await this.#deliveryDedup.acceptEvent(adapter, event, clientAbort);
                if (accepted && 'duplicate' in accepted) {
                    if (accepted.respond === null || accepted.respond.statusCode >= 400) {
                        retryable++;
                    }
                    continue;
                }
                delivery = accepted;
                const diagnostics = this.#appContext.diagnostics;
                const host = diagnostics?.create(appType, 'parse', params.diagnosticHost ?? null);
                await this.#runTurn(appType, event, auth, clientIp, undefined, host);
                const finished = this.#finishDelivery(delivery, true);
                if (isPromise(finished)) {
                    await finished;
                }
            } catch (error) {
                if (delivery !== undefined && error instanceof BotBadRequestError) {
                    // Некорректное событие: повтор бесполезен, доставка
                    // считается обработанной.
                    const rejected = this.#finishDelivery(delivery, true);
                    if (isPromise(rejected)) {
                        await rejected;
                    }
                    this.#appContext.logWarn(
                        `Bot:batch(): событие конверта платформы "${appType}" отклонено как некорректное: ${error.message}`,
                        { platform: appType, error },
                    );
                    continue;
                }
                // При отказе acceptEvent провайдер не выдал запись для завершения.
                if (delivery !== undefined) {
                    const failed = this.#finishDelivery(delivery, false);
                    if (isPromise(failed)) {
                        await failed;
                    }
                }
                retryable++;
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.TURN_BATCH_FAILED, 1, {
                        appType,
                    });
                }
                this.#appContext.logError(
                    `Bot:batch(): событие конверта платформы "${appType}" завершилось ошибкой: ${error instanceof Error ? error.message : String(error)}`,
                    { platform: appType, error },
                );
            }
        }

        return retryable;
    }

    /**
     * JSON-путь serverless-события без ingress: разбирает тело и сразу отдаёт
     * turn общему обработчику. Обёртки `{body, text, buffer}` и `{query}`
     * нужны только ingress-пути, где байты проверяет подпись.
     *
     * @param data Тело события: строка, `Buffer` или готовый объект
     * @param headers Заголовки запроса
     * @param clientIp IP клиента
     * @returns HTTP-результат для cloud-функции
     */
    #webhookEventJson(
        data: string | Buffer | object | null,
        headers: Record<string, unknown>,
        clientIp: string | undefined,
    ): Promise<IWebhookEventResult> {
        if (data === null) {
            return Promise.resolve({ statusCode: 400, body: 'Empty request' });
        }
        const normalizedHeaders = normalizeWebhookHeaders(headers);
        let query: string | object | null;
        let body: string | object;
        if (typeof data === 'string' || Buffer.isBuffer(data)) {
            body = typeof data === 'string' ? data : data.toString('utf8');
            try {
                query = JSON.parse(body) as string | object | null;
            } catch (error) {
                this.#appContext.logError(
                    `Bot:webhookEvent(): Невозможно распарсить тело запроса как JSON: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { file: 'Bot:webhookEvent()' },
                );
                // 400, как и webhookHandle: некорректный запрос — не ошибка сервера.
                return Promise.resolve({ statusCode: 400, body: 'Invalid JSON' });
            }
            if (!query) {
                return Promise.resolve({ statusCode: 400, body: 'Empty request' });
            }
        } else {
            // JSON.stringify сохраняет контракт: circular-объект даёт 500,
            // как и в общем ingress-пути.
            JSON.stringify(data);
            query = data;
            body = data;
        }
        const auth = getBearerToken(normalizedHeaders.authorization);
        const appType = this.#detectPlatform(query, normalizedHeaders);
        const adapter = appType ? this.#appContext.platforms[appType] : undefined;
        return this.#runWebhookEventTurn({
            appType,
            adapter,
            query,
            body,
            auth,
            clientIp,
            verified: false,
            headers: normalizedHeaders,
        });
    }

    /**
     * Реализация {@link event}: ingress-путь при переданных `options`,
     * иначе разбор тела как JSON. Тело приводится к строке и точным байтам:
     * подпись ingress-хука считается от байтов, JSON — от строки.
     */
    async #webhookEventImpl(
        data: string | Buffer | object | null,
        headers: Record<string, unknown> = {},
        clientIp?: string,
        options?: IWebhookEventOptions,
    ): Promise<IWebhookEventResult> {
        // Байты нужны только ingress-пути: JSON-вход не платит за копию тела.
        const input = this.#readWebhookEventBody(
            options !== undefined && data === null ? '' : data,
            options !== undefined,
        );
        if (input === null) {
            return { statusCode: 400, body: 'Empty request' };
        }
        const normalizedHeaders = normalizeWebhookHeaders(headers);
        let ingress: Awaited<ReturnType<typeof routeIngress>> = null;
        if (options) {
            try {
                const routed = this.#routeEventIngress(input, normalizedHeaders, options);
                const result = isPromise(routed) ? await routed : routed;
                if ('response' in result) {
                    return result.response;
                }
                ingress = result.ingress;
            } catch (error) {
                // Исключение/отказ handleIngress не должны оставлять cloud-функцию
                // без ответа: платформа получит 500 и повторит доставку.
                this.#appContext.logError('Bot:webhookEvent(): ingress-хук завершился ошибкой.', {
                    error,
                });
                return { statusCode: 500, body: 'Internal Server Error' };
            }
        }
        const resolved = this.#resolveWebhookEventQuery(input, ingress);
        if ('response' in resolved) {
            return resolved.response;
        }
        const query = resolved.query;
        const auth = getBearerToken(normalizedHeaders.authorization);
        const appType = ingress?.appType ?? this.#detectPlatform(query, normalizedHeaders);
        const adapter =
            ingress?.adapter ?? (appType ? this.#appContext.platforms[appType] : undefined);
        return this.#runWebhookEventTurn({
            appType,
            adapter,
            query,
            body: input.body,
            auth,
            clientIp,
            verified: ingress !== null,
            headers: normalizedHeaders,
        });
    }

    /**
     * Прогоняет ingress-хуки для serverless-запроса.
     * @param input Тело события
     * @param headers Нормализованные заголовки
     * @param options HTTP-метод и URL
     * @returns Либо готовый ответ (ack/404), либо найденный ingress
     */
    #routeEventIngress(
        input: { text: string; buffer: Buffer | null },
        headers: Record<string, unknown>,
        options: IWebhookEventOptions,
    ): TWebhookEventIngressResult | Promise<TWebhookEventIngressResult> {
        const routed = routeIngress(
            this.#appContext.platforms,
            {
                method: options.method ?? 'POST',
                url: options.url ?? '/',
                headers: this.#toIngressHeaders(headers),
            },
            { buffer: input.buffer ?? Buffer.from(input.text, 'utf8'), text: input.text },
        );
        return isPromise(routed)
            ? routed.then((ingress) => this.#eventIngressResult(ingress, options))
            : this.#eventIngressResult(routed, options);
    }

    /**
     * Превращает результат ingress в готовый ack/404 или найденный ingress.
     * @param ingress Найденный ingress или `null`
     * @param options HTTP-метод и URL
     * @returns Готовый ответ или ingress для продолжения pipeline
     */
    #eventIngressResult(
        ingress: Awaited<ReturnType<typeof routeIngress>>,
        options: IWebhookEventOptions,
    ): TWebhookEventIngressResult {
        if (ingress?.result.ack) {
            const ack = ingress.result.ack;
            return {
                response: {
                    statusCode: ack.statusCode ?? 200,
                    body: ack.body ?? 'ok',
                    ...(ack.headers ? { headers: ack.headers } : {}),
                },
            };
        }
        // Не-POST без ingress — как webhookHandle: payload у такого запроса нет.
        if (!ingress && (options.method ?? 'POST') !== 'POST') {
            return { response: { statusCode: 404, body: 'Not Found' } };
        }
        return { ingress };
    }

    /**
     * Достаёт разобранный запрос из ingress или JSON-тела.
     * @param input Тело события
     * @param ingress Найденный ingress или `null`
     * @returns Запрос либо готовый ответ об ошибке разбора
     */
    #resolveWebhookEventQuery(
        input: { body: string | object },
        ingress: Awaited<ReturnType<typeof routeIngress>>,
    ): { query: string | object } | { response: IWebhookEventResult } {
        if (ingress) {
            const ingressQuery = ingress.result.query;
            return ingressQuery
                ? { query: ingressQuery }
                : { response: { statusCode: 400, body: 'Bad Request' } };
        }
        if (typeof input.body === 'string') {
            try {
                const query = JSON.parse(input.body) as string | object | null;
                return query ? { query } : { response: { statusCode: 400, body: 'Empty request' } };
            } catch (error) {
                this.#appContext.logError(
                    `Bot:webhookEvent(): Невозможно распарсить тело запроса как JSON: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { file: 'Bot:webhookEvent()' },
                );
                // 400, как и webhookHandle: некорректный запрос — не ошибка сервера.
                return { response: { statusCode: 400, body: 'Invalid JSON' } };
            }
        }
        return { query: input.body };
    }

    /**
     * Выполняет turn serverless-запроса: проверка подписи JSON-пути,
     * дедупликация доставки и обработка с ответом платформе.
     * @param params Параметры запроса и найденный адаптер
     * @returns HTTP-результат для cloud-функции
     */
    async #runWebhookEventTurn(params: {
        appType: string | null;
        adapter: IPlatformAdapter | undefined;
        query: string | object;
        body: string | object;
        auth: TBotAuth;
        clientIp?: string | undefined;
        verified: boolean;
        headers: Record<string, unknown>;
    }): Promise<IWebhookEventResult> {
        const { appType, adapter, query, body, auth, clientIp, verified, headers } = params;
        let delivery: IDeliveryHandle | null = null;
        if (adapter) {
            // Ingress уже проверил подпись; повторная проверка нужна только JSON-пути.
            if (!verified && !adapter.isCorrectQuery(body, headers, query)) {
                // Логируем только мета-информацию, не всё тело запроса.
                this.#appContext.logError(
                    `Bot:webhookEvent(): Для платформы "${appType}" пришёл запрос с неверным токеном. Дальнейшая обработка остановлена.`,
                    { userAgent: headers['user-agent'] },
                );
                return { statusCode: 401, body: 'Unauthorized' };
            }
            const accepted = await this.#acceptDelivery(adapter, query, body);
            if (accepted && 'duplicate' in accepted) {
                // Повтор доставки: подтверждение протокола или ответ-отказ
                // (предел ожидания истёк без разрешения раннего ack).
                return accepted.respond ?? { statusCode: 200, body: 'ok' };
            }
            delivery = accepted;
        }

        let serverError = false;
        try {
            const result = await this.#runTurn(appType, query, auth, clientIp);
            return { statusCode: result === 'notFound' ? 404 : 200, body: result };
        } catch (error) {
            if (error instanceof BotBadRequestError) {
                // См. webhookHandle: некорректный запрос платформы — это 400, не 500.
                return { statusCode: 400, body: 'Bad Request' };
            }
            this.#appContext.logError(
                `Bot:webhookEvent(): Произошла ошибка при обработке запроса для платформы "${appType}": ${
                    error instanceof Error ? error.message : String(error)
                }`,
                { error },
            );
            serverError = true;
            return { statusCode: 500, body: 'Internal Server Error' };
        } finally {
            const finished = this.#finishDelivery(delivery, !serverError);
            if (isPromise(finished)) {
                await finished;
            }
        }
    }

    /**
     * Приводит тело serverless-события к строке и исходным байтам.
     *
     * @param data Строка, `Buffer` или уже разобранный объект
     * @returns Тело для JSON/подписи; `null` — тело отсутствует
     */
    #readWebhookEventBody(
        data: string | Buffer | object | null,
        needBuffer: boolean,
    ): { body: string | object; text: string; buffer: Buffer | null } | null {
        if (data === null) {
            return null;
        }
        if (typeof data === 'string') {
            return {
                body: data,
                text: data,
                buffer: needBuffer ? Buffer.from(data, 'utf8') : null,
            };
        }
        if (Buffer.isBuffer(data)) {
            const text = data.toString('utf8');
            return { body: text, text, buffer: data };
        }
        const text = JSON.stringify(data);
        return {
            body: data,
            text,
            buffer: needBuffer ? Buffer.from(text, 'utf8') : null,
        };
    }

    /**
     * Оставляет в заголовках ingress только строковые значения: serverless
     * transport может положить туда массивы или служебные объекты.
     *
     * @param headers Нормализованные заголовки события
     * @returns Заголовки в формате `IncomingHttpHeaders`
     */
    #toIngressHeaders(headers: Record<string, unknown>): IncomingHttpHeaders {
        const result: IncomingHttpHeaders = {};
        for (const [name, value] of Object.entries(headers)) {
            if (typeof value === 'string') {
                result[name] = value;
            } else if (Array.isArray(value)) {
                result[name] = value.filter((item): item is string => typeof item === 'string');
            }
        }
        return result;
    }
}
