import { TRACE_HOST } from './context';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getCrypto } from '../../../utils/lazyModule';
import { performance } from 'node:perf_hooks';
import type { IPlatformAdapter } from '../../interfaces/IBot';
import type { AppContext } from '../../AppContext';
import type { IControllerApi } from '../../../controller/BotController';
import type { BotController } from '../../../controller/BotController';
import { EMetric } from '../../interfaces/IAppContext';
import { BotPlatformError, BotUnsupportedError, BotBadRequestError } from '../errors';
import { Redactor } from './Redactor';
import type {
    IDiagnosticsConfig,
    IRequestDiagnostics,
    ISafeDiagnosticEvent,
    IErrorReport,
    ISlowReport,
    TDiagnosticStage,
    TDiagnosticOutcome,
    TDiagnosticEventName,
    TDiagnosticErrorKind,
} from './types';

type DiagnosticApp = Pick<
    AppContext<unknown>,
    'appConfig' | 'appMode' | 'usedMetric' | 'logError' | 'logWarn'
>;

type MetricWriter = (name: string, value: unknown, labels: Record<string, unknown>) => void;
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Индекс этапа в массиве таймингов. `Record` заставляет добавить новый этап
 * и здесь: иначе TypeScript не соберёт проект.
 * @internal
 */
export const STAGE_INDEX: Readonly<Record<TDiagnosticStage, number>> = Object.freeze({
    ingress: 0,
    parse: 1,
    queue: 2,
    middleware: 3,
    command: 4,
    intent: 5,
    action: 6,
    step: 7,
    form: 8,
    response: 9,
    outbound: 10,
    persist: 11,
    polling: 12,
    shutdown: 13,
});
/** Имена этапов в порядке индексов — для сборки публичного объекта. */
const STAGES = Object.keys(STAGE_INDEX) as TDiagnosticStage[];
/** Пустые тайминги: общий замороженный объект, когда сбор отключён. */
const EMPTY_TIMINGS: Readonly<Record<string, number>> = Object.freeze({});

type Handler<T> = (event: T) => void | Promise<void>;
type DiagnosticData = {
    -readonly [Key in keyof IRequestDiagnostics]: IRequestDiagnostics[Key];
};
type MetricContext = Pick<
    IRequestDiagnostics,
    'platform' | 'stage' | 'outcome' | 'commandName' | 'intentName'
>;
const ERROR_EVENTS: Readonly<Record<TDiagnosticStage, TDiagnosticEventName>> = Object.freeze({
    ingress: 'ingress.error',
    parse: 'parse.error',
    queue: 'queue.error',
    middleware: 'middleware.error',
    command: 'command.error',
    intent: 'intent.error',
    action: 'action.error',
    step: 'step.error',
    form: 'form.error',
    response: 'response.error',
    outbound: 'outbound.error',
    persist: 'persist.error',
    polling: 'polling.error',
    shutdown: 'shutdown.error',
});

/** Контекст одной операции; не переиспользуется после завершения. @internal */
export interface TraceHost {
    id: string | null;
    parent: TraceHost | null;
    platform: string | null;
    stage: TDiagnosticStage;
    handlerStage?: TDiagnosticStage;
    commandName?: string;
    intentName?: string;
    userId?: string | number;
    chatId?: string | number;
    recipient?: string | number;
    started: number;
    mark: number;
    /** Накопленные длительности по индексам {@link STAGE_INDEX}. */
    timings: number[];
    /** Собирать per-stage тайминги (`diagnostics.timings !== 'off'`). */
    collectTimings: boolean;
    outcome: TDiagnosticOutcome;
    ended: boolean;
    finished?: number;
    effects: number;
    lastError?: unknown;
}

/** Внутренняя диагностика конвейера: контекст, безопасные события и ограниченные хуки. @internal */
export class Diagnostics {
    readonly #app: DiagnosticApp;
    readonly #writeMetric: MetricWriter;
    readonly #redactor: Redactor;
    readonly #storage = new AsyncLocalStorage<TraceHost>();
    readonly #addresses = new WeakMap<object, TraceHost>();
    readonly #events = new Set<Handler<ISafeDiagnosticEvent>>();
    readonly #errors = new Set<Handler<IErrorReport>>();
    readonly #slow = new Set<Handler<ISlowReport>>();
    readonly #pending = new Set<Promise<void>>();
    readonly #buckets = new Map<TDiagnosticEventName, { tokens: number; at: number }>();
    #closed = false;
    #fallbackWarnAt = Number.NEGATIVE_INFINITY;
    #dispatching = false;
    #reports: Array<() => void> | undefined;
    #drainingReports = false;
    #warnedSalt = false;

    constructor(app: DiagnosticApp, mask: (text: string) => string, writeMetric: MetricWriter) {
        this.#app = app;
        this.#writeMetric = writeMetric;
        this.#redactor = new Redactor(mask);
    }

    get config(): IDiagnosticsConfig {
        return this.#app.appConfig.diagnostics ?? {};
    }

    get current(): TraceHost | undefined {
        return this.#storage.getStore();
    }

    get searchEnabled(): boolean {
        return (this.config.slowStepMs ?? 50) > 0;
    }

    host(controller: BotController): TraceHost | undefined {
        return controller[TRACE_HOST];
    }

    create(
        platform: string | null,
        stage: TDiagnosticStage,
        parent: TraceHost | null = this.current ?? null,
    ): TraceHost {
        const now = performance.now();
        return {
            id: null,
            parent,
            platform,
            stage,
            started: now,
            mark: now,
            timings: [],
            collectTimings: (this.config.timings ?? 'always') !== 'off',
            outcome: 'ok',
            ended: false,
            effects: 0,
        };
    }

    attach(
        controller: BotController,
        host: TraceHost = this.create(controller.appType, 'parse'),
    ): TraceHost {
        host.platform = controller.appType;
        controller[TRACE_HOST] = host;
        return host;
    }

    detach(controller: BotController): void {
        controller[TRACE_HOST] = undefined;
    }

    run<T>(host: TraceHost | undefined, callback: () => T): T {
        return host ? this.#storage.run(host, callback) : callback();
    }

    trace<T>(host: TraceHost, callback: () => T): T {
        return (this.config.trace ?? this.#app.appMode === 'dev')
            ? this.run(host, callback)
            : callback();
    }

    sync(controller: BotController): TraceHost | undefined {
        const host = this.host(controller);
        if (host) {
            if (controller.userId !== null) {
                host.userId = controller.userId;
            }
            if (controller.chatId !== null) {
                host.chatId = controller.chatId;
            }
        }
        return host;
    }

    stage(host: TraceHost | undefined, stage: TDiagnosticStage): void {
        if (host) {
            if (host.collectTimings) {
                const index = STAGE_INDEX[host.stage];
                const now = host.finished ?? performance.now();
                host.timings[index] = (host.timings[index] ?? 0) + now - host.mark;
                host.mark = now;
            }
            host.stage = stage;
        }
    }

    loading(controller: BotController): void {
        this.stage(this.sync(controller), 'persist');
    }

    select(
        controller: BotController,
        name: string | null,
        stage: TDiagnosticStage,
        intent = false,
    ): void {
        const host = this.sync(controller);
        if (host) {
            this.stage(host, stage);
            host.handlerStage = stage;
            if (name !== null) {
                if (intent) {
                    host.intentName = name;
                } else {
                    host.commandName = name;
                }
            }
        }
    }

    rememberAddress(address: object, parent: TraceHost | undefined): void {
        if (parent) {
            this.#addresses.set(address, parent);
        }
    }

    addressHost(address: object): TraceHost | undefined {
        return this.#addresses.get(address);
    }

    wrapApi(controller: BotController, api: IControllerApi): IControllerApi {
        return new Proxy(api, {
            get: (target, key): unknown => {
                const method: unknown = Reflect.get(target, key);
                if (typeof method !== 'function') {
                    return method;
                }
                if (key === 'can') {
                    return method.bind(target);
                }
                return (...args: unknown[]): Promise<unknown> =>
                    this.operation(
                        controller.appType ?? '',
                        controller.chatId ?? controller.userId ?? undefined,
                        (): unknown => Reflect.apply(method, target, args),
                        this.host(controller),
                    );
            },
        });
    }

    async inbound<T>(host: TraceHost, callback: () => Promise<T>): Promise<T> {
        try {
            return await this.trace(host, callback);
        } catch (error) {
            if (host.outcome !== 'error') {
                this.error(host, host.stage, error, undefined, true);
            }
            throw error;
        } finally {
            this.end(host);
        }
    }

    /**
     * Собирает публичный объект таймингов из внутреннего массива. Вызывается
     * только при снимке/событии, не на каждом этапе запроса.
     * @param host Контекст операции
     * @returns Тайминги по именам этапов
     */
    #publicTimings(host: TraceHost): Record<string, number> {
        const result: Record<string, number> = {};
        for (let i = 0; i < host.timings.length; i++) {
            const value = host.timings[i];
            const stage = STAGES[i];
            if (value !== undefined && stage !== undefined) {
                result[stage] = value;
            }
        }
        return result;
    }

    #id(host: TraceHost): string {
        if (host.id === null) {
            try {
                const candidate = this.config.requestIdFactory?.();
                if (candidate) {
                    // UUID-токены маскируются в legacy-логах, идентификатор отделяем префиксом.
                    const id = UUID_ID.test(candidate) ? 'd_' + candidate : candidate;
                    const safe = this.#redactor.text(id);
                    host.id = safe === id && safe ? safe : 'd_' + getCrypto().randomUUID();
                } else {
                    host.id = 'd_' + getCrypto().randomUUID();
                }
            } catch {
                host.id = 'd_' + getCrypto().randomUUID();
            }
        }
        return host.id;
    }

    traceId(host: TraceHost): string {
        let root = host;
        while (root.parent) {
            root = root.parent;
        }
        return this.#id(root);
    }

    snapshot(host: TraceHost): IRequestDiagnostics {
        const config = this.config;
        const userId = this.#redactor.identifier(host.userId, config, host.platform);
        const chatId =
            host.chatId === host.userId
                ? userId
                : this.#redactor.identifier(host.chatId, config, host.platform);
        const recipient =
            host.recipient === host.userId
                ? userId
                : host.recipient === host.chatId
                  ? chatId
                  : this.#redactor.identifier(host.recipient, config, host.platform);
        let logData: Readonly<Omit<IRequestDiagnostics, 'toLogMeta' | 'reportError'>> | undefined;
        const data: DiagnosticData = {
            traceId: this.traceId(host),
            operationId: this.#id(host),
            platform: host.platform === null ? null : this.#redactor.text(host.platform),
            stage: host.stage,
            outcome: host.outcome,
            durationMs: Math.max(0, (host.finished ?? performance.now()) - host.started),
            timings: host.collectTimings ? Object.freeze(this.#publicTimings(host)) : EMPTY_TIMINGS,
            toLogMeta: (): Record<string, unknown> => {
                if (!logData) {
                    const { toLogMeta: _toLogMeta, reportError: _reportError, ...fields } = data;
                    logData = Object.freeze(fields);
                }
                return { diagnostics: logData };
            },
            reportError: (stage: TDiagnosticStage, error: unknown): void => {
                if (!this.#dispatching) {
                    this.error(host, stage, error);
                    return;
                }
                // Подписчики получают исходное событие целиком. Вложенный отчёт
                // доставляем следом, не допуская цепочки ошибок самого подписчика.
                if (
                    this.#drainingReports ||
                    (this.#reports?.length ?? 0) >= (this.config.maxInFlightHooks ?? 100)
                ) {
                    this.#fallback();
                    return;
                }
                (this.#reports ??= []).push(() => this.error(host, stage, error));
            },
        };
        if (host.parent) {
            data.parentOperationId = this.#id(host.parent);
        }
        if (host.commandName !== undefined) {
            data.commandName = this.#redactor.text(host.commandName);
        }
        if (host.intentName !== undefined) {
            data.intentName = this.#redactor.text(host.intentName);
        }
        if (userId !== undefined) {
            data.userId = userId;
        }
        if (chatId !== undefined) {
            data.chatId = chatId;
        }
        if (recipient !== undefined) {
            data.recipient = recipient;
        }
        return Object.freeze(data);
    }

    subscribe(handler: Handler<ISafeDiagnosticEvent>): () => void {
        this.#events.add(handler);
        return (): void => {
            this.#events.delete(handler);
        };
    }
    onError(handler: Handler<IErrorReport>): () => void {
        this.#errors.add(handler);
        return (): void => {
            this.#errors.delete(handler);
        };
    }
    onSlow(handler: Handler<ISlowReport>): () => void {
        this.#slow.add(handler);
        return (): void => {
            this.#slow.delete(handler);
        };
    }

    kind(error: unknown): TDiagnosticErrorKind {
        try {
            if (error instanceof BotPlatformError) {
                return error.kind === 'network' ? 'network' : 'api';
            }
            if (error instanceof Error) {
                if (error.name === 'TimeoutError' || error.name === 'AbortError') {
                    return 'timeout';
                }
                return error instanceof TypeError || error instanceof ReferenceError
                    ? 'internal'
                    : 'unknown';
            }
            return 'unknown';
        } catch {
            return 'unknown';
        }
    }

    error(
        host: TraceHost | undefined,
        stage: TDiagnosticStage,
        error: unknown,
        name?: TDiagnosticEventName,
        legacy = false,
    ): void {
        if (!host) {
            return;
        }
        const safeStage = Object.hasOwn(ERROR_EVENTS, stage) ? stage : 'action';
        host.outcome = 'error';
        this.stage(host, safeStage);
        const eventName = name ?? ERROR_EVENTS[safeStage];
        this.emit(
            host,
            eventName,
            {
                errorKind: this.kind(error),
                ...(eventName === 'outbound.failed' ? { reason: this.#reason(error) } : {}),
            },
            legacy,
            error,
        );
    }

    legacyError(host: TraceHost | undefined, text: string, meta?: Record<string, unknown>): void {
        this.run(host, () => this.#app.logError(text, meta));
    }

    #reason(error: unknown): string {
        try {
            return error instanceof BotPlatformError
                ? error.kind
                : error instanceof BotUnsupportedError
                  ? 'unsupported'
                  : error instanceof BotBadRequestError
                    ? 'bad_request'
                    : 'unknown';
        } catch {
            return 'unknown';
        }
    }

    apiError(error: unknown): void {
        const host = this.current ?? this.create(null, 'response');
        host.lastError = error;
        if (host.stage !== 'outbound') {
            this.error(host, host.stage, error, 'api.error', true);
        }
    }

    search(controller: BotController, phase: 'command' | 'intent', start: number): void {
        const thresholdMs = this.config.slowStepMs ?? 50;
        if (start === 0 || thresholdMs <= 0) {
            return;
        }
        const elapsedMs = performance.now() - start;
        const host = this.host(controller);
        if (host && elapsedMs >= thresholdMs) {
            this.emit(host, 'search.slow', { phase, elapsedMs, thresholdMs });
        }
    }

    finish(controller: BotController, shouldProceed: boolean, adapter: IPlatformAdapter): void {
        const host = this.sync(controller);
        if (!host || host.ended) {
            return;
        }
        const config = this.config;
        const deadline = adapter.getResponseTimeout?.() ?? null;
        // Конец обработки фиксируется до отправки итоговых событий.
        host.finished = performance.now();
        this.stage(host, host.stage);
        if (
            this.#empty(controller, shouldProceed) &&
            host.outcome === 'ok' &&
            host.effects === 0 &&
            config.emptyResponse !== 'off'
        ) {
            host.outcome = 'empty';
            host.stage = host.handlerStage ?? 'response';
            this.emit(host, 'response.empty', {
                simulated: controller.platformOptions.simulated === true,
            });
        }
        this.end(host, deadline);
    }

    #empty(controller: BotController, shouldProceed: boolean): boolean {
        const options = controller.platformOptions;
        if (
            (controller.skipAutoReply && !options.simulated) ||
            options.responseSent ||
            (options.sendFailed && !options.emptyResponse)
        ) {
            return false;
        }
        if (!shouldProceed) {
            this.select(controller, null, 'middleware');
        }
        return (
            options.emptyResponse === true ||
            (!controller.text &&
                !controller.tts &&
                !(controller.isCardInit() && controller.card.images.length) &&
                !(controller.isSoundInit() && controller.sound.sounds.length))
        );
    }

    unhandled(host: TraceHost | undefined, error: unknown): void {
        if (host && host.outcome !== 'error') {
            this.error(host, host.stage, error, undefined, true);
        }
    }

    endOptional(host: TraceHost | undefined): void {
        if (host) {
            this.end(host);
        }
    }

    end(host: TraceHost, deadline: number | null = null): void {
        if (host.ended) {
            return;
        }
        if (host.finished === undefined) {
            host.finished = performance.now();
            this.stage(host, host.stage);
        }
        host.ended = true;
        const totalMs = host.finished - host.started;
        const thresholdMs = this.config.slowRequestMs ?? 2000;
        if (
            (thresholdMs > 0 && totalMs >= thresholdMs) ||
            (deadline !== null && totalMs >= deadline)
        ) {
            this.emit(host, 'request.slow', {
                totalMs,
                thresholdMs,
                ...(deadline === null ? {} : { deadlineMs: deadline }),
            });
        }
        if (this.#events.size) {
            this.emit(host, 'request.end', { totalMs }, true);
        } else if (this.#app.usedMetric && this.config.enabled && !this.#closed) {
            this.#metric('request.end', 'info', totalMs, host, true);
        }
    }

    async operation<T>(
        platform: string,
        recipient: string | number | undefined,
        callback: () => T | Promise<T>,
        parent?: TraceHost,
        effect = true,
    ): Promise<T> {
        const host = this.create(platform, 'outbound', parent ?? this.current ?? null);
        if (recipient !== undefined) {
            host.recipient = recipient;
        }
        try {
            const result = await this.run(host, callback);
            if (result === false || result === null) {
                this.error(
                    host,
                    'outbound',
                    host.lastError,
                    'outbound.failed',
                    host.lastError !== undefined,
                );
            } else if (effect && host.parent) {
                host.parent.effects++;
            }
            return result;
        } catch (error) {
            this.error(host, 'outbound', error, 'outbound.failed', host.lastError !== undefined);
            throw error;
        }
    }

    emit(
        host: TraceHost,
        name: TDiagnosticEventName,
        attributes: Record<string, string | number | boolean | null> = {},
        legacy = false,
        error?: unknown,
    ): void {
        if (this.#closed || !this.config.enabled || this.#dispatching) {
            return;
        }
        this.#dispatching = true;
        try {
            this.#checkSalt(host);
            const level = this.#level(name, attributes);
            const shouldLog = !legacy && this.#allowLog(name);
            if (!shouldLog && !this.#hasSubscribers(name, level)) {
                this.#metric(name, level, attributes.totalMs, host, true);
                return;
            }
            const trace = this.snapshot(host);
            const projected: Record<string, string | number | boolean | null> = {};
            for (const [key, value] of Object.entries(attributes)) {
                projected[key] = typeof value === 'string' ? this.#redactor.text(value) : value;
            }
            const event: ISafeDiagnosticEvent = Object.freeze({
                name,
                level,
                time: Date.now(),
                trace,
                attributes: Object.freeze(projected),
            });
            if (shouldLog) {
                this.#write(event);
            }
            this.#metric(name, level, event.attributes.totalMs, trace);
            this.#invoke(this.#events, event, host);
            if (event.level === 'error' && this.#errors.size) {
                this.#invoke(
                    this.#errors,
                    Object.freeze({
                        error,
                        safeError: this.#redactor.error(error, this.config),
                        stage: host.stage,
                        errorKind: this.kind(error),
                        trace,
                        event,
                    }),
                    host,
                );
            }
            if (name === 'request.slow' && this.#slow.size) {
                const totalMs = Number(attributes.totalMs);
                const thresholdMs = Number(attributes.thresholdMs);
                this.#invoke(
                    this.#slow,
                    Object.freeze({
                        trace,
                        totalMs,
                        thresholdMs,
                        ...(typeof attributes.deadlineMs === 'number'
                            ? { deadlineMs: attributes.deadlineMs }
                            : {}),
                    }),
                    host,
                );
            }
        } catch {
            this.#fallback();
        } finally {
            this.#dispatching = false;
            if (this.#reports) {
                const reports = this.#reports;
                this.#reports = undefined;
                this.#drainingReports = true;
                try {
                    for (const report of reports) {
                        report();
                    }
                } finally {
                    this.#drainingReports = false;
                }
            }
        }
    }

    #hasSubscribers(name: TDiagnosticEventName, level: ISafeDiagnosticEvent['level']): boolean {
        return (
            this.#events.size > 0 ||
            (level === 'error' && this.#errors.size > 0) ||
            (name === 'request.slow' && this.#slow.size > 0)
        );
    }

    #level(
        name: TDiagnosticEventName,
        attributes: Record<string, string | number | boolean | null>,
    ): ISafeDiagnosticEvent['level'] {
        if (name === 'request.end' || name === 'broadcast.end') {
            return 'info';
        }
        if (name.endsWith('error') || name.endsWith('failed')) {
            return 'error';
        }
        return name === 'request.slow' &&
            typeof attributes.deadlineMs === 'number' &&
            Number(attributes.totalMs) >= attributes.deadlineMs
            ? 'error'
            : 'warn';
    }

    #checkSalt(host: TraceHost): void {
        const salt = this.config.hashSalt;
        if (
            this.config.identifiers === 'hash' &&
            (!salt || Buffer.byteLength(salt) < 32) &&
            !this.#warnedSalt
        ) {
            this.#warnedSalt = true;
            this.#write({
                name: 'diagnostics.misconfigured',
                level: 'warn',
                time: Date.now(),
                trace: this.snapshot(host),
                attributes: {
                    reason: 'hash requires a salt of at least 32 bytes; identifiers omitted',
                },
            });
        }
    }

    #allowLog(name: TDiagnosticEventName): boolean {
        const now = performance.now();
        const burst = this.config.logRateLimit?.burst ?? 20;
        const rate = this.config.logRateLimit?.perMinute ?? 60;
        let bucket = this.#buckets.get(name);
        if (!bucket) {
            bucket = { tokens: burst, at: now };
            this.#buckets.set(name, bucket);
        }
        bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) * rate) / 60000);
        bucket.at = now;
        if (bucket.tokens < 1) {
            this.#count(EMetric.EVENTS_DROPPED, name);
            return false;
        }
        bucket.tokens--;
        return true;
    }

    #write(event: ISafeDiagnosticEvent): void {
        try {
            const meta = { ...event.trace.toLogMeta(), event: event.name, ...event.attributes };
            if (event.level === 'error') {
                this.#app.logError(`Diagnostics: ${event.name}`, meta);
            } else {
                this.#app.logWarn(`Diagnostics: ${event.name}`, meta, { stderr: true });
            }
        } catch {
            this.#fallback();
        }
    }

    #count(name: string, event: TDiagnosticEventName): void {
        if (this.#app.usedMetric) {
            try {
                this.#writeMetric(name, 1, { event });
            } catch {
                this.#fallback();
            }
        }
    }

    #metric(
        name: TDiagnosticEventName,
        level: ISafeDiagnosticEvent['level'],
        totalMs: unknown,
        trace: MetricContext,
        project = false,
    ): void {
        if (!this.#app.usedMetric) {
            return;
        }
        if (level === 'error') {
            this.#count(EMetric.ERROR_TOTAL, name);
        }
        try {
            const labels = {
                platform: trace.platform,
                stage: trace.stage,
                outcome: trace.outcome,
                commandName: trace.commandName,
                intentName: trace.intentName,
            };
            if (project) {
                for (const key of ['platform', 'commandName', 'intentName'] as const) {
                    const value = labels[key];
                    if (typeof value === 'string') {
                        labels[key] = this.#redactor.text(value);
                    }
                }
            }
            const ended = name === 'request.end';
            const value =
                project && typeof totalMs === 'string' ? this.#redactor.text(totalMs) : totalMs;
            this.#writeMetric(
                ended ? EMetric.REQUEST_TOTAL : 'umbot_diagnostic_' + name.replaceAll('.', '_'),
                ended ? value : 1,
                labels,
            );
        } catch {
            this.#fallback();
        }
    }

    #invoke<T>(handlers: Set<Handler<T>>, value: T, host: TraceHost): void {
        for (const handler of handlers) {
            if (this.#pending.size >= Math.max(0, this.config.maxInFlightHooks ?? 100)) {
                this.#count(EMetric.HOOK_DROPPED, 'hook.error');
                this.#hookError(host);
                break;
            }
            try {
                const result = handler(value);
                if (result) {
                    const pending = Promise.resolve(result).then(
                        () => {
                            this.#pending.delete(pending);
                        },
                        () => {
                            this.#pending.delete(pending);
                            this.#hookError(host);
                        },
                    );
                    this.#pending.add(pending);
                }
            } catch {
                this.#hookError(host);
            }
        }
    }

    #hookError(host: TraceHost): void {
        if (this.#closed) {
            return;
        }
        if (this.#allowLog('hook.error')) {
            this.#write({
                name: 'hook.error',
                level: 'error',
                time: Date.now(),
                trace: this.snapshot(host),
                attributes: { reason: 'diagnostic hook failed or concurrency limit exceeded' },
            });
        }
    }

    #fallback(): void {
        const now = Date.now();
        if (now - this.#fallbackWarnAt < 60_000) {
            return;
        }
        this.#fallbackWarnAt = now;
        try {
            process.stderr.write('[umbot] diagnostic sink failed\n');
        } catch {
            /* stderr также может быть закрыт. */
        }
    }

    async flush(): Promise<void> {
        if (!this.#pending.size) {
            this.#closed = true;
            this.#storage.disable();
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.allSettled(this.#pending),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, this.config.flushOnCloseMs ?? 1000);
                }),
            ]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
            if (this.#pending.size) {
                this.#write({
                    name: 'hook.error',
                    level: 'warn',
                    time: Date.now(),
                    trace: this.snapshot(this.create(null, 'shutdown')),
                    attributes: { reason: 'close timeout: pending diagnostic hooks' },
                });
                this.#pending.clear();
            }
            this.#closed = true;
            this.#storage.disable();
        }
    }
}
