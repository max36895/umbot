/**
 * Контракты LLM-коннектора `extPlugins/llm`.
 *
 * Ядро и пакет не зависят от AI SDK: провайдер — тонкий адаптер к OpenAI,
 * Anthropic, YandexGPT или локальной модели. Коннектор собирает контекст из
 * переданной истории, ведёт бюджет времени/итераций, отмену и повторы.
 * Повтор инструмента с теми же аргументами кэшируется только в пределах
 * одного reply; идемпотентность побочного эффекта обеспечивает сам инструмент.
 *
 * @module extPlugins/llm/types
 * @group Дополнительные плагины
 */
import type { BotController } from '../../controller';
import type { IPluginFn } from '../../core/interfaces/IBot';
import type { IMessageHistory } from '../messageHistory/types';

/**
 * Роль сообщения в контексте модели.
 * @group Дополнительные плагины
 */
export type TLlmRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * Сообщение контекста модели.
 * @group Дополнительные плагины
 */
export interface ILlmMessage {
    /** Роль автора. */
    readonly role: TLlmRole;
    /** Текст сообщения; у assistant с tool calls может быть пустым. */
    readonly content: string;
    /** Имя инструмента для `role: 'tool'`. */
    readonly name?: string;
    /** Идентификатор tool call, на который отвечает сообщение. */
    readonly toolCallId?: string;
    /** Tool calls ассистента — провайдер маппит в свой формат. */
    readonly toolCalls?: readonly ILlmToolCall[];
}

/**
 * Запрос модели к инструменту.
 * @group Дополнительные плагины
 */
export interface ILlmToolCall {
    /** Идентификатор вызова (уникален в ответе модели). */
    readonly id: string;
    /** Имя инструмента. */
    readonly name: string;
    /** Аргументы; провайдер отдаёт разобранный JSON или строку. */
    readonly arguments: unknown;
}

/**
 * Расход токенов, если провайдер его сообщает.
 * @group Дополнительные плагины
 */
export interface ILlmUsage {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
}

/**
 * Ответ модели.
 * @group Дополнительные плагины
 */
export interface ILlmResponse {
    /** Текст ответа; пустая строка, если модель только запросила инструменты. */
    readonly text: string;
    /** Запрошенные инструменты. */
    readonly toolCalls?: readonly ILlmToolCall[];
    /** Расход токенов. */
    readonly usage?: ILlmUsage;
    /** Причина остановки в терминах провайдера. */
    readonly finishReason?: string;
    /** Исходный ответ провайдера для отладки/логов приложения. */
    readonly raw?: unknown;
}

/**
 * Описание инструмента для модели.
 * @group Дополнительные плагины
 */
export interface ILlmToolDefinition {
    /** Имя, по которому модель вызывает инструмент. */
    readonly name: string;
    /** Описание назначения. */
    readonly description?: string;
    /** JSON Schema аргументов (передаётся провайдеру как есть). */
    readonly parameters?: Readonly<Record<string, unknown>>;
}

/**
 * Запрос к провайдеру.
 * @group Дополнительные плагины
 */
export interface ILlmRequest {
    /** Контекст модели. */
    readonly messages: readonly ILlmMessage[];
    /** Доступные инструменты. */
    readonly tools?: readonly ILlmToolDefinition[];
    /** Лимит выходных токенов, если провайдер его поддерживает. */
    readonly maxOutputTokens?: number;
    /** Отмена по общему дедлайну `reply`; провайдер обязан передать в HTTP-клиент. */
    readonly signal: AbortSignal;
}

/**
 * Провайдер модели: единственный обязательный адаптер.
 *
 * @example
 * ```ts
 * import { BotPlatformError } from 'umbot';
 * import type { ILlmProvider } from 'umbot/extPlugins';
 *
 * function createProvider(url: string): ILlmProvider {
 *     return {
 *         async complete({ messages, signal }) {
 *             const res = await fetch(url, {
 *                 method: 'POST',
 *                 headers: { 'content-type': 'application/json' },
 *                 signal,
 *                 body: JSON.stringify({ messages }),
 *             });
 *             if (!res.ok) {
 *                 // 429 и 5xx коннектор повторит, 4xx — нет.
 *                 throw new BotPlatformError('LLM-сервис отклонил запрос.', {
 *                     kind: res.status === 429 ? 'rate_limit' : res.status >= 500 ? 'server' : 'bad_request',
 *                     nativeCode: res.status,
 *                 });
 *             }
 *             const data = (await res.json()) as { text?: string };
 *             return { text: data.text ?? '' };
 *         },
 *     };
 * }
 * ```
 *
 * @group Дополнительные плагины
 */
export interface ILlmProvider {
    /** Выполняет один запрос к модели. */
    complete(request: ILlmRequest): Promise<ILlmResponse>;
}

/**
 * Контекст выполнения инструмента.
 * @group Дополнительные плагины
 */
export interface ILlmToolContext {
    /** Отмена по дедлайну `reply`; передавайте в HTTP-клиент. */
    readonly signal: AbortSignal;
}

/**
 * Инструмент модели. Побочный эффект выполняет `execute`, текст модели его не
 * подменяет; результат уходит обратно модели как tool-сообщение.
 * @group Дополнительные плагины
 */
export interface ILlmTool extends ILlmToolDefinition {
    /**
     * Выполняет инструмент.
     * @param args Аргументы от модели
     * @param controller Контроллер текущего запроса
     * @param context Сигнал отмены
     * @returns Результат: строка или JSON-сериализуемое значение
     */
    execute(
        args: unknown,
        controller: BotController,
        context: ILlmToolContext,
    ): unknown | Promise<unknown>;
}

/**
 * Категория ошибки коннектора.
 * @group Дополнительные плагины
 */
export type TLlmErrorKind =
    | 'timeout'
    | 'aborted'
    | 'rate_limit'
    | 'provider'
    | 'invalid_response'
    | 'budget'
    | 'tool'
    | 'input';

/**
 * Ошибка коннектора: категория в `kind`, нативная причина — в `cause`.
 *
 * @example
 * ```ts
 * try {
 *     ctx.text = await llm.reply(ctx);
 * } catch (error) {
 *     if (error instanceof LlmError && (error.kind === 'timeout' || error.kind === 'rate_limit')) {
 *         ctx.text = 'Сервис перегружен, попробуйте позже.';
 *     } else {
 *         throw error;
 *     }
 * }
 * ```
 *
 * @group Дополнительные плагины
 */
export class LlmError extends Error {
    /** Категория ошибки. */
    readonly kind: TLlmErrorKind;
    /** Имеет ли смысл повтор. */
    readonly retryable: boolean;
    /** Пауза до повтора от провайдера, мс. */
    readonly retryAfterMs: number | null;

    /**
     * @param message Текст ошибки
     * @param options Категория и исходная причина
     */
    constructor(
        message: string,
        options: {
            readonly kind: TLlmErrorKind;
            readonly retryable?: boolean;
            readonly retryAfterMs?: number;
            readonly cause?: unknown;
        },
    ) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'LlmError';
        this.kind = options.kind;
        this.retryable = options.retryable === true;
        this.retryAfterMs = typeof options.retryAfterMs === 'number' ? options.retryAfterMs : null;
    }
}

/**
 * Бюджет токенов LLM-коннектора для `reply()`.
 *
 * Токены берутся из `ILlmResponse.usage` (`inputTokens + outputTokens`); если провайдер
 * `usage` не вернул, используется приблизительная оценка `Math.ceil(длина / 4)` по
 * сериализованным сообщениям, описаниям инструментов и ответу. Бюджет на разговор
 * хранится в памяти коннектора (LRU-хранилище на 10 000 разговоров с TTL 24 часа),
 * не разделяется между процессами и сбрасывается при перезапуске.
 *
 * @example
 * ```ts
 * const llm = createLlmConnector({
 *     provider,
 *     history,
 *     budget: { maxTokensPerTurn: 4000, maxTokensPerConversation: 20000 },
 * });
 * ```
 *
 * @group Дополнительные плагины
 */
export interface ILlmBudgetOptions {
    /** Максимум токенов (input+output) за один reply; undefined/0 — без лимита. */
    readonly maxTokensPerTurn?: number;
    /** Максимум токенов на разговор между reply; undefined/0 — без лимита. */
    readonly maxTokensPerConversation?: number;
}

/**
 * Политика повторов запросов провайдера.
 * @group Дополнительные плагины
 */
export interface ILlmRetryOptions {
    /** Всего попыток, включая первую; по умолчанию 2. */
    readonly attempts?: number;
    /**
     * Базовая пауза перед повтором, мс; по умолчанию 500. Значения меньше 1 и
     * некорректные заменяются значением по умолчанию, значения больше предела
     * таймера Node (2^31−1 мс) ограничиваются этим пределом.
     */
    readonly baseDelayMs?: number;
    /**
     * Потолок паузы, мс; по умолчанию 8000. Значения меньше 1 и некорректные
     * заменяются значением по умолчанию, значения больше предела таймера Node
     * (2^31−1 мс) ограничиваются этим пределом.
     */
    readonly maxDelayMs?: number;
}

/**
 * Настройки `createLlmConnector`.
 * @group Дополнительные плагины
 */
export interface ILlmConnectorOptions {
    /** Провайдер модели. */
    readonly provider: ILlmProvider;
    /** История сообщений (`createMessageHistory`); без неё контекст строится из текущего ввода. */
    readonly history?: IMessageHistory;
    /**
     * Сколько последних записей истории запрашивать; по умолчанию 20.
     * Tool-записи и записи с пустым текстом в контекст не попадают, поэтому
     * сообщений у модели может быть меньше. Если срез начинается с середины
     * реплики, её неполная часть отбрасывается: реплики контекста начинаются с user.
     * `0` и некорректные значения дают 20.
     */
    readonly historyLimit?: number;
    /**
     * Мягкий предел суммы `content` сообщений; по умолчанию 12000.
     * Удаляются самые старые реплики пользователя целиком; system и последний
     * ввод сохраняются, поэтому контекст может оказаться длиннее лимита.
     */
    readonly maxHistoryChars?: number;
    /** Системная инструкция или функция от контроллера. */
    readonly system?: string | ((controller: BotController) => string);
    /** Инструменты модели. */
    readonly tools?: readonly ILlmTool[];
    /** Максимум итераций «модель → инструменты → модель»; по умолчанию 4. */
    readonly maxIterations?: number;
    /** Максимум tool-вызовов за один reply; по умолчанию 8. */
    readonly maxToolCalls?: number;
    /**
     * Общий дедлайн `reply` и `complete`, мс; по умолчанию 30000.
     * `0` или `Infinity` снимают дедлайн: зависший провайдер держит запрос, пока его
     * не оборвёт платформа. Отрицательное и `NaN` дают 30000, положительная дробь
     * округляется вниз до целого ≥ 1, значение больше предела таймера Node
     * (2^31−1 мс) ограничивается этим пределом.
     */
    readonly timeoutMs?: number;
    /** Лимит выходных токенов, передаётся провайдеру. */
    readonly maxOutputTokens?: number;
    /** Максимум символов результата инструмента; по умолчанию 8000. */
    readonly maxToolResultChars?: number;
    /**
     * Ошибка `execute`: вернуть модели (`result`) или прервать `reply` (`throw`);
     * по умолчанию `result`. Неизвестное имя инструмента всегда возвращается модели
     * ошибкой, а отмена по дедлайну прерывает `reply` при любой настройке.
     */
    readonly toolError?: 'result' | 'throw';
    /** Повторы запросов провайдера при rate limit/сетевых сбоях. */
    readonly retry?: ILlmRetryOptions;
    /** Показывать «печатает», пока модель отвечает; по умолчанию `true`. */
    readonly typing?: boolean;
    /**
     * Интервал обновления «печатает» в мс; по умолчанию 4000, минимум 1000.
     * Значения меньше 1000 и некорректные дают 4000; значения больше предела
     * таймера Node (2^31−1 мс) ограничиваются этим пределом.
     */
    readonly typingIntervalMs?: number;
    /**
     * Записывать tool-сообщения в историю; по умолчанию `false`.
     * Запись ждётся в общем дедлайне `timeoutMs`: если `IMessageHistory.append`
     * не уложится в него или отклонит промис, `reply` завершится ошибкой,
     * хотя текст модели уже получен.
     */
    readonly recordToolMessages?: boolean;
    /**
     * Гейт до вызова модели: вызывается в начале `reply()`, до чтения истории, проверки
     * бюджета и запроса к провайдеру. `true`/`null`/`undefined` — продолжить; непустая
     * строка — вернуть её как ответ без провайдера и без записи в историю коннектором;
     * `false` — отказ (`LlmError` kind `'input'`). Исключение или отклонение промиса
     * превращается в `LlmError` kind `'input'` с `cause`. `complete()` гейт не вызывает.
     *
     * @example
     * ```ts
     * const llm = createLlmConnector({
     *     provider,
     *     preLlmGuard: async (ctx) => {
     *         if (!ctx.userData.agreed) return 'Сначала подтвердите согласие.';
     *         return true;
     *     },
     * });
     * ```
     */
    readonly preLlmGuard?: (
        controller: BotController,
    ) => boolean | string | null | undefined | Promise<boolean | string | null | undefined>;
    /**
     * Разрешённые имена инструментов: статический список или функция от контроллера.
     * Определения в провайдер уходят только для разрешённых инструментов; вызов
     * запрещённого моделью не выполняет `execute` и возвращает модели tool-ошибку
     * `{"error": ...}`. Имена, которых нет в `tools`, игнорируются. Исключение
     * резолвера превращается в `LlmError` kind `'tool'` с `cause`. Без опции доступны
     * все `tools`. `complete()` опцию не использует.
     *
     * @example
     * ```ts
     * const llm = createLlmConnector({
     *     provider,
     *     tools: [lookupOrder, refundOrder],
     *     // Роль читается из данных пользователя, а не из текста запроса.
     *     toolsAllow: (ctx) => (ctx.userData.role === 'admin' ? ['refundOrder'] : ['lookupOrder']),
     * });
     * ```
     */
    readonly toolsAllow?:
        | readonly string[]
        | ((controller: BotController) => readonly string[] | Promise<readonly string[]>);
    /**
     * Бюджет токенов для `reply()`: на один ход и на разговор. `complete()` его не
     * проверяет и не накапливает. `0` или `undefined` — без лимита; отрицательные,
     * `NaN`, не число или не объект отключают лимит с одним предупреждением в лог.
     */
    readonly budget?: ILlmBudgetOptions;
}

/**
 * Опции низкоуровневого `complete`.
 * @group Дополнительные плагины
 */
export interface ILlmCompleteOptions {
    /** Внешний сигнал отмены. */
    readonly signal?: AbortSignal;
    /** Лимит выходных токенов. */
    readonly maxOutputTokens?: number;
}

/**
 * LLM-коннектор: плагин и вызовы модели.
 * @group Дополнительные плагины
 */
export interface ILlmConnector {
    /** Плагин для `bot.use()`; включает «печатает» и больше ничего не меняет. */
    readonly plugin: IPluginFn;
    /**
     * Один агентский reply: контекст из истории, tool-цикл, бюджет и возврат текста.
     * @param controller Контроллер текущего запроса
     * @param input Ввод пользователя; по умолчанию `originalUserCommand`/`userCommand`
     * @param options Внешняя отмена
     * @returns Текст финального ответа модели (или текст `preLlmGuard`)
     * @throws {@link LlmError} Ошибка коннектора (input/timeout/aborted/rate_limit/provider/invalid_response/budget/tool);
     *   превышение бюджета токенов — `budget`
     * @throws Ошибка `IMessageHistory` без обёртки, если `latest`/`append` отклонили промис
     *   или плагин истории не подключён через `bot.use(history.plugin)`
     */
    reply(
        controller: BotController,
        input?: string,
        options?: { readonly signal?: AbortSignal },
    ): Promise<string>;
    /**
     * Низкоуровневый запрос без истории/tools, без `preLlmGuard`, `toolsAllow` и бюджета
     * токенов (у него нет контроллера).
     * @param messages Контекст
     * @param options Отмена и лимит токенов
     * @returns Ответ модели
     */
    complete(
        messages: readonly ILlmMessage[],
        options?: ILlmCompleteOptions,
    ): Promise<ILlmResponse>;
}
