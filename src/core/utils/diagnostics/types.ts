/** Этап обработки запроса или исходящей операции. @example `const stage: TDiagnosticStage = 'action';` */
export type TDiagnosticStage =
    | 'ingress'
    | 'parse'
    | 'queue'
    | 'middleware'
    | 'command'
    | 'intent'
    | 'action'
    | 'step'
    | 'form'
    | 'response'
    | 'outbound'
    | 'persist'
    | 'polling'
    | 'shutdown';
/** Результат операции; медленная обработка учитывается отдельно. @example `const outcome: TDiagnosticOutcome = 'ok';` */
export type TDiagnosticOutcome = 'ok' | 'error' | 'empty' | 'skipped' | 'aborted' | 'dropped';
/** Имя диагностического события. @example `const name: TDiagnosticEventName = 'request.slow';` */
export type TDiagnosticEventName =
    | 'parse.error'
    | 'response.error'
    | 'persist.error'
    | 'polling.error'
    | 'ingress.error'
    | 'queue.error'
    | 'intent.error'
    | 'shutdown.error'
    | 'outbound.error'
    | 'request.end'
    | 'request.slow'
    | 'response.empty'
    | 'search.slow'
    | 'action.error'
    | 'command.error'
    | 'step.error'
    | 'form.error'
    | 'middleware.error'
    | 'api.error'
    | 'outbound.failed'
    | 'broadcast.end'
    | 'webhook.auth_failed'
    | 'queue.dropped'
    | 'hook.error'
    | 'diagnostics.misconfigured';
/** Категория ошибки без её текста. @example `const kind: TDiagnosticErrorKind = 'timeout';` */
export type TDiagnosticErrorKind = 'api' | 'network' | 'timeout' | 'db' | 'internal' | 'unknown';
/** Настройки явно включаемой диагностики. @example `bot.setAppConfig({ diagnostics: { enabled: true, identifiers: 'off' } });` */
export interface IDiagnosticsConfig {
    /** По умолчанию false, в том числе в dev. */
    enabled?: boolean;
    /** ALS вокруг бизнес-логики; по умолчанию включён только в dev при enabled:true. */
    trace?: boolean;
    /** Политика идентификаторов; по умолчанию raw. */
    identifiers?: 'raw' | 'hash' | 'off';
    /** Секрет HMAC длиной от 32 байт; альтернатива — UMBOT_DIAGNOSTICS_SALT. */
    hashSalt?: string;
    /** Порог медленного запроса, мс; по умолчанию 2000, 0 отключает порог. */
    slowRequestMs?: number;
    /** Порог медленного поиска команды/интента, мс; по умолчанию 50, 0 отключает. */
    slowStepMs?: number;
    /** Предупреждать о пустом ответе; по умолчанию warn. */
    emptyResponse?: 'off' | 'warn';
    /**
     * Собирать тайминги этапов для `ctx.diagnostics.timings`; `off` отключает
     * только per-stage разбивку, `durationMs` и события остаются.
     * По умолчанию `always`.
     * @example `bot.setAppConfig({ diagnostics: { enabled: true, timings: 'off' } });`
     */
    timings?: 'always' | 'off';
    /** Текст ошибки доступен только при masked; kind-only исключает message/stack. */
    errorMessages?: 'masked' | 'kind-only';
    /** Лимит строк каждого вида событий в минуту и размер начального всплеска. */
    logRateLimit?: { perMinute?: number; burst?: number };
    /** Максимум незавершённых асинхронных вызовов хуков; по умолчанию 100. */
    maxInFlightHooks?: number;
    /** Максимальное ожидание хуков при close(), мс; по умолчанию 1000. */
    flushOnCloseMs?: number;
    /**
     * Фабрика безопасных уникальных ID для тестов. UUID получает префикс d_;
     * пустое/небезопасное значение или исключение заменяется внутренним ID.
     * @example `requestIdFactory: () => 'test-request-1'`
     */
    requestIdFactory?: () => string;
}
/** Безопасный снимок контекста без тела запроса и пользовательского состояния. @example `ctx.diagnostics?.toLogMeta();` */
export interface IRequestDiagnostics {
    readonly traceId: string;
    readonly operationId: string;
    readonly parentOperationId?: string;
    readonly platform: string | null;
    readonly stage: TDiagnosticStage;
    readonly commandName?: string;
    readonly intentName?: string;
    readonly userId?: string;
    readonly chatId?: string;
    readonly recipient?: string;
    readonly outcome?: TDiagnosticOutcome;
    readonly durationMs: number;
    /** Длительности этапов, мс; пустой объект при `diagnostics.timings: 'off'`. */
    readonly timings: Readonly<Record<string, number>>;
    /** Возвращает метаданные для пользовательского логгера. @returns Безопасные поля. @example `app.logError('Ошибка', ctx.diagnostics?.toLogMeta());` */
    toLogMeta(): Record<string, unknown>;
    /** Сообщает об ошибке в контексте этого запроса. @param stage Этап. @param error Причина. @returns Ничего. @example `ctx.diagnostics?.reportError('action', error);` */
    reportError(stage: TDiagnosticStage, error: unknown): void;
}
/** Событие для логгера, метрик и внешних систем: только разрешённые поля. @example `bot.onDiagnostic(event => console.log(event.name));` */
export interface ISafeDiagnosticEvent {
    readonly name: TDiagnosticEventName;
    readonly level: 'info' | 'warn' | 'error';
    readonly time: number;
    readonly trace: IRequestDiagnostics;
    readonly attributes: Readonly<Record<string, string | number | boolean | null>>;
}
/** Отчёт об ошибке. Оригинал error предназначен только доверенному коду. @example `bot.onError(report => console.log(report.safeError));` */
export interface IErrorReport {
    readonly error: unknown;
    readonly safeError: Readonly<{ name: string; message: string; stack?: string }>;
    readonly stage: TDiagnosticStage;
    readonly errorKind: TDiagnosticErrorKind;
    readonly trace: IRequestDiagnostics;
    readonly event: ISafeDiagnosticEvent;
}
/** Отчёт о медленной обработке; времена в миллисекундах. @example `bot.onSlowRequest(report => console.log(report.totalMs));` */
export interface ISlowReport {
    readonly trace: IRequestDiagnostics;
    readonly totalMs: number;
    readonly thresholdMs: number;
    readonly deadlineMs?: number;
}
