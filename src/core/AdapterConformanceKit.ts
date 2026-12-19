/**
 * Conformance kit для адаптеров платформ: повторяемый offline-набор сценариев,
 * который автор адаптера (встроенного или внешнего пакета) прогоняет против
 * своего адаптера без патча ядра. Сценарии покрывают контракт обработки:
 * обнаружение платформы, подпись, приватный/групповой запрос, служебные события,
 * дедупликацию повторов, batch-конверт, режимы очереди при ack-дедлайне,
 * отказ неподдерживаемого UI и завершение при close(); полный список — `TConformanceScenario`.
 * Внешний smoke против живого API платформы остаётся за адаптером (live-test).
 *
 * Большинство сценариев идёт через `bot.webhookHandle` с внутренними моками
 * HTTP; отдельные проверяют `handleIngress`, `bot.run` и `bot.editMessage`.
 * Kit сам не делает сетевых вызовов, но адаптер может: вызовы внутри `init`,
 * разбора и `getLocalStorage` (SmartApp читает хранилище по HTTP) нужно замокать.
 * От окружения тест-раннера kit не зависит.
 *
 * @example
 * ```ts
 * // В тестах пакета адаптера (Jest):
 * import { runAdapterConformance } from 'umbot/test';
 *
 * // MyAdapter — адаптер вашей платформы
 * it('адаптер проходит conformance kit', async () => {
 *     const report = await runAdapterConformance({
 *         adapter: new MyAdapter('token'),
 *         fixtures: {
 *             text: { body: JSON.stringify({ message: { text: 'привет', chat: { id: 1 } } }) },
 *             badSignature: { body: '...', headers: { 'x-sign': 'broken' } },
 *         },
 *     });
 *     expect(report.failed).toEqual([]);
 * });
 * ```
 * @group Ответ пользователю
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppContext } from './AppContext';
import { Bot } from './Bot';
import { BotController } from '../controller';
import { BotUnsupportedError } from './utils/errors';
import type { IPlatformAdapter, IMessageRef, IWebhookRefusal } from './interfaces/IBot';

/** Один запрос платформы в сыром виде: тело, заголовки, метод, URL.
 * @example const request: IConformanceRequest = { body: JSON.stringify(update) };
 */
export interface IConformanceRequest {
    /** Тело запроса (как его шлёт платформа) */
    body: string;
    /** HTTP-заголовки запроса */
    headers?: Record<string, string>;
    /** HTTP-метод; по умолчанию POST */
    method?: string;
    /** URL запроса (для ingress-challenge) */
    url?: string;
}

/** Фикстуры сценариев kit'а. Обязателен только `text`, остальные — по мере поддержки.
 * @example const fixtures: IAdapterConformanceFixtures = { text: { body: JSON.stringify(update) } };
 */
export interface IAdapterConformanceFixtures {
    /** Валидный приватный текст-запрос — основа сценариев */
    text: IConformanceRequest;
    /** Тот же распознаваемый запрос с неверной подписью */
    badSignature?: IConformanceRequest;
    /** Распознаваемый запрос без подписи: должен быть отклонён. */
    missingSignature?: IConformanceRequest;
    /** Служебное/неизвестное событие: 200, логика не выполняется */
    serviceEvent?: IConformanceRequest;
    /** Запрос из группы/треда (отправитель отличен от чата) */
    group?: IConformanceRequest;
    /** Batch-конверт и число логических событий в нём */
    batch?: { envelope: IConformanceRequest; eventCount: number };
}

/**
 * Сценарии kit'а. По умолчанию выполняются все применимые.
 *
 * - `platform-detection`, `signature` — распознавание платформы и проверка подписи;
 * - `private-text`, `group-chat`, `service-events` — приватный текст, группа и служебные события;
 * - `duplicate-delivery`, `duplicate-in-flight`, `duplicate-takeover` — повторы доставки
 *   (нужен `getDeliveryId`);
 * - `batch`, `batch-retry`, `batch-order`, `shutdown-batch` — конверты событий
 *   (нужен `splitDelivery`);
 * - `ack-queue-modes`, `unsupported-ui`, `shutdown-drain` — режимы очереди при ack-дедлайне,
 *   отказ `editMessage` и завершение при `close()`.
 *
 * Сценарий в `skipped` означает неприменимость или отсутствие фикстуры/возможности;
 * причину смотрите в `IConformanceReport.skipped`. Подробное описание проверок —
 * `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing`, «Conformance kit внешнего адаптера».
 *
 * @example
 * ```ts
 * const scenarios: TConformanceScenario[] = ['platform-detection', 'private-text'];
 * ```
 */
export type TConformanceScenario =
    | 'platform-detection'
    | 'signature'
    | 'private-text'
    | 'group-chat'
    | 'service-events'
    | 'duplicate-delivery'
    | 'duplicate-in-flight'
    | 'duplicate-takeover'
    | 'batch'
    | 'batch-retry'
    | 'batch-order'
    | 'shutdown-batch'
    | 'ack-queue-modes'
    | 'unsupported-ui'
    | 'shutdown-drain';

/** Параметры прогона kit'а; TQuery — тип payload проверяемого адаптера.
 * @example const suite: IAdapterConformanceSuite<{ text: string }> = { adapter, fixtures };
 */
export interface IAdapterConformanceSuite<TQuery = unknown> {
    /** Адаптер под проверкой; kit подключает его к собственному Bot */
    adapter: IPlatformAdapter<TQuery>;
    /** Новый экземпляр на сценарий: нужен адаптерам с init/destroy. */
    createAdapter?: () => IPlatformAdapter<TQuery>;
    /** Фикстуры запросов платформы */
    fixtures: IAdapterConformanceFixtures;
    /** Подмножество сценариев; по умолчанию все применимые */
    scenarios?: readonly TConformanceScenario[];
}

/** Возможности первого экземпляра после init, до destroy.
 * @example const capabilities: IAdapterCapabilities = report.capabilities;
 */
export interface IAdapterCapabilities {
    /** Имя платформы адаптера */
    platformName: string;
    /** true — голосовая платформа с ограниченным сроком ответа */
    isVoice: boolean;
    /** Лимит входящих запросов/с для `rateLimiter()`; `null` — не задан */
    limit: number | null;
    /** Адаптер заявляет механизм проверки подписи вебхука */
    signatureSupported: boolean;
    /** Проверка подписи включена текущей конфигурацией (секрет задан) */
    signatureCheckEnabled: boolean;
    /** Адаптер реализует `handleIngress` (собственный разбор HTTP-входа) */
    hasHandleIngress: boolean;
    /** Адаптер реализует `splitDelivery` (batch-конверты) */
    hasSplitDelivery: boolean;
    /** Адаптер реализует `getDeliveryId` — доступна дедупликация доставок */
    hasDeliveryId: boolean;
    /** Протокольный ack-дедлайн, мс; `null` — не задан */
    ackDeadline: number | null;
    /** Типы событий, которые адаптер заявляет поддержкой */
    supportedEvents: readonly string[] | null;
}

/** Результат прогона kit'а.
 * @example const report: IConformanceReport = await runAdapterConformance(suite);
 */
export interface IConformanceReport {
    /** Имя платформы проверенного адаптера */
    adapter: string;
    /** Успешные сценарии */
    passed: TConformanceScenario[];
    /** Проваленные сценарии с причиной */
    failed: { scenario: TConformanceScenario; reason: string }[];
    /** Пропущенные (неприменимые) сценарии с причиной */
    skipped: { scenario: TConformanceScenario; reason: string }[];
    /** Возможности адаптера на момент прогона */
    capabilities: IAdapterCapabilities;
}

const CONFORMANCE_SCENARIOS: readonly TConformanceScenario[] = [
    'platform-detection',
    'signature',
    'private-text',
    'group-chat',
    'service-events',
    'duplicate-delivery',
    'duplicate-in-flight',
    'duplicate-takeover',
    'batch',
    'batch-retry',
    'batch-order',
    'shutdown-batch',
    'ack-queue-modes',
    'unsupported-ui',
    'shutdown-drain',
];

const ACTION_DELAY_MS = 80;

/** Мок HTTP-запроса для `bot.webhookHandle` (EventEmitter + минимальный контракт). */
function makeRequest(fixture: IConformanceRequest): IncomingMessage {
    const req = new EventEmitter() as unknown as IncomingMessage;
    Object.assign(req, {
        method: fixture.method ?? 'POST',
        url: fixture.url ?? '/conformance',
        headers: fixture.headers ?? {},
        socket: { remoteAddress: '127.0.0.1' },
    });
    process.nextTick(() => {
        if (fixture.body) {
            req.emit('data', Buffer.from(fixture.body));
        }
        req.emit('end');
    });
    return req;
}

/** Мок HTTP-ответа: фиксирует статус и завершение отправки. */
function makeResponse(): {
    res: ServerResponse;
    status: () => number;
    ended: () => boolean;
} {
    let statusCode = 0;
    let writableEnded = false;
    const res = new EventEmitter() as unknown as ServerResponse;
    Object.assign(res, {
        setHeader: (): void => {},
        end(): void {
            writableEnded = true;
        },
    });
    Object.defineProperty(res, 'statusCode', {
        get: (): number => statusCode,
        set: (value: number): void => {
            statusCode = value;
        },
    });
    Object.defineProperty(res, 'writableEnded', {
        get: (): boolean => writableEnded,
    });
    return {
        res,
        status: (): number => statusCode,
        ended: (): boolean => writableEnded,
    };
}

type TProbeController = BotController & { runs: number };

interface IProbeControllerClass {
    new (context: AppContext): TProbeController;
    readonly instances: TProbeController[];
    readonly runs: number;
    slow: boolean;
    gate: Promise<void> | null;
    started: (() => void) | null;
    reset(): void;
    resetGate(): void;
}

/** Свой класс контроллера на suite: параллельные прогоны не разделяют состояние. */
function createConformanceController(): IProbeControllerClass {
    class ConformanceController extends BotController {
        /** Все экземпляры, созданные Bot за прогон (регистрация в конструкторе) */
        static readonly instances: ConformanceController[] = [];

        /** Общее число выполнений action() по всем экземплярам */
        static get runs(): number {
            return ConformanceController.instances.reduce((sum, item) => sum + item.runs, 0);
        }

        static resetGate(): void {
            ConformanceController.gate = null;
            ConformanceController.started = null;
        }

        static reset(): void {
            ConformanceController.instances.length = 0;
        }

        /** Медленный handler — для сценария shutdown-drain */
        static slow = false;
        static gate: Promise<void> | null = null;
        static started: (() => void) | null = null;

        runs = 0;

        constructor(appContext: AppContext) {
            super(appContext);
            ConformanceController.instances.push(this);
        }

        async action(): Promise<void> {
            this.runs++;
            ConformanceController.started?.();
            if (ConformanceController.gate) {
                await ConformanceController.gate;
            }
            if (ConformanceController.slow) {
                await new Promise((resolve) => setTimeout(resolve, ACTION_DELAY_MS));
            }
            // Ответ уходит native-способом или глушится: kit не ходит в API платформы.
            this.skipAutoReply = true;
        }
    }

    return ConformanceController;
}
function assertConformance(condition: boolean, message: string): void {
    if (!condition) {
        throw new Error(message);
    }
}

/** Изолированный прогон: жизненный цикл, инструментация и независимые сценарии. */
class ConformanceRunner<TQuery> {
    readonly #suite: IAdapterConformanceSuite<TQuery>;
    readonly #adapter: IPlatformAdapter<TQuery>;
    readonly #fixtures: IAdapterConformanceFixtures;
    readonly #requested: readonly TConformanceScenario[];
    readonly #controller = createConformanceController();
    #bot: Bot | null = null;
    #failNextContent = false;
    #contentCalls = 0;
    #failContentAt = 0;
    #probeParseOrder = false;
    readonly #parsing = new Set<object>();
    #overlapped = false;
    #destroyCompleted = false;
    #refusalStatus = 500;
    #capabilities: IAdapterCapabilities | undefined;
    readonly #passed: TConformanceScenario[] = [];
    readonly #failed: IConformanceReport['failed'] = [];
    readonly #skipped: IConformanceReport['skipped'] = [];

    constructor(suite: IAdapterConformanceSuite<TQuery>) {
        this.#suite = suite;
        this.#adapter = suite.adapter;
        this.#fixtures = suite.fixtures;
        this.#requested = suite.scenarios ?? CONFORMANCE_SCENARIOS;
    }

    async run(): Promise<IConformanceReport> {
        try {
            await this.#checkDetection();
            await this.#checkSignature();
            await this.#checkText();
            await this.#checkGroup();
            await this.#checkService();
            await this.#checkDuplicate();
            await this.#checkConcurrentDuplicates();
            await this.#checkBatch();
            await this.#checkBatchVariants();
            await this.#checkAckModes();
            await this.#checkUnsupportedUI();
            await this.#checkShutdown();
            if (this.#capabilities === undefined) {
                this.#ensureBot();
            }
        } finally {
            await this.#closeBot();
        }
        return {
            adapter: this.#adapter.platformName,
            passed: this.#passed,
            failed: this.#failed,
            skipped: this.#skipped,
            capabilities: this.#capabilities!,
        };
    }

    #runs(): number {
        return this.#controller.runs;
    }

    #lastController(): TProbeController | undefined {
        return this.#controller.instances[this.#controller.instances.length - 1];
    }

    #ensureBot(): Bot {
        if (this.#bot === null) {
            this.#bot = new Bot();
            this.#bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const instance = this.#suite.createAdapter?.() ?? this.#adapter;
            // Методы привязаны к исходному объекту: private fields адаптера сохраняются.
            const instrumented = new Proxy(instance, {
                get: (target, key): unknown => {
                    const value: unknown = Reflect.get(target, key);
                    if (key === 'destroy') {
                        return async (
                            ...args: Parameters<NonNullable<IPlatformAdapter['destroy']>>
                        ): Promise<void> => {
                            await target.destroy?.(...args);
                            await new Promise<void>((resolve) => setImmediate(resolve));
                            this.#destroyCompleted = true;
                        };
                    }
                    if (key === 'setQueryData' && this.#probeParseOrder) {
                        return async (
                            ...args: Parameters<IPlatformAdapter<TQuery>['setQueryData']>
                        ): Promise<boolean> => {
                            const token = {};
                            this.#parsing.add(token);
                            if (this.#parsing.size > 1) {
                                this.#overlapped = true;
                            }
                            try {
                                await new Promise<void>((resolve) => setImmediate(resolve));
                                return await target.setQueryData(...args);
                            } finally {
                                this.#parsing.delete(token);
                            }
                        };
                    }
                    if (key === 'getContent') {
                        return (...args: Parameters<IPlatformAdapter['getContent']>) => {
                            this.#contentCalls++;
                            if (
                                this.#failNextContent ||
                                this.#contentCalls === this.#failContentAt
                            ) {
                                this.#failNextContent = false;
                                throw new Error('Conformance: временный сбой ответа');
                            }
                            return target.getContent(...args);
                        };
                    }
                    if (key === 'getRetryResponse' && typeof value === 'function') {
                        return (): IWebhookRefusal | null => {
                            const refusal = target.getRetryResponse?.() ?? null;
                            this.#refusalStatus = refusal?.statusCode ?? 500;
                            return refusal;
                        };
                    }
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });
            this.#bot.use(instrumented);
            // Реестр Bot хранит разные payload; их разбирает выбранный адаптер.
            this.#bot.getAppContext().platforms[instance.platformName] =
                instrumented as IPlatformAdapter;
            this.#capabilities ??= {
                platformName: instance.platformName,
                isVoice: instance.isVoice,
                limit: instance.limit ?? null,
                signatureSupported: instance.isSignatureSupported?.() ?? false,
                signatureCheckEnabled: instance.isSignatureCheckEnabled?.() ?? false,
                hasHandleIngress: instance.handleIngress !== undefined,
                hasSplitDelivery: instance.splitDelivery !== undefined,
                hasDeliveryId: instance.getDeliveryId !== undefined,
                ackDeadline: instance.getAckDeadline?.() ?? null,
                supportedEvents: instance.supportedEvents ?? null,
            };
            this.#bot.setAppConfig({ isLocalStorage: true });
            this.#bot.initBotController(this.#controller);
            this.#controller.reset();
        }
        return this.#bot;
    }

    async #closeBot(): Promise<void> {
        if (this.#bot !== null) {
            const closing = this.#bot;
            this.#bot = null;
            await closing.close();
        }
    }

    async #scenario(
        name: TConformanceScenario,
        check: () => Promise<void | string>,
    ): Promise<void> {
        try {
            this.#controller.reset();
            this.#contentCalls = 0;
            this.#destroyCompleted = false;
            this.#refusalStatus = 500;
            const reason = await check();
            if (typeof reason === 'string') {
                this.#skipped.push({ scenario: name, reason });
            } else {
                this.#passed.push(name);
            }
        } catch (error) {
            this.#failed.push({
                scenario: name,
                reason: error instanceof Error ? error.message : String(error),
            });
        } finally {
            await this.#closeBot();
            this.#controller.reset();
        }
    }

    async #deliver(fixture: IConformanceRequest): Promise<{ status: number; ended: boolean }> {
        const { res, status, ended } = makeResponse();
        await this.#ensureBot().webhookHandle(makeRequest(fixture), res);
        return { status: status(), ended: ended() };
    }

    #requireFixture(name: TConformanceScenario, fixture: unknown): boolean {
        if (fixture === undefined) {
            this.#skipped.push({
                scenario: name,
                reason: 'фикстура не предоставлена в suite.fixtures',
            });
            return false;
        }
        return true;
    }

    async #checkDetection(): Promise<void> {
        if (this.#requested.includes('platform-detection')) {
            await this.#scenario('platform-detection', async () => {
                const instance =
                    this.#ensureBot().getAppContext().platforms[this.#adapter.platformName]!;
                let parsed: unknown;
                try {
                    parsed = JSON.parse(this.#fixtures.text.body);
                } catch {
                    parsed = null;
                }
                if (instance.handleIngress) {
                    const fixture = this.#fixtures.text;
                    const ingress = await instance.handleIngress({
                        method: fixture.method ?? 'POST',
                        url: fixture.url ?? '/conformance',
                        headers: fixture.headers ?? {},
                        rawBody: fixture.body,
                        rawBodyBuffer: Buffer.from(fixture.body),
                    });
                    assertConformance(
                        ingress !== null && (!ingress.ack || (ingress.ack.statusCode ?? 200) < 400),
                        'handleIngress не распознал валидный запрос',
                    );
                    const foreign = await instance.handleIngress({
                        method: 'POST',
                        url: '/unrelated',
                        headers: {},
                        rawBody: '{}',
                        rawBodyBuffer: Buffer.from('{}'),
                    });
                    assertConformance(
                        foreign === null,
                        'handleIngress захватил посторонний маршрут',
                    );
                } else {
                    assertConformance(
                        instance.isPlatformOnQuery(parsed, this.#fixtures.text.headers ?? {}),
                        'isPlatformOnQuery не распознал валидный text-запрос',
                    );
                    assertConformance(
                        !instance.isPlatformOnQuery({}, {}),
                        'isPlatformOnQuery распознал посторонний запрос',
                    );
                }
            });
        }
    }

    async #checkSignature(): Promise<void> {
        if (this.#requested.includes('signature')) {
            await this.#scenario('signature', async () => {
                const instance =
                    this.#ensureBot().getAppContext().platforms[this.#adapter.platformName]!;
                if (!instance.handleIngress && instance.isSignatureSupported?.() !== true) {
                    return 'адаптер не заявляет механизм подписи (isSignatureSupported/handleIngress)';
                }
                if (this.#fixtures.badSignature === undefined) {
                    return 'фикстура не предоставлена в suite.fixtures';
                }
                const result = await this.#deliver(this.#fixtures.badSignature);
                assertConformance(
                    result.status === 401 || result.status === 403,
                    `неверная подпись должна отклоняться 401/403, получено ${result.status}`,
                );
                assertConformance(this.#runs() === 0, 'handler выполнился при неверной подписи');
                const missing = this.#fixtures.missingSignature ?? {
                    ...this.#fixtures.text,
                    headers: {},
                };
                const absent = await this.#deliver(missing);
                assertConformance(
                    absent.status === 401 || absent.status === 403,
                    `отсутствующая подпись должна отклоняться, получено ${absent.status}`,
                );
                assertConformance(this.#runs() === 0, 'handler выполнился без подписи');
            });
        }
    }

    async #checkText(): Promise<void> {
        if (this.#requested.includes('private-text')) {
            await this.#scenario('private-text', async () => {
                const result = await this.#deliver(this.#fixtures.text);
                assertConformance(
                    result.status === 200,
                    `text-фикстура должна обрабатываться 200, получено ${result.status}`,
                );
                assertConformance(
                    this.#runs() === 1,
                    `handler должен выполниться ровно один раз, выполнений: ${this.#runs()}`,
                );
                const last = this.#lastController();
                assertConformance(
                    last !== undefined &&
                        last.userId !== null &&
                        last.userId !== undefined &&
                        last.userId !== '',
                    'setQueryData не заполнил controller.userId',
                );
            });
        }
    }

    async #checkGroup(): Promise<void> {
        if (
            this.#requested.includes('group-chat') &&
            this.#requireFixture('group-chat', this.#fixtures.group)
        ) {
            await this.#scenario('group-chat', async () => {
                const before = this.#runs();
                const result = await this.#deliver(this.#fixtures.group as IConformanceRequest);
                assertConformance(
                    result.status === 200,
                    `group-фикстура должна обрабатываться 200, получено ${result.status}`,
                );
                assertConformance(
                    this.#runs() === before + 1,
                    'handler group-фикстуры не выполнился',
                );
                const last = this.#lastController();
                assertConformance(
                    last !== undefined && last.chatId != null,
                    'setQueryData не заполнил controller.chatId для группового запроса',
                );
            });
        }
    }

    async #checkService(): Promise<void> {
        if (
            this.#requested.includes('service-events') &&
            this.#requireFixture('service-events', this.#fixtures.serviceEvent)
        ) {
            await this.#scenario('service-events', async () => {
                const before = this.#runs();
                const result = await this.#deliver(
                    this.#fixtures.serviceEvent as IConformanceRequest,
                );
                // Неизвестное событие подтверждается без запуска логики:
                // повторная доставка не добавит поддержку этого события.
                assertConformance(
                    result.status === 200,
                    `служебное событие должно подтверждаться 200, получено ${result.status}`,
                );
                assertConformance(
                    this.#runs() === before,
                    'handler выполнился на служебном событии',
                );
            });
        }
    }

    async #checkDuplicate(): Promise<void> {
        if (this.#requested.includes('duplicate-delivery')) {
            if (this.#adapter.getDeliveryId === undefined) {
                this.#skipped.push({
                    scenario: 'duplicate-delivery',
                    reason: 'адаптер не реализует getDeliveryId — дедупликация недоступна',
                });
            } else {
                await this.#scenario('duplicate-delivery', async () => {
                    this.#controller.reset();
                    const first = await this.#deliver(this.#fixtures.text);
                    assertConformance(
                        first.status === 200,
                        `первая доставка должна быть 200, получено ${first.status}`,
                    );
                    const second = await this.#deliver(this.#fixtures.text);
                    assertConformance(
                        second.status === 200,
                        `повтор доставки должен подтверждаться 200, получено ${second.status}`,
                    );
                    assertConformance(
                        this.#runs() === 1,
                        `логика выполнилась ${this.#runs()} раз(а) на двух одинаковых доставках`,
                    );
                });
            }
        }
    }

    async #checkConcurrentDuplicates(): Promise<void> {
        for (const name of ['duplicate-in-flight', 'duplicate-takeover'] as const) {
            if (!this.#requested.includes(name)) {
                continue;
            }
            if (!this.#adapter.getDeliveryId) {
                this.#skipped.push({
                    scenario: name,
                    reason: 'адаптер не реализует getDeliveryId',
                });
                continue;
            }
            await this.#scenario(name, async () => {
                let release!: () => void;
                const started = new Promise<void>((resolve) => {
                    this.#controller.started = resolve;
                });
                this.#controller.gate = new Promise<void>((resolve) => {
                    release = resolve;
                });
                this.#failNextContent = name === 'duplicate-takeover';
                const firstResponse = makeResponse();
                const secondResponse = makeResponse();
                const activeBot = this.#ensureBot();
                const first = activeBot.webhookHandle(
                    makeRequest(this.#fixtures.text),
                    firstResponse.res,
                );
                try {
                    // Некорректный адаптер может вообще не запустить handler.
                    await Promise.race([started, first]);
                    assertConformance(this.#runs() === 1, 'исходный handler не запущен');
                    const duplicate = activeBot.webhookHandle(
                        makeRequest(this.#fixtures.text),
                        secondResponse.res,
                    );
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    const current = this.#lastController();
                    if (
                        name === 'duplicate-takeover' &&
                        current?.platformOptions.ackEarly?.when === 'now'
                    ) {
                        release();
                        await Promise.all([first, duplicate]);
                        return 'немедленный ack не обещает восстановление через HTTP-повтор';
                    }
                    if (!current?.platformOptions.ackEarly) {
                        assertConformance(
                            !secondResponse.ended(),
                            'повтор подтверждён до исхода без разрешения ack',
                        );
                    }
                    release();
                    await Promise.all([first, duplicate]);
                    assertConformance(
                        secondResponse.status() === 200,
                        'повтор не подтверждён после исхода',
                    );
                    assertConformance(
                        this.#runs() === (name === 'duplicate-takeover' ? 2 : 1),
                        'нарушены dedup/takeover гарантии',
                    );
                } finally {
                    release();
                    await first;
                    this.#controller.gate = null;
                    this.#controller.started = null;
                    this.#failNextContent = false;
                }
            });
        }
    }

    async #checkBatch(): Promise<void> {
        if (this.#requested.includes('batch')) {
            if (
                this.#adapter.splitDelivery === undefined ||
                !this.#requireFixture('batch', this.#fixtures.batch)
            ) {
                if (this.#adapter.splitDelivery === undefined) {
                    this.#skipped.push({
                        scenario: 'batch',
                        reason: 'адаптер не реализует splitDelivery — batch-конверты не поддерживаются',
                    });
                }
            } else {
                await this.#scenario('batch', async () => {
                    const { envelope, eventCount } = this.#fixtures.batch as {
                        envelope: IConformanceRequest;
                        eventCount: number;
                    };
                    this.#controller.reset();
                    const first = await this.#deliver(envelope);
                    assertConformance(
                        first.status === 200,
                        `batch-конверт должен обрабатываться 200, получено ${first.status}`,
                    );
                    assertConformance(
                        this.#runs() === eventCount,
                        `логика выполнилась ${this.#runs()} раз(а) на конверте из ${eventCount} событий`,
                    );
                    const second = await this.#deliver(envelope);
                    assertConformance(
                        second.status === 200,
                        `повтор конверта должен подтверждаться 200, получено ${second.status}`,
                    );
                    assertConformance(
                        this.#runs() === eventCount,
                        `повтор конверта запустил логику повторно: выполнений ${this.#runs()}`,
                    );
                });
            }
        }
    }

    async #checkBatchVariants(): Promise<void> {
        for (const name of ['batch-retry', 'batch-order', 'shutdown-batch'] as const) {
            if (!this.#requested.includes(name)) {
                continue;
            }
            const batch = this.#fixtures.batch;
            if (
                !this.#adapter.splitDelivery ||
                !batch ||
                (name !== 'shutdown-batch' && batch.eventCount < 3)
            ) {
                this.#skipped.push({
                    scenario: name,
                    reason: 'нужна batch-фикстура (для retry/order — минимум 3 события)',
                });
                continue;
            }
            await this.#scenario(name, async () => {
                this.#failContentAt = name === 'batch-retry' ? 2 : 0;
                this.#probeParseOrder = name === 'batch-order';
                this.#parsing.clear();
                this.#overlapped = false;
                try {
                    if (name === 'shutdown-batch') {
                        const current = this.#ensureBot();
                        const response = makeResponse();
                        const pending = current.webhookHandle(
                            makeRequest(batch.envelope),
                            response.res,
                        );
                        await current.close();
                        await pending;
                        assertConformance(
                            response.status() === 200,
                            'batch не завершился до закрытия',
                        );
                        assertConformance(
                            this.#runs() === batch.eventCount,
                            'остаток batch потерян при close',
                        );
                        assertConformance(this.#destroyCompleted, 'destroy не завершился до close');
                    } else {
                        const first = await this.#deliver(batch.envelope);
                        assertConformance(
                            this.#runs() === batch.eventCount,
                            'сбой/разбор остановил соседние batch-события',
                        );
                        assertConformance(
                            !this.#overlapped,
                            'setQueryData batch-событий выполнялся параллельно',
                        );
                        if (name === 'batch-retry') {
                            await this.#checkBatchRetry(batch.envelope, batch.eventCount, first);
                        } else {
                            assertConformance(first.status === 200, 'batch-order не подтверждён');
                        }
                    }
                } finally {
                    this.#failContentAt = 0;
                    this.#probeParseOrder = false;
                }
            });
        }
    }

    /** Проверяет протокольный ответ и повтор только временно неуспешного события. */
    async #checkBatchRetry(
        envelope: IConformanceRequest,
        eventCount: number,
        first: { status: number; ended: boolean },
    ): Promise<void> {
        const successfulAck = first.status >= 200 && first.status < 300;
        assertConformance(
            first.ended && (first.status === this.#refusalStatus || successfulAck),
            `неверный ответ частичного отказа: HTTP ${first.status}`,
        );
        await this.#deliver(envelope);
        assertConformance(
            this.#runs() === eventCount + 1,
            'повтор должен исполнить только retryable-событие',
        );
    }

    async #checkAckModes(): Promise<void> {
        if (this.#requested.includes('ack-queue-modes')) {
            await this.#scenario('ack-queue-modes', async () => {
                const instance =
                    this.#ensureBot().getAppContext().platforms[this.#adapter.platformName]!;
                if (!instance.getAckDeadline || instance.getResponseTimeout?.() != null) {
                    return 'нужен ack-дедлайн без голосового timeout';
                }
                const fixture = this.#fixtures.text;
                const ingress = await instance.handleIngress?.({
                    method: fixture.method ?? 'POST',
                    url: fixture.url ?? '/conformance',
                    headers: fixture.headers ?? {},
                    rawBody: fixture.body,
                    rawBodyBuffer: Buffer.from(fixture.body),
                });
                const query =
                    ingress && 'query' in ingress
                        ? ingress.query
                        : (JSON.parse(fixture.body) as object);
                for (const mode of ['serial', 'drop', 'latest'] as const) {
                    this.#controller.reset();
                    let release!: () => void;
                    const started = new Promise<void>((resolve) => {
                        this.#controller.started = resolve;
                    });
                    this.#controller.gate = new Promise<void>((resolve) => {
                        release = resolve;
                    });
                    const current = this.#ensureBot();
                    current.setAppConfig({ turnConcurrency: { mode } });
                    const first = current.run(this.#adapter.platformName, query);
                    const pending = [first];
                    try {
                        await Promise.race([first, started]);
                        assertConformance(this.#runs() === 1, 'первый turn не запущен');
                        pending.push(current.run(this.#adapter.platformName, query));
                        pending.push(current.run(this.#adapter.platformName, query));
                        await new Promise<void>((resolve) => setImmediate(resolve));
                        assertConformance(
                            this.#runs() === 1,
                            `${mode}: ack-дедлайн нарушил очередь`,
                        );
                        release();
                        await Promise.all(pending);
                        const expected = mode === 'serial' ? 3 : mode === 'drop' ? 1 : 2;
                        assertConformance(
                            this.#runs() === expected,
                            `${mode}: неверное число turn`,
                        );
                    } finally {
                        release();
                        await Promise.allSettled(pending);
                        this.#controller.resetGate();
                        await this.#closeBot();
                    }
                }
            });
        }
    }

    async #checkUnsupportedUI(): Promise<void> {
        if (this.#requested.includes('unsupported-ui')) {
            if (this.#adapter.editMessage !== undefined) {
                this.#skipped.push({
                    scenario: 'unsupported-ui',
                    reason: 'адаптер заявляет editMessage — сетевой путь проверяется live-прогоном адаптера',
                });
            } else {
                await this.#scenario('unsupported-ui', async () => {
                    const ref: IMessageRef = {
                        platform: this.#adapter.platformName,
                        userId: 'conformance-user',
                        messageId: 'kit-nonexistent',
                    };
                    const result = await this.#ensureBot()
                        .editMessage(ref, 'kit')
                        .then(
                            () => 'ok' as const,
                            (error: unknown) => error,
                        );
                    assertConformance(
                        result instanceof BotUnsupportedError,
                        `без поддержки editMessage ожидается BotUnsupportedError, получено: ${String(result)}`,
                    );
                });
            }
        }
    }

    async #checkShutdown(): Promise<void> {
        if (this.#requested.includes('shutdown-drain')) {
            await this.#scenario('shutdown-drain', async () => {
                this.#controller.slow = true;
                this.#controller.reset();
                const { res, status } = makeResponse();
                // Принятая операция с медленным handler'ом: close() дожидается
                // её до уничтожения зависимостей (в т.ч. без HTTP-ответа).
                const runBot = this.#ensureBot();
                const turn = runBot.webhookHandle(makeRequest(this.#fixtures.text), res);
                const closePromise = runBot.close();
                await closePromise;
                await turn;
                this.#bot = null;
                assertConformance(this.#destroyCompleted, 'close не дождался destroy');
                assertConformance(
                    status() === 200,
                    `turn при закрытии должен завершиться 200, получено ${status()}`,
                );
                assertConformance(
                    this.#runs() === 1,
                    'handler принятой операции не выполнился до destroy зависимостей',
                );
            });
        }
    }
}

/**
 * Прогоняет conformance-сценарии против адаптера. Каждый сценарий независим:
 * порядок в отчёте фиксированный, пропуск не влияет на остальные. Отчёт
 * предназначен для CI адаптера: пустой `failed` — адаптер соответствует
 * проверенной части контракта ядра.
 *
 * @param suite Адаптер, фикстуры и подмножество сценариев
 * @returns Отчёт: passed/failed/skipped + capabilities
 *
 * @example
 * ```ts
 * const report = await runAdapterConformance({
 *     adapter: new MyAdapter('token'),
 *     fixtures: { text: { body: myTextFixture } },
 * });
 * if (report.failed.length > 0) {
 *     throw new Error(`Conformance failed: ${JSON.stringify(report.failed)}`);
 * }
 * ```
 */
export async function runAdapterConformance<TQuery = unknown>(
    suite: IAdapterConformanceSuite<TQuery>,
): Promise<IConformanceReport> {
    return await new ConformanceRunner(suite).run();
}
