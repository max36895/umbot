/**
 * Обновляемый ответ с индикатором «печатает» и отменой — движок
 * `Bot.streaming()`.
 *
 * Один пост + редактирования вместо потока отдельных сообщений: append/update
 * копят текст в буфере, платформа видит его не чаще `updateIntervalMs`.
 * Отмена (AbortSignal/`stop()`) останавливает дальнейшие эффекты, финализация
 * (`finish()`) отправляет последний текст.
 */
import type { AppContext } from '../AppContext';
import type {
    IMessageDestination,
    IMessageRef,
    IPlatformOperationOutcome,
} from '../interfaces/IBot';
import type { BotController } from '../../controller/BotController';
import type { ISendToOutcome, OutboundSender } from './outbound';
import { BotPlatformError } from './errors';
import { MAX_TIMER_MS } from './promise';

/** Интервал обновления по умолчанию, мс: Telegram ограничивает частоту правок (~1/с на чат). */
const DEFAULT_UPDATE_INTERVAL_MS = 2000;

/**
 * Нормализует `updateIntervalMs`: 0 — обновлять сразу, положительная дробь
 * округляется вниз до целого ≥ 1, слишком большое значение ограничивается
 * пределом таймера Node, `Infinity` — максимальный срок (без промежуточных правок),
 * `NaN` и отрицательное дают значение по умолчанию.
 * @param raw Значение из опций
 * @returns Интервал в мс в диапазоне `[0, MAX_TIMER_MS]`
 */
function resolveUpdateIntervalMs(raw: number | undefined): number {
    if (raw === undefined) {
        return DEFAULT_UPDATE_INTERVAL_MS;
    }
    if (typeof raw !== 'number' || Number.isNaN(raw) || raw < 0) {
        return DEFAULT_UPDATE_INTERVAL_MS;
    }
    if (!Number.isFinite(raw)) {
        return MAX_TIMER_MS;
    }
    if (raw === 0) {
        return 0;
    }
    return Math.max(1, Math.min(Math.floor(raw), MAX_TIMER_MS));
}

/** Период обновления индикатора «печатает», мс: действие Telegram живёт ~5 с. */
const TYPING_REFRESH_MS = 4000;

/** Пауза после неудачной доставки, если интервал обновления не задан, мс. */
const DEFAULT_FAILURE_BACKOFF_MS = 1000;

/** Потолок экспоненциальной паузы после серии неудач, мс. */
const MAX_FAILURE_BACKOFF_MS = 60_000;

/**
 * Сколько мс после последнего append ещё обновляется «печатает». Без предела
 * брошенный поток (владелец не вызвал finish/stop) обновлял бы индикатор вечно.
 */
const TYPING_IDLE_LIMIT_MS = 60_000;

/** Старший суррогат UTF-16: разрез перед ним разорвал бы эмодзи. */
function isHighSurrogate(code: number): boolean {
    return code >= 0xd800 && code <= 0xdbff;
}

/** Младший суррогат UTF-16 — вторая половина эмодзи. */
function isLowSurrogate(code: number): boolean {
    return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Ищет границу части не дальше `limit`: абзац, строка, пробел, иначе — жёсткий срез.
 * @param text Текст
 * @param limit Предел длины части
 * @returns Индекс границы (больше нуля и не больше `limit`)
 */
function findChunkBoundary(text: string, limit: number): number {
    let cut = Math.min(limit, text.length);
    if (
        cut < text.length &&
        isHighSurrogate(text.charCodeAt(cut - 1)) &&
        isLowSurrogate(text.charCodeAt(cut))
    ) {
        // Сдвиг на одну единицу UTF-16 оставляет эмодзи целым; часть окажется короче лимита.
        cut -= 1;
    }
    if (cut <= 0) {
        return text.length >= 2 ? 2 : 1;
    }
    // Вторая половина части — запас на поиск естественного переноса.
    const minBoundary = Math.floor(cut / 2);
    if (cut >= 2) {
        const paragraph = text.lastIndexOf('\n\n', cut - 2);
        if (paragraph >= minBoundary) {
            return paragraph + 2;
        }
    }
    const line = text.lastIndexOf('\n', cut - 1);
    if (line >= minBoundary) {
        return line + 1;
    }
    const space = text.lastIndexOf(' ', cut - 1);
    if (space >= minBoundary) {
        return space + 1;
    }
    return cut;
}

/**
 * Делит финальный текст на части не длиннее `limit`.
 *
 * Приоритет — абзац, затем строка, затем пробел: так меньше шансов разорвать
 * смысловой блок и разметку. Многоточие не добавляется — это не обрезка,
 * а части одного ответа. Суррогатные пары не разрываются.
 *
 * @param text Исходный текст
 * @param limit Предел длины части
 * @returns Части в исходном порядке; при `limit <= 0` — одна часть
 */
function splitMessageText(text: string, limit: number): string[] {
    if (limit <= 0 || text.length <= limit) {
        return [text];
    }
    const chunks: string[] = [];
    let rest = text;
    while (rest.length > limit) {
        const boundary = findChunkBoundary(rest, limit);
        chunks.push(rest.slice(0, boundary));
        rest = rest.slice(boundary);
    }
    if (rest.length > 0) {
        chunks.push(rest);
    }
    return chunks;
}

/** Опции {@link StreamingReply} (`Bot.streaming`). */
export interface IStreamingReplyOptions {
    /**
     * Как часто платформе разрешено видеть изменения, мс: промежуточные правки
     * реже этого интервала не выполняются, финальный текст уходит всегда.
     * После серии отказов пауза между фоновыми попытками растёт экспоненциально.
     * `0` — обновлять сразу; отрицательное и `NaN` дают 2000; `Infinity` и
     * значения больше предела таймера Node (2^31−1 мс) ограничиваются этим пределом
     * (промежуточных правок не будет до `finish()`).
     * @defaultValue 2000
     */
    updateIntervalMs?: number;
    /**
     * Показывать «печатает», пока первое сообщение не отправлено: работает, если
     * у адаптера платформы есть capability `sendTyping` (Telegram, VK, MAX).
     * @defaultValue true
     */
    typing?: boolean;
    /** Внешний сигнал отмены: после срабатывания новые эффекты не выполняются. */
    signal?: AbortSignal;
}

/**
 * Обновляемый ответ: собирает поток текста (LLM-генерация, длинные вычисления)
 * в одно сообщение платформы и отменяется без «мусорных» эффектов.
 *
 * Режим выбирается по capability адаптера:
 * - платформа умеет редактировать (`editMessage`, Telegram/VK/MAX) — первое
 *   append отправляет сообщение, дальнейшие обновляют его не чаще
 *   `updateIntervalMs`;
 * - редактирования нет (например, Viber) — buffered fallback: индикатор
 *   «печатает» (если есть `sendTyping`), текст уходит одним сообщением в
 *   `finish()`;
 * - для голосового `bot.streaming(ctx)` метод `finish()` записывает текст
 *   в текущий ответ и возвращает `null`.
 *
 * Финальный текст длиннее лимита платформы делится на несколько сообщений,
 * если адаптер сообщает безопасный лимит через `getMessageTextLimit()`:
 * первый кусок уходит правкой уже отправленного сообщения (или первым постом),
 * остальные — следом. При включённом форматировании Telegram (`telegram_parse_mode`)
 * лимит не сообщается: разрез ломает сущность, поэтому текст обрезается как
 * обычное сообщение.
 *
 * Вызовы `append`/`update` синхронны и не бросают: отказ API промежуточной
 * правки пишется в лог, поток продолжается, полный текст уйдёт позже.
 * После серии отказов пауза между фоновыми попытками растёт экспоненциально;
 * `retryAfterMs` из `BotPlatformError` учитывается как минимальная пауза.
 * `finish()` ждёт активных эффектов и выполняет последний; отказ финальной
 * доставки бросает `BotPlatformError` (с `retryAfterMs`, если адаптер его
 * сообщил через `IPlatformOperationOutcome`).
 *
 * Создаётся только `Bot.streaming()` — самостоятельное конструирование не нужно.
 *
 * @example
 * ```ts
 * if (!ctx.messageRef && !ctx.chatId) {
 *     throw new Error('Нет адреса, куда отправлять поток');
 * }
 * const stream = bot.streaming(
 *     ctx.messageRef ?? { platform: ctx.appType, chatId: ctx.chatId! },
 *     { signal: request.signal },
 * );
 * for await (const chunk of llm.chat(prompt)) {
 *     stream.append(chunk);
 * }
 * const ref = await stream.finish(); // ссылка на сообщение с полным текстом
 * ```
 */
export class StreamingReply {
    readonly #outbound: OutboundSender;
    readonly #appContext: AppContext;
    readonly #destination: IMessageDestination;
    #turnController: BotController | undefined;
    readonly #updateIntervalMs: number;
    readonly #typingEnabled: boolean;
    /** Внешний сигнал отмены — слушатель снимается при закрытии потока. */
    readonly #signal: AbortSignal | undefined;
    /** Текст, накопленный с последней доставки платформе. */
    #buffer = '';
    /** Текст, который платформа видит сейчас (последняя успешная доставка). */
    #sentText: string | null = null;
    /** Ссылка на сообщение, которое обновляется; `null` — ещё ничего не отправлено. */
    #postedRef: IMessageRef | null = null;
    /** Последняя попытка эффекта (пост/правка), мс; задаёт темп правок. */
    #lastEffectAt = 0;
    /** Серия неудачных фоновых доставок: задаёт экспоненциальную паузу. */
    #failureCount = 0;
    /** Время, раньше которого следующая попытка не выполняется, мс. */
    #nextAttemptAt = 0;
    /** Последняя активность владельца (append/update), мс; лимитирует «печатает». */
    #lastActivityAt = Date.now();
    /** Идущее обновление — новые эффекты становятся в конец этой цепочки. */
    #updating: Promise<void> = Promise.resolve();
    /** Обновление уже стоит в цепочке (#updating) — второй не нужен. */
    #effectQueued = false;
    /** Таймер отложенной доставки, когда append попал в окно темпа правок. */
    #deferredTimer: ReturnType<typeof setTimeout> | null = null;
    /** finish()/stop() уже вызваны: новые эффекты запрещены. */
    #closed = false;
    /** Единственный промис финализации: параллельные finish() ждут его же. */
    #finishPromise: Promise<IMessageRef | null> | null = null;
    /** Отмена сработала: новые эффекты запрещены. */
    #aborted = false;
    /** Таймер обновления «печатает» (unref, снимается при закрытии). */
    #typingTimer: ReturnType<typeof setTimeout> | null = null;
    /** «Печатает» невозможно у платформы — больше не пробуем. */
    #typingDisabled = false;
    /** Обработчик отмены, снимается при закрытии. */
    readonly #onAbort: () => void;

    /**
     * Создаёт поток только из ядра: снаружи используйте `bot.streaming()`.
     */
    private constructor(
        outbound: OutboundSender,
        appContext: AppContext,
        destination: IMessageDestination,
        options: IStreamingReplyOptions = {},
        turnController?: BotController,
    ) {
        this.#outbound = outbound;
        this.#appContext = appContext;
        this.#destination = destination;
        this.#turnController = turnController;
        this.#updateIntervalMs = resolveUpdateIntervalMs(options.updateIntervalMs);
        this.#typingEnabled = options.typing !== false;
        this.#onAbort = (): void => this.#cancel();
        this.#signal = options.signal;
        if (options.signal) {
            if (options.signal.aborted) {
                this.#aborted = true;
            } else {
                options.signal.addEventListener('abort', this.#onAbort, { once: true });
            }
        }
        if (!this.#aborted && !this.#turnController) {
            // «Печатает» идёт с создания потока: до первого append обычно идёт
            // подготовка (подключение к LLM), и пользователь уже ждёт ответа.
            this.#startTyping();
        }
    }

    /**
     * Внутренняя фабрика для ядра: конструктор закрыт, чтобы снаружи
     * поток создавался только через `bot.streaming()`.
     * @internal
     */
    static create(
        outbound: OutboundSender,
        appContext: AppContext,
        destination: IMessageDestination,
        options: IStreamingReplyOptions = {},
        turnController?: BotController,
    ): StreamingReply {
        return new StreamingReply(outbound, appContext, destination, options, turnController);
    }

    /** Текст, накопленный к этому моменту: платформа увидит его после доставки. */
    get text(): string {
        return this.#buffer;
    }

    /** Ссылка на сообщение, если платформа уже видит хотя бы первую версию. */
    get messageRef(): IMessageRef | null {
        return this.#postedRef;
    }

    /** Отмена сработала или поток закрыт — новые эффекты не выполняются. */
    get stopped(): boolean {
        return this.#closed || this.#aborted;
    }

    /**
     * Добавляет фрагмент текста к ответу (LLM-токен, готовая часть строки).
     * Не бросает и ничего не ждёт: сетевые эффекты идут в фоне своей цепочкой.
     * После `finish()`/`stop()` или отмены — без действия.
     * @param chunk Фрагмент текста
     */
    append(chunk: string): void {
        if (this.stopped || !chunk) {
            return;
        }
        this.#buffer += chunk;
        this.#lastActivityAt = Date.now();
        this.#scheduleUpdate();
    }

    /**
     * Заменяет накопленный текст целиком (прогресс «шаг 2 из 5», перерисовка).
     * После `finish()`/`stop()` или отмены — без действия.
     * @param text Новый текст ответа
     */
    update(text: string): void {
        if (this.stopped || !text) {
            // Пустой текст нечего доставлять: пост пустого сообщения платформа
            // отклонила бы как ошибку API.
            return;
        }
        this.#buffer = text;
        this.#lastActivityAt = Date.now();
        this.#scheduleUpdate();
    }

    /**
     * Останавливает поток без финальной отправки: «печатает» и дальнейшие
     * правки прекращаются, уже доставленный текст остаётся у платформы.
     */
    stop(): void {
        this.#cancel();
        this.#closed = true;
        this.#cleanup();
    }

    /**
     * Финализирует ответ: дожидается идущих правок и доставляет платформе
     * последний текст (правкой уже отправленного сообщения или — на платформах
     * без редактирования — одним сообщением). Длинный текст делится по лимиту
     * платформы, если адаптер сообщает его через `getMessageTextLimit()`.
     * После вызова поток закрыт.
     *
     * Отменённый поток (`stop()` или AbortSignal) новых эффектов не выполняет:
     * возвращается ссылка на то, что платформа уже видит.
     *
     * @returns Ссылка на первое исходящее сообщение при наличии ID, иначе `null`.
     *   У ответа текущего голосового запроса ссылки нет.
     * @throws {BotPlatformError} Платформа отказала в финальной правке или
     *   отправке текста (включая часть длинного ответа)
     */
    finish(): Promise<IMessageRef | null> {
        if (this.#finishPromise) {
            // Идемпотентность и один результат для параллельных вызовов: у платформ
            // без идентификатора сообщения (WeChat, Slack) повторный finish не должен
            // отправить текст второй раз, а второй вызывающий — получить null, пока
            // первый ещё доставляет.
            return this.#finishPromise;
        }
        this.#closed = true;
        this.#finishPromise = this.#finishInternal();
        return this.#finishPromise;
    }

    /** Выполняет финализацию один раз (см. {@link finish}). */
    async #finishInternal(): Promise<IMessageRef | null> {
        try {
            await this.#updating;
        } catch {
            // Промежуточный отказ уже залогирован: finish ждёт лишь завершения.
        }
        this.#stopTyping();
        try {
            if (this.#aborted) {
                return this.#postedRef;
            }
            const limit = this.#textLimit();
            const needsSplit = limit > 0 && this.#buffer.length > limit;
            if (!this.#buffer || (this.#buffer === this.#sentText && !needsSplit)) {
                // Пустого текста на платформе быть не должно: пост пустого сообщения
                // платформа отклонила бы как ошибку API. Длинный текст доставляется
                // заново даже при равенстве: платформа могла обрезать предыдущую версию.
                return this.#postedRef;
            }
            if (this.#turnController) {
                this.#turnController.text = this.#buffer;
            } else {
                await this.#deliverFinal(this.#buffer, limit);
            }
        } finally {
            this.#cleanup();
        }
        return this.#postedRef;
    }

    /** Ставит обновление в очередь эффектов: одновременно правки не пересекаются. */
    #scheduleUpdate(): void {
        if (this.#effectQueued || this.#turnController) {
            return;
        }
        this.#effectQueued = true;
        this.#updating = this.#updating
            .then(() => this.#runUpdate())
            .catch((e: unknown) => {
                // Фоновый эффект не должен оставлять unhandled rejection:
                // отказ API правки — «попробуем на следующем append».
                this.#recordFailure(e);
                this.#appContext.logWarn('Bot.streaming(): промежуточное обновление не удалось.', {
                    error: e,
                });
            });
    }

    /** Выполняет одну отложенную доставку, если темп разрешает и поток жив. */
    async #runUpdate(): Promise<void> {
        this.#effectQueued = false;
        if (this.stopped || this.#buffer === this.#sentText) {
            return;
        }
        const now = Date.now();
        if (this.#nextAttemptAt > now) {
            this.#scheduleDeferredUpdate(this.#nextAttemptAt - now);
            return;
        }
        const sinceLast = now - this.#lastEffectAt;
        // Первая доставка идёт сразу; дальше (правки и повтор неудачного поста)
        // платформа видит эффекты не чаще интервала — иначе спам сообщений.
        if (this.#lastEffectAt > 0 && sinceLast < this.#updateIntervalMs) {
            // В окно темпа не попали: доставка позже сама заберёт накопленный
            // текст — поток не должен простаивать между append.
            this.#scheduleDeferredUpdate(this.#updateIntervalMs - sinceLast);
            return;
        }
        this.#lastEffectAt = Date.now();
        await this.#deliver(this.#buffer);
    }

    /** Планирует доставку через оставшийся до темпа срок; таймер unref. */
    #scheduleDeferredUpdate(waitMs: number): void {
        if (this.#deferredTimer !== null) {
            return;
        }
        this.#deferredTimer = setTimeout((): void => {
            this.#deferredTimer = null;
            if (!this.stopped) {
                this.#scheduleUpdate();
            }
        }, waitMs);
        // Поток живёт в обработчике запроса: процесс держит не таймер, а запрос.
        this.#deferredTimer.unref();
    }

    /**
     * Доставляет промежуточный текст: первым эффектом — пост, дальше — правка.
     * На платформе без редактирования промежуточные вызовы не отправляют ничего
     * (buffered fallback): текст копится до финализации.
     * @param text Текст для доставки
     */
    async #deliver(text: string): Promise<void> {
        if (this.#postedRef) {
            const outcome: IPlatformOperationOutcome = {};
            const updated = await this.#outbound.editMessage(this.#postedRef, text, outcome);
            this.#lastEffectAt = Date.now();
            if (updated) {
                this.#sentText = text;
                this.#resetFailure();
            } else {
                this.#recordFailure(outcome.error ?? undefined);
            }
            // Отказ правки: sentText прежний — следующий эффект уйдёт с полным текстом.
            return;
        }
        if (!this.#canEdit()) {
            return;
        }
        this.#stopTyping();
        const outcome: ISendToOutcome = { failed: false };
        const ref = await this.#outbound.sendToWithOutcome(this.#destination, text, outcome);
        this.#lastEffectAt = Date.now();
        if (outcome.failed) {
            this.#recordFailure();
            return;
        }
        this.#postedRef = ref;
        this.#sentText = text;
        this.#resetFailure();
        // `null` без отказа — платформа доставила сообщение, но не вернула ID:
        // повторять пост как ошибку нельзя (иначе дубль на каждом обновлении).
    }

    /**
     * Доставляет финальный текст: при известном лимите делит его на части.
     * Первая часть — правка уже отправленного сообщения или первый пост,
     * остальные уходят следом отдельными сообщениями.
     * @param text Финальный текст
     * @param limit Предел платформы (0 — разбиение недоступно)
     * @throws {BotPlatformError} Платформа отказала в финальной правке или
     *   отправке части длинного ответа
     */
    async #deliverFinal(text: string, limit: number): Promise<void> {
        const chunks = limit > 0 ? splitMessageText(text, limit) : [text];
        if (chunks.length === 1) {
            await this.#deliverSingleFinal(text);
            return;
        }
        const [first, ...tail] = chunks as [string, ...string[]];
        if (!this.#postedRef) {
            this.#stopTyping();
            const outcome: ISendToOutcome = { failed: false };
            const ref = await this.#outbound.sendToWithOutcome(this.#destination, first, outcome);
            this.#lastEffectAt = Date.now();
            this.#postedRef = ref;
            if (outcome.failed) {
                throw this.#finalFailure(null, 'sendTo');
            }
        } else if (first !== this.#sentText) {
            const outcome: IPlatformOperationOutcome = {};
            const updated = await this.#outbound.editMessage(this.#postedRef, first, outcome);
            this.#lastEffectAt = Date.now();
            if (!updated) {
                throw this.#finalFailure(outcome.error, 'editMessage');
            }
        }
        for (const chunk of tail) {
            if (this.#aborted) {
                return;
            }
            const outcome: ISendToOutcome = { failed: false };
            await this.#outbound.sendToWithOutcome(this.#destination, chunk, outcome);
            this.#lastEffectAt = Date.now();
            if (outcome.failed) {
                throw this.#finalFailure(null, 'sendTo');
            }
        }
        this.#sentText = text;
        this.#resetFailure();
    }

    /**
     * Доставляет финальный текст одной частью: правкой отправленного сообщения
     * или одним сообщением на платформе без редактирования.
     * @param text Финальный текст
     * @throws {BotPlatformError} Платформа отказала в правке или отправке
     */
    async #deliverSingleFinal(text: string): Promise<void> {
        if (this.#postedRef) {
            const outcome: IPlatformOperationOutcome = {};
            const updated = await this.#outbound.editMessage(this.#postedRef, text, outcome);
            this.#lastEffectAt = Date.now();
            if (!updated) {
                throw this.#finalFailure(outcome.error, 'editMessage');
            }
            this.#sentText = text;
            this.#resetFailure();
            return;
        }
        this.#stopTyping();
        const outcome: ISendToOutcome = { failed: false };
        const ref = await this.#outbound.sendToWithOutcome(this.#destination, text, outcome);
        this.#lastEffectAt = Date.now();
        this.#postedRef = ref;
        if (outcome.failed) {
            throw this.#finalFailure(null, 'sendTo');
        }
        if (ref) {
            this.#sentText = text;
            this.#resetFailure();
        }
        // `null` без отказа — платформа доставила сообщение, но не вернула ID.
    }

    /**
     * Ошибка финальной доставки: типизированная ошибка адаптера, если он её
     * сообщил, иначе общая ошибка с платформой и операцией.
     * @param error Ошибка из `IPlatformOperationOutcome`
     * @param action Операция, которая не удалась
     * @returns Ошибка для вызывающего кода
     */
    #finalFailure(error: BotPlatformError | null | undefined, action: string): BotPlatformError {
        if (error instanceof BotPlatformError) {
            return error;
        }
        return new BotPlatformError(
            `Bot.streaming(): не удалось доставить финальный текст (${action}).`,
            {
                kind: 'unknown',
                platform: this.#destination.platform,
                action,
            },
        );
    }

    /**
     * Безопасный предел текста платформы для разбиения.
     * @returns Лимит в символах или `0`, если адаптер его не сообщает
     */
    #textLimit(): number {
        const adapter = this.#appContext.platforms?.[this.#destination.platform];
        const limit = adapter?.getMessageTextLimit?.();
        return typeof limit === 'number' && Number.isFinite(limit) && limit >= 2
            ? Math.floor(limit)
            : 0;
    }

    /**
     * Учитывает отказ доставки: следующая фоновая попытка ждёт экспоненциальную
     * паузу. Если адаптер сообщил `retryAfterMs`, она не меньше его требования.
     * @param error Ошибка доставки, если она была брошена
     */
    #recordFailure(error?: unknown): void {
        this.#failureCount += 1;
        const base =
            this.#updateIntervalMs > 0 ? this.#updateIntervalMs : DEFAULT_FAILURE_BACKOFF_MS;
        const exponent = Math.min(this.#failureCount - 1, 16);
        const backoff = Math.min(MAX_FAILURE_BACKOFF_MS, base * 2 ** exponent);
        const hint = error instanceof BotPlatformError ? error.retryAfterMs : null;
        const delay = hint !== null && Number.isFinite(hint) && hint > backoff ? hint : backoff;
        this.#nextAttemptAt = Date.now() + delay;
    }

    /** Сбрасывает серию неудач после успешной доставки. */
    #resetFailure(): void {
        this.#failureCount = 0;
        this.#nextAttemptAt = 0;
    }

    /** Умеет ли платформа редактировать сообщения. */
    #canEdit(): boolean {
        const adapter = this.#appContext.platforms?.[this.#destination.platform];
        return !!adapter && typeof adapter.editMessage === 'function';
    }

    /** Запускает «печатает» до первого поста (или его отрицательного ответа). */
    #startTyping(): void {
        if (!this.#typingEnabled || this.#typingDisabled) {
            return;
        }
        void this.#refreshTyping();
    }

    /** Одна итерация «печатает»: показ и планирование следующего показа. */
    async #refreshTyping(): Promise<void> {
        // Метод вызывается fire-and-forget из таймера: не имеет права reject.
        try {
            if (this.stopped || this.#postedRef || this.#typingDisabled) {
                return;
            }
            const ok = await this.#outbound.typing(this.#destination);
            if (this.stopped || this.#postedRef) {
                return;
            }
            if (!ok) {
                // Capability «печатает» у платформы нет или отказ — не дёргаем API зря.
                this.#typingDisabled = true;
                return;
            }
            if (Date.now() - this.#lastActivityAt > TYPING_IDLE_LIMIT_MS) {
                return;
            }
            this.#scheduleTypingTimer();
        } catch (e) {
            // Индикатор — несущественный эффект: сбой (например, бросивший
            // конструктор контроллера) не должен ронять поток.
            this.#typingDisabled = true;
            this.#appContext.logWarn('Bot.streaming(): индикатор «печатает» не удался.', {
                error: e,
            });
        }
    }

    /** Планирует следующий показ «печатает»; таймер unref — не держит процесс. */
    #scheduleTypingTimer(): void {
        if (this.#typingTimer !== null) {
            return;
        }
        this.#typingTimer = setTimeout((): void => {
            this.#typingTimer = null;
            void this.#refreshTyping();
        }, TYPING_REFRESH_MS);
        // Поток живёт в обработчике запроса: процесс держит не таймер, а запрос.
        this.#typingTimer.unref();
    }

    /** Гасит индикатор «печатает». */
    #stopTyping(): void {
        if (this.#typingTimer !== null) {
            clearTimeout(this.#typingTimer);
            this.#typingTimer = null;
        }
    }

    /** Помечает поток отменённым. */
    #cancel(): void {
        this.#aborted = true;
        this.#stopTyping();
    }

    /** Снимает таймеры и слушатель сигнала: они могут пережить сам поток. */
    #cleanup(): void {
        this.#turnController = undefined;
        this.#stopTyping();
        if (this.#deferredTimer !== null) {
            clearTimeout(this.#deferredTimer);
            this.#deferredTimer = null;
        }
        this.#signal?.removeEventListener('abort', this.#onAbort);
    }
}
