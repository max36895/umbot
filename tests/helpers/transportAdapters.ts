/**
 * Синтетические адаптеры и моки HTTP для транспортных тестов ядра
 * (ingress, ackEarly, batch, повторы дедупликации). Тестовые адаптеры
 * наследуют BasePlatformAdapter, как это делали бы внешние пакеты.
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppContext, Bot, BotController } from '../../src';
import type { IAckEarly, IIngressRequest, IIngressResult } from '../../src';
import { BasePlatformAdapter, pUtils } from '../../src/plugins';

/** Задержка внутри handler'а контроллера (тесты ack-гонки и take-over). */
let handlerDelayMs = 0;

/** Текущая задержка handler'а — меняется тестом до запуска бота. */
export function setHandlerDelay(ms: number): void {
    handlerDelayMs = ms;
}

/** ID событий, которые handler обрабатывает с ошибкой (ветка retryable). */
export const handlerFailures = new Set<string>();

/** Порядок начала и завершения обработок: `start:<id>` / `end:<id>`. */
export const trace: string[] = [];

export function resetTrace(): void {
    trace.length = 0;
    handlerFailures.clear();
    setHandlerDelay(0);
}

/**
 * Controller с трассировкой начала/конца. Ошибки внутри action() контроллер
 * намеренно гасит (BotController.#onActionError) — до вебхука они не доходят
 * как 500, поэтому «временный сбой» моделирует адаптер в getContent (см.
 * failOnceInAdapter).
 */
export class TraceController extends BotController {
    async action(): Promise<void> {
        const id = String(this.userCommand ?? '');
        trace.push(`start:${id}`);
        if (handlerDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, handlerDelayMs));
        }
        trace.push(`end:${id}`);
        this.skipAutoReply = true;
    }
}

/**
 * Одноразовый сбой адаптера: getContent бросает для указанного ID события
 * (временная ошибка → ответ-отказ / take-over повтора) ровно один раз.
 */
export function failOnceInAdapter(failures: Set<string>, id: string): void {
    failures.add(id);
}

/** Проверяет и «списывает» одноразовый сбой адаптера. */
export function consumeAdapterFailure(failures: Set<string>, id: string): boolean {
    if (failures.has(id)) {
        failures.delete(id);
        return true;
    }
    return false;
}

/**
 * Адаптер с ingress-хуком: детект по заголовку `x-test-ingress`, GET-challenge
 * эхом из query-параметра `hub.challenge`, form-urlencoded с вложенным JSON
 * `payload`, отказ 401 при `badSignature`.
 */
export class IngressTestAdapter extends BasePlatformAdapter<string | object> {
    platformName = 'ingresstest';
    /** Распознанный запрос с неверной подписью → 401, без fallthrough */
    badSignature = false;
    readonly ingressCalls: IIngressRequest[] = [];

    isPlatformOnQuery(query: string | object): boolean {
        return typeof query === 'object' && query !== null && 'legacy' in query;
    }

    handleIngress(request: IIngressRequest): IIngressResult | null {
        this.ingressCalls.push(request);
        if (!request.headers['x-test-ingress']) {
            // Строго «это другой маршрут/протокол» — legacy JSON-путь.
            return null;
        }
        if (this.badSignature) {
            // Распознанный запрос с неверной подписью — отказ, не null.
            return { ack: { statusCode: 401, body: 'bad signature' } };
        }
        if (request.method === 'GET') {
            const url = new URL(request.url, 'http://localhost');
            const challenge = url.searchParams.get('hub.challenge') ?? '';
            return { ack: { statusCode: 200, body: challenge } };
        }
        if (request.headers['content-type'] === 'application/x-www-form-urlencoded') {
            const payload = pUtils.parseFormBody(request.rawBody).payload ?? '{}';
            return { query: JSON.parse(payload) as object };
        }
        return { query: JSON.parse(request.rawBody) as object };
    }

    setQueryData(query: string | object, controller: BotController): boolean {
        const source = (typeof query === 'string' ? JSON.parse(query) : query) as {
            legacy?: boolean;
            message?: { text?: string; chat?: { id?: number } };
        };
        const message = source.message;
        if (!message) {
            return false;
        }
        controller.userId = String(message.chat?.id ?? 'unknown');
        controller.userCommand = message.text ?? '';
        controller.text = message.text ?? '';
        controller.skipAutoReply = true;
        return true;
    }

    async getContent(): Promise<string> {
        return 'ok';
    }
}

/**
 * Адаптер с ранним подтверждением: `ackEarly` заполняется в setQueryData
 * (опционально с задержкой разбора), дедлайн объявляется через getAckDeadline.
 */
export class AckTestAdapter extends BasePlatformAdapter {
    platformName = 'acktest';
    /** Дескриптор ackEarly для каждого запроса */
    ackEarly: IAckEarly | null = null;
    /** Задержка внутри setQueryData — моделирует медленный разбор */
    parseDelayMs = 0;
    /** Протокольный дедлайн `getAckDeadline` */
    protocolDeadline: number | null = null;
    /** Переопределение ответа-отказа (getRetryResponse) */
    refusalOverride: { statusCode?: number; body?: string } | null = null;
    /** Одноразовые сбои getContent по ID доставки */
    readonly failures = new Set<string>();
    /** ID текущего запроса — для сбоя getContent */
    #currentId = '';

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'update_id' in query;
    }

    getDeliveryId(query: unknown): string | null {
        const id = (query as { update_id?: number }).update_id;
        return id === undefined ? null : String(id);
    }

    getAckDeadline(): number | null {
        return this.protocolDeadline;
    }

    getRetryResponse(): { statusCode?: number; body?: string } | null {
        return this.refusalOverride;
    }

    async setQueryData(query: unknown, controller: BotController): Promise<boolean> {
        const update = query as {
            update_id?: number;
            message?: { text?: string; chat?: { id?: number } };
        };
        if (update.message === undefined) {
            return false;
        }
        if (this.parseDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.parseDelayMs));
        }
        this.#currentId = String(update.update_id ?? '');
        controller.userId = String(update.message.chat?.id ?? 'unknown');
        controller.userCommand = String(update.update_id ?? '');
        controller.text = update.message.text ?? '';
        if (this.ackEarly) {
            controller.platformOptions.ackEarly = this.ackEarly;
        }
        return true;
    }

    async getContent(): Promise<string> {
        if (consumeAdapterFailure(this.failures, this.#currentId)) {
            throw new Error(`getContent fail ${this.#currentId}`);
        }
        return 'ok';
    }
}

/** Контроллер для AckTestAdapter: трассировка обработки после ack. */
export class AckTraceController extends BotController {
    async action(): Promise<void> {
        const id = String(this.userCommand ?? '');
        trace.push(`start:${id}`);
        if (handlerDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, handlerDelayMs));
        }
        trace.push(`end:${id}`);
        this.skipAutoReply = true;
    }
}

/**
 * Batch-адаптер: splitDelivery разбирает конверт `{ envelope, events: [...] }`,
 * каждое событие `{ id, chatId, kind? }`. `kind: 'service'` — служебное событие
 * (sendInInit). Дедлайн и ack конверта настраиваются тестом.
 */
export class BatchTestAdapter extends BasePlatformAdapter {
    platformName = 'batchtest';
    /** Задержка async setQueryData первого события — проверка строгой последовательности */
    parseDelayMs = 0;
    /** Ack конверта из splitDelivery */
    envelopeAck: IAckEarly | null = null;
    /** Per-event ackEarly (для HTTP-ответа конверта использоваться НЕ должен) */
    eventAckEarly: IAckEarly | null = null;
    /** Обработанные ID событий */
    readonly eventsSeen: string[] = [];
    refusalOverride: { statusCode?: number; body?: string } | null = null;
    protocolDeadline: number | null = null;
    /** Одноразовые сбои getContent по ID события */
    readonly failures = new Set<string>();
    /** ID событий, разбор которых завершается отказом (setQueryData → false) */
    readonly parseFailures = new Set<string>();
    /** ID текущего события — для сбоя getContent */
    #currentId = '';

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'envelope' in query;
    }

    // ID конверта для дедупликации отсутствует: batch-адаптер дедуплицирует события.
    getDeliveryId(query: unknown): string | null {
        const envelope = query as { envelope?: unknown; id?: unknown };
        return envelope.envelope !== undefined ? null : String(envelope.id ?? '');
    }

    getAckDeadline(): number | null {
        return this.protocolDeadline;
    }

    getRetryResponse(): { statusCode?: number; body?: string } | null {
        return this.refusalOverride;
    }

    splitDelivery(query: unknown): unknown[] | { events: unknown[]; ack?: IAckEarly } | null {
        const envelope = query as { events?: unknown[] };
        if (!Array.isArray(envelope.events)) {
            return null;
        }
        return this.envelopeAck
            ? { events: envelope.events, ack: this.envelopeAck }
            : envelope.events;
    }

    async setQueryData(query: unknown, controller: BotController): Promise<boolean> {
        const event = query as { id?: string; chatId?: number; kind?: string };
        if (event.id === undefined) {
            return false;
        }
        if (this.parseFailures.has(event.id)) {
            // Некорректное событие: адаптер честно отказывается разбирать его
            return false;
        }
        if (this.parseDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.parseDelayMs));
        }
        this.eventsSeen.push(String(event.id));
        this.#currentId = String(event.id);
        controller.userId = String(event.chatId ?? event.id);
        if (event.chatId !== undefined) {
            controller.chatId = String(event.chatId);
        }
        // userCommand = id события: TraceController трассирует и роняет по нему.
        controller.userCommand = String(event.id);
        if (this.eventAckEarly) {
            controller.platformOptions.ackEarly = this.eventAckEarly;
        }
        if (event.kind === 'service') {
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
        }
        return true;
    }

    async getContent(): Promise<string> {
        if (consumeAdapterFailure(this.failures, this.#currentId)) {
            throw new Error(`getContent fail ${this.#currentId}`);
        }
        return 'ok';
    }
}

/** Вебхук-тело AckTestAdapter. */
export function ackUpdate(updateId: number): string {
    return JSON.stringify({
        update_id: updateId,
        message: {
            message_id: updateId,
            from: { id: 42 },
            chat: { id: 42, type: 'private' },
            date: 1,
            text: `msg-${updateId}`,
        },
    });
}

/** Вебхук-тело BatchTestAdapter: конверт с событиями. */
export function batchEnvelope(
    events: Array<{ id: string; chatId?: number; kind?: string }>,
): string {
    return JSON.stringify({ envelope: 'batch-1', events });
}

/** POST-запрос-мок с телом и заголовками. */
export function createMockReq(
    body: string,
    options: { method?: string; headers?: Record<string, string>; url?: string } = {},
): IncomingMessage {
    const req = new EventEmitter() as unknown as IncomingMessage;
    Object.assign(req, {
        method: options.method ?? 'POST',
        url: options.url ?? '/webhook',
        headers: options.headers ?? {},
        socket: { remoteAddress: '127.0.0.1' },
    });
    if (body) {
        process.nextTick(() => {
            req.emit('data', Buffer.from(body));
            req.emit('end');
        });
    } else {
        process.nextTick(() => {
            req.emit('end');
        });
    }
    return req;
}

export interface MockRes {
    statusCode: number;
    writableEnded: boolean;
    headers: Record<string, string>;
    ends: unknown[];
    emitter: EventEmitter;
    end: (body?: unknown) => void;
}

/** res-мок с EventEmitter-поведением: 'close' эмитится тестом вручную. */
export function createMockRes(): ServerResponse & MockRes {
    const emitter = new EventEmitter();
    const state: MockRes = {
        statusCode: 0,
        writableEnded: false,
        headers: {},
        ends: [],
        emitter,
        end(this: MockRes, body?: unknown): void {
            // this — сам res-объект: тесты читают состояние с него.
            this.writableEnded = true;
            this.ends.push(body);
        },
    };
    const res = Object.assign(emitter, state) as unknown as ServerResponse & MockRes;
    Object.assign(res, {
        setHeader: (name: string, value: string): void => {
            res.headers[name] = value;
        },
    });
    return res;
}

/** Бот с одним синтетическим адаптером и трассирующим контроллером. */
export function createTransportBot<TQuery>(
    adapter: BasePlatformAdapter<TQuery>,
    controllerClass: new (appContext: AppContext) => BotController,
    options: Record<string, unknown> = {},
): Bot {
    const bot = new Bot();
    bot.setLogger({ error: () => {}, warn: () => {} });
    bot.use(adapter);
    bot.setAppConfig({ isLocalStorage: true, ...options });
    bot.initBotController(controllerClass);
    return bot;
}
