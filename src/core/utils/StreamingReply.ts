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
import type { IMessageDestination, IMessageRef } from '../interfaces/IBot';
import type { BotController } from '../../controller/BotController';
import type { OutboundSender } from './outbound';

/** Интервал обновления по умолчанию, мс: Telegram ограничивает частоту правок (~1/с на чат). */
const DEFAULT_UPDATE_INTERVAL_MS = 2000;

/** Период обновления индикатора «печатает», мс: действие Telegram живёт ~5 с. */
const TYPING_REFRESH_MS = 4000;

/**
 * Сколько мс после последнего append ещё обновляется «печатает». Без предела
 * брошенный поток (владелец не вызвал finish/stop) обновлял бы индикатор вечно.
 */
const TYPING_IDLE_LIMIT_MS = 60_000;

/** Опции {@link StreamingReply} (`Bot.streaming`). */
export interface IStreamingReplyOptions {
    /**
     * Как часто платформе разрешено видеть изменения, мс: промежуточные правки
     * реже этого интервала не выполняются, финальный текст уходит всегда.
     * @defaultValue 2000
     */
    updateIntervalMs?: number;
    /**
     * Показывать «печатает», пока первое сообщение не отправлено: работает, если
     * у адаптера платформы есть capability `sendTyping` (Telegram, VK).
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
 * Вызовы `append`/`update` синхронны и не бросают: отказ API промежуточной
 * правки пишется в лог, поток продолжается, полный текст уйдёт позже.
 * `finish()` ждёт активных эффектов и выполняет последний; ошибка финальной
 * отправки (в том числе `BotPlatformError`) прилетает вызывающему коду.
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
    /** finish() уже начат: повторный вызов не отправляет вторую копию текста. */
    #finished = false;
    /** Отмена сработала: новые эффекты запрещены. */
    #aborted = false;
    /** Таймер обновления «печатает» (unref, снимается при закрытии). */
    #typingTimer: ReturnType<typeof setTimeout> | null = null;
    /** «Печатает» невозможно у платформы — больше не пробуем. */
    #typingDisabled = false;
    /** Обработчик отмены, снимается при закрытии. */
    readonly #onAbort: () => void;

    constructor(
        outbound: OutboundSender,
        appContext: AppContext,
        destination: IMessageDestination,
        options?: IStreamingReplyOptions,
    );

    /** @internal */
    constructor(
        outbound: OutboundSender,
        appContext: AppContext,
        destination: IMessageDestination,
        options: IStreamingReplyOptions,
        turnController: BotController | undefined,
    );

    constructor(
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
        this.#updateIntervalMs = Math.max(
            0,
            options.updateIntervalMs ?? DEFAULT_UPDATE_INTERVAL_MS,
        );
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
     * без редактирования — одним сообщением). После вызова поток закрыт.
     *
     * Отменённый поток (`stop()` или AbortSignal) новых эффектов не выполняет:
     * возвращается ссылка на то, что платформа уже видит.
     *
     * @returns Ссылка на исходящее сообщение при наличии ID, иначе `null`.
     *   У ответа текущего голосового запроса ссылки нет.
     */
    async finish(): Promise<IMessageRef | null> {
        if (this.#finished) {
            // Идемпотентность: у платформ без идентификатора сообщения (WeChat,
            // Slack) повторный finish не увидел бы доставку и отправил бы текст
            // второй раз.
            return this.#postedRef;
        }
        this.#finished = true;
        try {
            await this.#updating;
        } catch {
            // Промежуточный отказ уже залогирован: finish ждёт лишь завершения.
        }
        this.#closed = true;
        this.#stopTyping();
        if (this.#aborted) {
            this.#cleanup();
            return this.#postedRef;
        }
        if (!this.#buffer || this.#buffer === this.#sentText) {
            // Пустого текста на платформе быть не должно: пост пустого сообщения
            // платформа отклонила бы как ошибку API.
            this.#cleanup();
            return this.#postedRef;
        }
        try {
            if (this.#turnController) {
                this.#turnController.text = this.#buffer;
            } else {
                await this.#deliver(this.#buffer, true);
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
        const sinceLast = Date.now() - this.#lastEffectAt;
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
     * Доставляет текст платформе: первым эффектом — пост, дальше — правка.
     * На платформе без редактирования промежуточные вызовы не отправляют ничего
     * (buffered fallback): текст копится до финализации.
     * @param text Текст для доставки
     * @param isFinal Финализация (finish): на платформе без правки текст уходит
     *   одним сообщением
     */
    async #deliver(text: string, isFinal = false): Promise<void> {
        if (this.#postedRef) {
            const updated = await this.#outbound.editMessage(this.#postedRef, text);
            this.#lastEffectAt = Date.now();
            if (updated) {
                this.#sentText = text;
            }
            // Отказ правки: sentText прежний — следующий эффект уйдёт с полным текстом.
            return;
        }
        if (!this.#canEdit() && !isFinal) {
            return;
        }
        this.#stopTyping();
        this.#postedRef = await this.#outbound.sendTo(this.#destination, text);
        this.#lastEffectAt = Date.now();
        if (this.#postedRef) {
            this.#sentText = text;
        }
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
