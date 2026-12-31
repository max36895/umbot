/**
 * Готовый LLM-коннектор: контекст из истории, tool-цикл, бюджет, отмена и
 * повторы запросов провайдера. Без зависимости от AI SDK — провайдер
 * реализует один метод `complete`.
 *
 * @module extPlugins/llm
 * @group Дополнительные плагины
 */
import type { Bot } from '../../core/Bot';
import type { AppContext } from '../../core/AppContext';
import type { BotController } from '../../controller';
import type { IPluginFn } from '../../core/interfaces/IBot';
import { BotPlatformError } from '../../core/utils/errors';
import { MemorySessionStorage } from '../../core/utils/MemorySessionStorage';
import { MAX_TIMER_MS, clampTimerMs } from '../../core/utils/promise';
import { formatSessionKey } from '../../core/utils/sessionKey';
import { createPlugin } from '../../core/plugin';
import type { IMessageHistory } from '../messageHistory/types';
import {
    LlmError,
    type ILlmCompleteOptions,
    type ILlmConnector,
    type ILlmConnectorOptions,
    type ILlmMessage,
    type ILlmRequest,
    type ILlmResponse,
    type ILlmTool,
    type ILlmToolCall,
    type ILlmToolDefinition,
} from './types';

/** Значения по умолчанию. */
const DEFAULT_HISTORY_LIMIT = 20;
const DEFAULT_MAX_HISTORY_CHARS = 12_000;
const DEFAULT_MAX_ITERATIONS = 4;
const DEFAULT_MAX_TOOL_CALLS = 8;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOOL_RESULT_CHARS = 8000;
const DEFAULT_RETRY_ATTEMPTS = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_RETRY_MAX_DELAY_MS = 8000;
const DEFAULT_TYPING_INTERVAL_MS = 4000;
const BUDGET_MAX_CONVERSATIONS = 10_000;
const BUDGET_CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000;

/** Нормализованные настройки коннектора. */
interface IResolvedLlmOptions {
    readonly provider: ILlmConnectorOptions['provider'];
    readonly history: IMessageHistory | null;
    readonly historyLimit: number;
    readonly maxHistoryChars: number;
    readonly system: string | ((controller: BotController) => string) | undefined;
    readonly tools: readonly ILlmTool[];
    readonly maxIterations: number;
    readonly maxToolCalls: number;
    readonly timeoutMs: number;
    readonly maxOutputTokens: number | undefined;
    readonly maxToolResultChars: number;
    readonly toolError: 'result' | 'throw';
    readonly retryAttempts: number;
    readonly retryBaseDelayMs: number;
    readonly retryMaxDelayMs: number;
    readonly typing: boolean;
    readonly typingIntervalMs: number;
    readonly recordToolMessages: boolean;
    readonly preLlmGuard: ILlmConnectorOptions['preLlmGuard'];
    readonly toolsAllow: ILlmConnectorOptions['toolsAllow'];
    readonly maxTokensPerTurn: number | null;
    readonly maxTokensPerConversation: number | null;
    readonly budgetWarning: string | null;
}

/** Дедлайн одного reply. */
interface IDeadline {
    readonly signal: AbortSignal;
    readonly deadlineAt: number;
    /** Истёк ли именно таймаут (а не внешняя отмена). */
    isTimedOut(): boolean;
    dispose(): void;
}

/** Информация о retryable-ошибке провайдера. */
interface IRetryInfo {
    readonly retryable: boolean;
    readonly retryAfterMs: number | null;
}

/**
 * Приводит значение к объекту без `any`.
 * @param value Значение
 * @returns Объект или `null`
 */
function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

/**
 * Читает строку из runtime-значения.
 * @param value Значение
 * @returns Строка или `null`
 */
function asString(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

/**
 * Сообщение ошибки без утечки объекта в текст.
 * @param error Ошибка
 * @returns Текст
 */
function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Предел глубины аргументов инструмента для ключа memo. */
const STABLE_STRINGIFY_MAX_DEPTH = 32;

/**
 * Стабильная JSON-сериализация аргументов инструмента: ключи сортируются,
 * одинаковые аргументы дают одинаковый ключ memo.
 * @param value Аргументы
 * @returns JSON-строка либо `null`, если аргументы не сериализуются (цикл, глубина, BigInt)
 */
function stableStringify(value: unknown): string | null {
    const seen = new WeakSet<object>();
    const normalize = (item: unknown, depth: number): unknown => {
        if (depth > STABLE_STRINGIFY_MAX_DEPTH) {
            throw new RangeError('Слишком большая вложенность аргументов');
        }
        if (Array.isArray(item)) {
            if (seen.has(item)) {
                throw new TypeError('Циклические аргументы');
            }
            seen.add(item);
            try {
                return item.map((entry) => normalize(entry, depth + 1));
            } finally {
                seen.delete(item);
            }
        }
        const record = asRecord(item);
        if (!record) {
            return item;
        }
        if (seen.has(record)) {
            throw new TypeError('Циклические аргументы');
        }
        seen.add(record);
        try {
            const normalized: Record<string, unknown> = {};
            for (const key of Object.keys(record).sort()) {
                const value = normalize(record[key], depth + 1);
                if (key === '__proto__') {
                    Object.defineProperty(normalized, key, { value, enumerable: true });
                } else {
                    normalized[key] = value;
                }
            }
            return normalized;
        } finally {
            seen.delete(record);
        }
    };
    try {
        return JSON.stringify(normalize(value, 0)) ?? '';
    } catch {
        return null;
    }
}

/**
 * Предел глубины обхода результата инструмента: защита от стека на
 * самореферентных структурах, которые не ловятся WeakSet (например, Proxy).
 */
const TOOL_RESULT_MAX_DEPTH = 12;

/**
 * Состояние ограниченной JSON-сериализации: уже собранные части и набранный
 * размер. Context передаётся по ссылке — сборка не аллоцирует подстроки.
 */
interface IJsonWriteContext {
    readonly limit: number;
    readonly parts: string[];
    readonly seen: WeakSet<object>;
    size: number;
}

/**
 * Добавляет текст в результат.
 * @param context Состояние сериализации
 * @param text Очередная часть JSON
 * @returns `true`, если лимит ещё не выбран и обход можно продолжать
 */
function appendJson(context: IJsonWriteContext, text: string): boolean {
    context.parts.push(text);
    context.size += text.length;
    return context.size < context.limit;
}

/**
 * Обрезает строку по границе символа UTF-16, не разрывая суррогатную пару.
 * @param text Исходная строка
 * @param limit Максимальная длина в code unit'ах
 * @returns Строка не длиннее `limit` без одиночного старшего суррогата на конце
 */
function cutUtf16(text: string, limit: number): string {
    if (limit <= 0) {
        return '';
    }
    if (text.length <= limit) {
        return text;
    }
    let end = limit;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
        end--;
    }
    return text.slice(0, end);
}

/**
 * Строка для JSON с обрезкой до оставшегося бюджета. Без обрезки один большой
 * строковый результат занимал бы память целиком до финального `slice`.
 * @param context Состояние сериализации
 * @param text Строка значения или имя ключа
 * @returns JSON-литерал строки
 */
function jsonStringPrefix(context: IJsonWriteContext, text: string): string {
    const budget = Math.max(1, context.limit - context.size);
    return JSON.stringify(cutUtf16(text, budget));
}

/**
 * Записывает массив.
 * @param context Состояние сериализации
 * @param values Элементы массива
 * @param depth Текущая глубина
 * @returns `true`, если массив записан полностью
 */
function writeJsonArray(
    context: IJsonWriteContext,
    values: readonly unknown[],
    depth: number,
): boolean {
    let completed = appendJson(context, '[');
    for (let index = 0; completed && index < values.length; index++) {
        if (index > 0 && !appendJson(context, ',')) {
            completed = false;
            break;
        }
        const element = values[index];
        const value =
            element === undefined || typeof element === 'function' || typeof element === 'symbol'
                ? null
                : element;
        completed = writeJsonValue(context, value, depth + 1);
    }
    if (completed) {
        appendJson(context, ']');
    }
    return completed;
}

/**
 * Записывает объект: значения `undefined`/функции/символы пропускаются, как
 * в `JSON.stringify`.
 * @param context Состояние сериализации
 * @param record Объект
 * @param depth Текущая глубина
 * @returns `true`, если объект записан полностью
 */
function writeJsonObject(
    context: IJsonWriteContext,
    record: Record<string, unknown>,
    depth: number,
): boolean {
    let first = true;
    let completed = appendJson(context, '{');
    for (const key in record) {
        if (!completed) {
            break;
        }
        if (!Object.hasOwn(record, key)) {
            continue;
        }
        const element = record[key];
        if (element === undefined || typeof element === 'function' || typeof element === 'symbol') {
            continue;
        }
        if (!first && !appendJson(context, ',')) {
            completed = false;
            break;
        }
        first = false;
        completed =
            appendJson(context, `${jsonStringPrefix(context, key)}:`) &&
            writeJsonValue(context, element, depth + 1);
    }
    if (completed) {
        appendJson(context, '}');
    }
    return completed;
}

/**
 * Записывает значение любого типа (часть {@link serializeJsonLimited}).
 * @param context Состояние сериализации
 * @param item Значение
 * @param depth Текущая глубина
 * @returns `true`, если значение записано полностью
 */
function writeJsonValue(context: IJsonWriteContext, item: unknown, depth: number): boolean {
    if (item === null) {
        return appendJson(context, 'null');
    }
    switch (typeof item) {
        case 'string':
            return appendJson(context, jsonStringPrefix(context, item));
        case 'number':
            return appendJson(context, Number.isFinite(item) ? String(item) : 'null');
        case 'boolean':
            return appendJson(context, item ? 'true' : 'false');
        case 'bigint':
            throw new TypeError('BigInt is not JSON serializable');
        case 'undefined':
        case 'function':
        case 'symbol':
            // В массиве вызывающий подставляет null, в объекте значение пропускается.
            return true;
        default:
            break;
    }
    if (depth >= TOOL_RESULT_MAX_DEPTH) {
        return appendJson(context, 'null');
    }
    const toJSON = (item as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
        const converted = (toJSON as () => unknown).call(item);
        if (
            converted === undefined ||
            typeof converted === 'function' ||
            typeof converted === 'symbol'
        ) {
            // JSON.stringify пропустил бы такое значение в объекте; здесь оно
            // уже после имени ключа — null сохраняет валидный JSON.
            return appendJson(context, 'null');
        }
        return writeJsonValue(context, converted, depth + 1);
    }
    const record = item as Record<string, unknown>;
    if (context.seen.has(record)) {
        throw new TypeError('Converting circular structure to JSON');
    }
    context.seen.add(record);
    const completed = Array.isArray(record)
        ? writeJsonArray(context, record, depth)
        : writeJsonObject(context, record, depth);
    context.seen.delete(record);
    return completed;
}

/**
 * Сериализует значение в JSON, прекращая работу при достижении лимита.
 *
 * Повторяет поведение `JSON.stringify` в существенном: `toJSON`, пропуск
 * `undefined` в объектах, `null` для них в массивах, исключение на цикле.
 * Чтение значений прекращается, когда исчерпан лимит строки.
 * @param value Значение
 * @param limit Предел символов
 * @returns JSON-текст (может быть оборван на лимите)
 */
function serializeJsonLimited(value: unknown, limit: number): string {
    if (value === undefined) {
        return 'null';
    }
    const context: IJsonWriteContext = {
        limit,
        parts: [],
        seen: new WeakSet<object>(),
        size: 0,
    };
    writeJsonValue(context, value, 0);
    return cutUtf16(context.parts.join(''), limit);
}

/**
 * Информация о повторе из ошибки провайдера.
 * @param error Ошибка
 * @returns Признак повтора и пауза
 */
function retryInfo(error: unknown): IRetryInfo {
    // Нормализованная ошибка коннектора тоже может быть временной: провайдер
    // вправе бросить LlmError({kind:'rate_limit', retryable:true}).
    if (error instanceof LlmError) {
        return { retryable: error.retryable, retryAfterMs: error.retryAfterMs };
    }
    if (error instanceof BotPlatformError) {
        return { retryable: error.retryable, retryAfterMs: error.retryAfterMs };
    }
    const record = asRecord(error);
    return {
        retryable: record?.retryable === true,
        retryAfterMs: typeof record?.retryAfterMs === 'number' ? record.retryAfterMs : null,
    };
}

/**
 * Приводит ошибку провайдера к {@link LlmError}, сохраняя нативную причину.
 * @param error Ошибка
 * @param info Информация о повторе
 * @returns Ошибка коннектора
 */
function toLlmError(error: unknown, info: IRetryInfo): LlmError {
    if (error instanceof LlmError) {
        return error;
    }
    const kind =
        error instanceof BotPlatformError && error.kind === 'rate_limit'
            ? 'rate_limit'
            : 'provider';
    return new LlmError(
        kind === 'rate_limit'
            ? 'LLM-провайдер ограничил частоту запросов.'
            : 'LLM-провайдер вернул ошибку.',
        {
            kind,
            retryable: info.retryable,
            ...(info.retryAfterMs !== null ? { retryAfterMs: info.retryAfterMs } : {}),
            cause: error,
        },
    );
}

/**
 * Приблизительная оценка токенов по сериализованному значению: `Math.ceil(длина / 4)`.
 * Используется, когда провайдер не вернул `usage`.
 * @param value Сообщения, описания инструментов или ответ модели
 * @returns Приблизительное число токенов
 */
function estimateTokens(value: unknown): number {
    let text = '';
    try {
        text = JSON.stringify(value) ?? '';
    } catch {
        // Несериализуемое значение не отправится провайдеру; оценка 0 не раздувает бюджет.
    }
    return Math.ceil(text.length / 4);
}

/**
 * Разбирает лимит токенов: `undefined`/`0` — без лимита, положительное число — лимит,
 * остальное — некорректное значение.
 * @param value Значение опции
 * @returns Лимит или признак некорректности
 */
function parseTokenLimit(value: unknown): { value: number | null; valid: boolean } {
    if (value === undefined || value === 0) {
        return { value: null, valid: true };
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return { value: null, valid: false };
    }
    const limit = Math.floor(value);
    return limit > 0 ? { value: limit, valid: true } : { value: null, valid: false };
}

/**
 * Нормализует `budget` и собирает одно предупреждение о некорректных значениях.
 * @param budget Значение опции `budget`
 * @returns Лимиты и предупреждение для лога
 */
function resolveBudget(budget: unknown): {
    maxTokensPerTurn: number | null;
    maxTokensPerConversation: number | null;
    warning: string | null;
} {
    if (budget === undefined) {
        return { maxTokensPerTurn: null, maxTokensPerConversation: null, warning: null };
    }
    if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
        return {
            maxTokensPerTurn: null,
            maxTokensPerConversation: null,
            warning: 'LLM-коннектор: опция budget должна быть объектом — лимиты токенов отключены.',
        };
    }
    const record = budget as Record<string, unknown>;
    const invalid: string[] = [];
    const turn = parseTokenLimit(record.maxTokensPerTurn);
    if (!turn.valid) {
        invalid.push('budget.maxTokensPerTurn');
    }
    const conversation = parseTokenLimit(record.maxTokensPerConversation);
    if (!conversation.valid) {
        invalid.push('budget.maxTokensPerConversation');
    }
    return {
        maxTokensPerTurn: turn.value,
        maxTokensPerConversation: conversation.value,
        warning: invalid.length
            ? `LLM-коннектор: некорректные значения (${invalid.join(', ')}) — соответствующие лимиты токенов отключены.`
            : null,
    };
}

/**
 * Нормализует `timeoutMs`: 0 и бесконечность — без дедлайна, отрицательное и `NaN` —
 * значение по умолчанию, положительная дробь округляется вниз до целого ≥ 1,
 * слишком большое значение ограничивается пределом таймера Node.
 * @param raw Значение из настроек
 * @returns Таймаут в мс (0 — без дедлайна)
 */
function resolveTimeoutMs(raw: number | undefined): number {
    if (typeof raw !== 'number' || Number.isNaN(raw) || raw < 0) {
        return DEFAULT_TIMEOUT_MS;
    }
    if (raw === 0 || !Number.isFinite(raw)) {
        return 0;
    }
    return clampTimerMs(raw);
}

/**
 * Нормализует настройки.
 * @param options Настройки фабрики
 * @returns Полные настройки
 */
function resolveOptions(options: ILlmConnectorOptions): IResolvedLlmOptions {
    const retry = options.retry ?? {};
    const budget = resolveBudget(options.budget);
    const numberOr = (value: number | undefined, fallback: number, min: number): number =>
        typeof value === 'number' && Number.isFinite(value) && value >= min
            ? Math.floor(value)
            : fallback;
    return {
        provider: options.provider,
        history: options.history ?? null,
        historyLimit: numberOr(options.historyLimit, DEFAULT_HISTORY_LIMIT, 1),
        maxHistoryChars: numberOr(options.maxHistoryChars, DEFAULT_MAX_HISTORY_CHARS, 1),
        system: options.system,
        tools: options.tools ?? [],
        maxIterations: numberOr(options.maxIterations, DEFAULT_MAX_ITERATIONS, 1),
        maxToolCalls: numberOr(options.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 0),
        timeoutMs: resolveTimeoutMs(options.timeoutMs),
        maxOutputTokens: options.maxOutputTokens,
        maxToolResultChars: numberOr(options.maxToolResultChars, DEFAULT_MAX_TOOL_RESULT_CHARS, 1),
        toolError: options.toolError === 'throw' ? 'throw' : 'result',
        retryAttempts: numberOr(retry.attempts, DEFAULT_RETRY_ATTEMPTS, 1),
        retryBaseDelayMs: Math.min(
            numberOr(retry.baseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS, 1),
            MAX_TIMER_MS,
        ),
        retryMaxDelayMs: Math.min(
            numberOr(retry.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS, 1),
            MAX_TIMER_MS,
        ),
        typing: options.typing !== false,
        typingIntervalMs: Math.min(
            numberOr(options.typingIntervalMs, DEFAULT_TYPING_INTERVAL_MS, 1000),
            MAX_TIMER_MS,
        ),
        recordToolMessages: options.recordToolMessages === true,
        preLlmGuard: options.preLlmGuard,
        toolsAllow: options.toolsAllow,
        maxTokensPerTurn: budget.maxTokensPerTurn,
        maxTokensPerConversation: budget.maxTokensPerConversation,
        budgetWarning: budget.warning,
    };
}

/**
 * Реализация {@link ILlmConnector}.
 */
class LlmConnector implements ILlmConnector {
    readonly plugin: IPluginFn;
    readonly #options: IResolvedLlmOptions;
    readonly #budgetConversations = new MemorySessionStorage<number>({
        maxSize: BUDGET_MAX_CONVERSATIONS,
        ttl: BUDGET_CONVERSATION_TTL_MS,
    });
    #bot: Bot | null = null;
    #budgetWarned = false;

    /**
     * @param options Настройки коннектора
     */
    constructor(options: ILlmConnectorOptions) {
        this.#options = resolveOptions(options);
        this.plugin = createPlugin((appContext, bot) => {
            this.#bot = bot;
            this.#warnBudgetOnce(appContext);
        });
    }

    /**
     * Пишет одно предупреждение о некорректных опциях бюджета.
     * @param appContext Контекст приложения
     */
    #warnBudgetOnce(appContext: AppContext): void {
        if (this.#budgetWarned || !this.#options.budgetWarning) {
            return;
        }
        this.#budgetWarned = true;
        appContext.logWarn(this.#options.budgetWarning);
    }

    /**
     * Гейт `preLlmGuard`: выполняется до истории, бюджета и запроса к провайдеру.
     * @param controller Контроллер запроса
     * @param deadline Дедлайн reply
     * @returns Текст готового ответа или `null`, если нужно продолжить
     */
    async #runPreLlmGuard(controller: BotController, deadline: IDeadline): Promise<string | null> {
        this.#throwIfAborted(deadline);
        const guard = this.#options.preLlmGuard;
        if (!guard) {
            return null;
        }
        let result: boolean | string | null | undefined;
        try {
            result = await this.#raceDeadline(
                Promise.resolve().then(() => guard(controller)),
                deadline,
            );
        } catch (error) {
            if (deadline.signal.aborted) {
                throw this.#abortError(deadline);
            }
            throw new LlmError('Гейт preLlmGuard завершился ошибкой.', {
                kind: 'input',
                cause: error,
            });
        }
        if (typeof result === 'string' && result.trim() !== '') {
            return result;
        }
        if (result === false) {
            throw new LlmError('Запрос отклонён гейтом preLlmGuard.', { kind: 'input' });
        }
        return null;
    }

    /**
     * Разрешает имена инструментов из `toolsAllow` (статический список или функция).
     * @param controller Контроллер запроса
     * @param deadline Дедлайн reply
     * @returns Множество имён или `null`, если опция не задана
     */
    async #resolveToolsAllow(
        controller: BotController,
        deadline: IDeadline,
    ): Promise<ReadonlySet<string> | null> {
        const allow = this.#options.toolsAllow;
        if (allow === undefined) {
            return null;
        }
        try {
            let value: unknown;
            if (typeof allow === 'function') {
                this.#throwIfAborted(deadline);
                value = await this.#raceDeadline(
                    Promise.resolve().then(() => allow(controller)),
                    deadline,
                );
            } else {
                value = allow;
            }
            if (!Array.isArray(value)) {
                throw new TypeError('toolsAllow должен быть массивом имён инструментов.');
            }
            const names = new Set<string>();
            for (const name of value) {
                if (typeof name === 'string') {
                    names.add(name);
                }
            }
            return names;
        } catch (error) {
            if (deadline.signal.aborted) {
                throw this.#abortError(deadline);
            }
            throw new LlmError('Не удалось получить разрешённые инструменты toolsAllow.', {
                kind: 'tool',
                cause: error,
            });
        }
    }

    /**
     * Ключ разговора для бюджета: платформа + ключ сессии ядра или `conversationKey`.
     * @param controller Контроллер запроса
     * @returns Ключ или `null`, если разговор не определяется
     */
    #conversationKey(controller: BotController): string | null {
        const custom = controller.appContext?.appConfig?.conversationKey;
        let base: string;
        if (custom) {
            base = custom(controller);
        } else {
            const userId = controller.userId;
            if (userId === null || userId === undefined || userId === '') {
                return null;
            }
            base = formatSessionKey(
                userId,
                controller.chatId,
                controller.threadId,
                !!controller.appContext?.database?.adapter,
            );
        }
        if (!base) {
            return null;
        }
        const platform = controller.appType ?? '';
        // NUL не встречается в идентификаторах и не даёт склеить разные платформы.
        return platform ? platform + '\0' + base : base;
    }

    /**
     * Потраченные токены разговора (с обновлением LRU/TTL).
     * @param key Ключ разговора
     * @returns Сумма токенов
     */
    #conversationSpent(key: string): number {
        return this.#budgetConversations.touch(key) ?? 0;
    }

    /**
     * Учитывает потраченные токены разговора.
     * @param key Ключ разговора
     * @param tokens Токены ответа
     */
    #addConversationTokens(key: string, tokens: number): void {
        if (tokens <= 0) {
            return;
        }
        this.#budgetConversations.set(key, this.#conversationSpent(key) + tokens);
    }

    /**
     * Оценка токенов входа: сообщения и описания инструментов.
     * @param messages Сообщения запроса
     * @param tools Описания инструментов
     * @returns Приблизительное число токенов
     */
    #estimateInput(messages: readonly ILlmMessage[], tools: readonly ILlmToolDefinition[]): number {
        return estimateTokens({
            messages,
            ...(tools.length > 0 ? { tools } : {}),
        });
    }

    /**
     * Токены шага: из `usage` провайдера, а недостающие стороны — оценкой.
     * @param response Ответ модели
     * @param estimatedInput Оценка токенов входа запроса
     * @returns Число токенов (вход + выход)
     */
    #tokensForResponse(response: ILlmResponse, estimatedInput: number): number {
        const usage = asRecord(response.usage);
        const input = usage?.inputTokens;
        const output = usage?.outputTokens;
        const inputTokens =
            typeof input === 'number' && Number.isFinite(input) && input >= 0
                ? Math.ceil(input)
                : null;
        const outputTokens =
            typeof output === 'number' && Number.isFinite(output) && output >= 0
                ? Math.ceil(output)
                : null;
        const estimateOutput = (): number =>
            estimateTokens({
                text: response.text,
                ...(response.toolCalls ? { toolCalls: response.toolCalls } : {}),
            });
        if (
            (inputTokens !== null && inputTokens > 0) ||
            (outputTokens !== null && outputTokens > 0)
        ) {
            return (inputTokens ?? estimatedInput) + (outputTokens ?? estimateOutput());
        }
        return estimatedInput + estimateOutput();
    }

    /**
     * Проверяет бюджет до вызова провайдера.
     * @param turnTokens Потрачено токенов за ход
     * @param conversationKey Ключ разговора
     * @param estimatedInput Оценка токенов входа запроса
     * @throws LlmError kind `'budget'`, если лимит исчерпан или вход не помещается
     */
    #assertBudget(
        turnTokens: number,
        conversationKey: string | null,
        estimatedInput: number,
    ): void {
        const turnLimit = this.#options.maxTokensPerTurn;
        const conversationLimit = this.#options.maxTokensPerConversation;
        const trackConversation = conversationLimit !== null && conversationKey !== null;
        if (turnLimit === null && !trackConversation) {
            return;
        }
        if (turnLimit !== null) {
            if (turnTokens >= turnLimit) {
                throw new LlmError('Превышен бюджет токенов на ход (maxTokensPerTurn).', {
                    kind: 'budget',
                });
            }
            if (turnTokens + estimatedInput > turnLimit) {
                throw new LlmError(
                    'Бюджет токенов на ход не позволяет выполнить запрос к модели (maxTokensPerTurn).',
                    { kind: 'budget' },
                );
            }
        }
        if (trackConversation) {
            const spent = this.#conversationSpent(conversationKey);
            if (spent >= conversationLimit) {
                throw new LlmError(
                    'Превышен бюджет токенов разговора (maxTokensPerConversation).',
                    { kind: 'budget' },
                );
            }
            if (spent + estimatedInput > conversationLimit) {
                throw new LlmError(
                    'Бюджет токенов разговора не позволяет выполнить запрос к модели (maxTokensPerConversation).',
                    { kind: 'budget' },
                );
            }
        }
    }

    /**
     * Проверяет, что лимит исчерпан после ответа с tool calls: инструменты ещё не выполнялись.
     * @param turnTokens Потрачено токенов за ход
     * @param conversationKey Ключ разговора
     * @throws LlmError kind `'budget'`
     */
    #assertBudgetExhausted(turnTokens: number, conversationKey: string | null): void {
        const turnLimit = this.#options.maxTokensPerTurn;
        const conversationLimit = this.#options.maxTokensPerConversation;
        if (turnLimit === null && (conversationLimit === null || conversationKey === null)) {
            return;
        }
        if (turnLimit !== null && turnTokens >= turnLimit) {
            throw new LlmError('Превышен бюджет токенов на ход (maxTokensPerTurn).', {
                kind: 'budget',
            });
        }
        if (
            conversationLimit !== null &&
            conversationKey !== null &&
            this.#conversationSpent(conversationKey) >= conversationLimit
        ) {
            throw new LlmError('Превышен бюджет токенов разговора (maxTokensPerConversation).', {
                kind: 'budget',
            });
        }
    }

    /**
     * Создаёт общий дедлайн reply.
     * @param external Внешний сигнал отмены
     * @returns Сигнал, время дедлайна и освобождение таймера
     */
    #createDeadline(external?: AbortSignal): IDeadline {
        const controller = new AbortController();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeoutMs = this.#options.timeoutMs;
        const deadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
        if (timeoutMs > 0) {
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeoutMs);
            // Без unref(): таймер — единственная причина, по которой ожидается
            // reply()/complete() в скрипте без других активных handles.
        }
        let onExternal: (() => void) | null = null;
        if (external) {
            onExternal = (): void => controller.abort();
            if (external.aborted) {
                controller.abort();
            } else {
                external.addEventListener('abort', onExternal, { once: true });
            }
        }
        return {
            signal: controller.signal,
            deadlineAt,
            isTimedOut: (): boolean => timedOut,
            dispose: (): void => {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                if (external && onExternal) {
                    external.removeEventListener('abort', onExternal);
                }
            },
        };
    }

    /**
     * Ошибка отмены по дедлайну или внешнему сигналу.
     * @param deadline Дедлайн
     * @returns Ошибка коннектора
     */
    #abortError(deadline: IDeadline): LlmError {
        return deadline.isTimedOut()
            ? new LlmError('LLM не ответил за отведённое время.', { kind: 'timeout' })
            : new LlmError('LLM-запрос отменён.', { kind: 'aborted' });
    }

    /**
     * Бросает ошибку, если дедлайн уже наступил.
     * @param deadline Дедлайн
     */
    #throwIfAborted(deadline: IDeadline): void {
        if (deadline.signal.aborted) {
            throw this.#abortError(deadline);
        }
    }

    /**
     * Собирает контекст модели: system, история и текущий ввод.
     * @param controller Контроллер запроса
     * @param input Ввод пользователя
     * @param deadline Общий дедлайн reply: чтение истории не должно его превышать
     * @returns Сообщения для провайдера
     */
    async #buildMessages(
        controller: BotController,
        input: string | undefined,
        deadline: IDeadline,
    ): Promise<ILlmMessage[]> {
        const messages: ILlmMessage[] = [];
        const system = this.#options.system;
        if (system) {
            const text = typeof system === 'function' ? system(controller) : system;
            if (text.trim()) {
                messages.push({ role: 'system', content: text });
            }
        }
        const history = this.#options.history;
        if (history) {
            // Медленный store не должен держать reply дольше timeoutMs:
            // ожидание чтения ограничено тем же дедлайном, что и вызов модели.
            const recent = await this.#raceDeadline(
                history.latest(controller, this.#options.historyLimit),
                deadline,
            );
            for (const item of recent) {
                // Tool-сообщения без assistant tool_calls в контексте ломают
                // строгих провайдеров; в истории они остаются для приложения.
                if (item.role === 'tool' || !item.text) {
                    continue;
                }
                messages.push({ role: item.role, content: item.text });
            }
        }
        const current = (
            input ??
            controller.originalUserCommand ??
            controller.userCommand ??
            ''
        ).trim();
        // Пустой текущий ввод — ошибка даже при непустой истории: иначе модель
        // отвечала бы на старый контекст вместо запроса пользователя.
        if (!current) {
            throw new LlmError('Нет ввода пользователя для LLM.', { kind: 'input' });
        }
        this.#appendCurrentInput(messages, controller, current, history);
        if (!messages.some((message) => message.role === 'user')) {
            throw new LlmError('Нет ввода пользователя для LLM.', { kind: 'input' });
        }
        this.#trimHistory(messages);
        return messages;
    }

    /**
     * Добавляет текущий ввод в контекст, если его там ещё нет.
     *
     * Признак `hasCurrentIncoming` точнее сравнения текста: при выключенной
     * записи входящих повторный одинаковый текст — новый ввод, а не дубль.
     * @param messages Сообщения (мутируются)
     * @param controller Контроллер запроса
     * @param current Текущий ввод
     * @param history История запроса
     */
    #appendCurrentInput(
        messages: ILlmMessage[],
        controller: BotController,
        current: string,
        history: IMessageHistory | null,
    ): void {
        const recorded = history?.hasCurrentIncoming?.(controller);
        if (recorded === false) {
            messages.push({ role: 'user', content: current });
            return;
        }
        // Ввод уже в контексте, только если он — последнее сообщение: если после
        // него идёт ответ ассистента, повторный ввод «да» — новый ход, и без
        // добавления модель отвечает на старый диалог.
        const lastMessage = messages[messages.length - 1];
        if (lastMessage?.role === 'user') {
            if (lastMessage.content === current) {
                return;
            }
            // maxTextChars ограничивает хранилище. В контексте восстанавливаем
            // текущий вопрос, сохраняя отдельный явный input приложения.
            if (
                recorded &&
                current.startsWith(lastMessage.content) &&
                current === (controller.originalUserCommand ?? controller.userCommand ?? '').trim()
            ) {
                messages[messages.length - 1] = { role: 'user', content: current };
                return;
            }
        }
        messages.push({ role: 'user', content: current });
    }

    /**
     * Ограничивает контекст по символам, сохраняя system и последний ввод.
     *
     * Срез истории может начинаться с середины реплики (лимит записей или
     * предшествующая обрезка): реплики контекста провайдера обязаны начинаться
     * с user, иначе строгие API отклоняют запрос. Поэтому удаляются только
     * полные реплики пользователя — от user до следующего user.
     * @param messages Сообщения (мутируются)
     */
    #trimHistory(messages: ILlmMessage[]): void {
        const limit = this.#options.maxHistoryChars;
        // system — отдельная инструкция, она не является частью реплик.
        let firstConversationIndex = 0;
        while (messages[firstConversationIndex]?.role === 'system') {
            firstConversationIndex += 1;
        }
        for (;;) {
            const first = messages[firstConversationIndex];
            if (!first || first.role === 'user') {
                break;
            }
            if (first.role === 'system') {
                firstConversationIndex += 1;
                continue;
            }
            messages.splice(firstConversationIndex, 1);
        }
        const total = (): number =>
            messages.reduce((sum, message) => sum + message.content.length, 0);
        while (total() > limit) {
            const start = messages.findIndex((message) => message.role !== 'system');
            if (start < 0 || messages[start]?.role !== 'user') {
                return;
            }
            const nextUser = messages.findIndex(
                (message, index) => index > start && message.role === 'user',
            );
            if (nextUser < 0) {
                // Последняя реплика — текущий ввод: его нельзя удалить даже
                // при превышении лимита.
                return;
            }
            // Удаляем старую реплику целиком, но не системные инструкции.
            for (let index = nextUser - 1; index >= start; index -= 1) {
                if (messages[index]?.role !== 'system') {
                    messages.splice(index, 1);
                }
            }
        }
    }

    /**
     * Проверяет ответ провайдера и возвращает tool calls.
     * @param response Ответ
     * @returns Валидные tool calls
     */
    #validateResponse(response: ILlmResponse): ILlmToolCall[] {
        const record = asRecord(response);
        if (!record || typeof record.text !== 'string') {
            throw new LlmError('LLM-провайдер вернул ответ без текста.', {
                kind: 'invalid_response',
            });
        }
        const calls = record.toolCalls;
        if (calls === undefined) {
            return [];
        }
        if (!Array.isArray(calls)) {
            throw new LlmError('LLM-провайдер вернул некорректный список tool calls.', {
                kind: 'invalid_response',
            });
        }
        return calls.map((value): ILlmToolCall => {
            const call = asRecord(value);
            const id = asString(call?.id);
            const name = asString(call?.name);
            if (!id || !name || call?.arguments === undefined) {
                throw new LlmError('LLM-провайдер вернул некорректный tool call.', {
                    kind: 'invalid_response',
                });
            }
            return { id, name, arguments: call.arguments };
        });
    }

    /**
     * Запрос провайдера с повторами в пределах дедлайна.
     * @param messages Контекст
     * @param tools Описание инструментов
     * @param deadline Дедлайн
     * @param maxOutputTokens Переопределение лимита токенов (для `complete`)
     * @returns Ответ модели
     */
    async #completeWithRetry(
        messages: readonly ILlmMessage[],
        tools: readonly ILlmToolDefinition[] | undefined,
        deadline: IDeadline,
        maxOutputTokens?: number,
    ): Promise<ILlmResponse> {
        let attempt = 0;
        for (;;) {
            attempt += 1;
            this.#throwIfAborted(deadline);
            const outputTokens = maxOutputTokens ?? this.#options.maxOutputTokens;
            const request: ILlmRequest = {
                messages,
                ...(tools && tools.length > 0 ? { tools } : {}),
                ...(outputTokens !== undefined ? { maxOutputTokens: outputTokens } : {}),
                signal: deadline.signal,
            };
            try {
                return await this.#raceProvider(this.#options.provider.complete(request), deadline);
            } catch (error) {
                const info = retryInfo(error);
                if (
                    !info.retryable ||
                    attempt >= this.#options.retryAttempts ||
                    (info.retryAfterMs !== null &&
                        (!Number.isFinite(info.retryAfterMs) ||
                            info.retryAfterMs > this.#options.retryMaxDelayMs))
                ) {
                    throw toLlmError(error, info);
                }
                const delay = Math.min(
                    info.retryAfterMs ?? this.#options.retryBaseDelayMs * 2 ** (attempt - 1),
                    this.#options.retryMaxDelayMs,
                );
                if (Date.now() + delay >= deadline.deadlineAt) {
                    throw toLlmError(error, info);
                }
                await this.#delay(delay, deadline);
            }
        }
    }

    /**
     * Ждёт ответ провайдера, но не дольше дедлайна.
     * @param pending Запрос
     * @param deadline Дедлайн
     * @returns Ответ
     */
    #raceProvider(pending: Promise<ILlmResponse>, deadline: IDeadline): Promise<ILlmResponse> {
        return new Promise<ILlmResponse>((resolve, reject) => {
            let settled = false;
            const cleanup = (): void => {
                deadline.signal.removeEventListener('abort', onAbort);
            };
            const onAbort = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(this.#abortError(deadline));
            };
            deadline.signal.addEventListener('abort', onAbort, { once: true });
            pending.then(
                (value) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    cleanup();
                    resolve(value);
                },
                (error: unknown) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    cleanup();
                    reject(error);
                },
            );
            if (deadline.signal.aborted) {
                onAbort();
            }
        });
    }

    /**
     * Пауза перед повтором, прерываемая отменой.
     * @param ms Длительность
     * @param deadline Дедлайн
     */
    #delay(ms: number, deadline: IDeadline): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = (): void => {
                clearTimeout(timer);
                deadline.signal.removeEventListener('abort', onAbort);
            };
            const onAbort = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(this.#abortError(deadline));
            };
            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                resolve();
            }, ms);
            // Без unref(): пауза перед повтором ожидается внутри reply/complete.
            deadline.signal.addEventListener('abort', onAbort, { once: true });
            if (deadline.signal.aborted) {
                onAbort();
            }
        });
    }

    /**
     * Выполняет tool call с memo и обработкой ошибок.
     * @param call Вызов
     * @param tools Доступные инструменты (уже отфильтрованные по `toolsAllow`)
     * @param controller Контроллер
     * @param deadline Дедлайн
     * @param memo Кэш результатов одного reply
     * @param allowedTools Разрешённые имена или `null`, если `toolsAllow` не задан
     * @returns Текст результата для модели
     */
    async #executeTool(
        call: ILlmToolCall,
        tools: readonly ILlmTool[],
        controller: BotController,
        deadline: IDeadline,
        memo: Map<string, string>,
        allowedTools: ReadonlySet<string> | null,
    ): Promise<string> {
        const argsKey = stableStringify(call.arguments);
        const key = argsKey === null ? null : call.name + '\0' + argsKey;
        const cached = key === null ? undefined : memo.get(key);
        if (cached !== undefined) {
            return cached;
        }
        let output: string;
        if (allowedTools !== null && !allowedTools.has(call.name)) {
            // Защита в глубину: определения запрещённых инструментов уже не уходили
            // провайдеру, но модель может назвать имя сама — выполнять нельзя.
            output = this.#truncate(
                JSON.stringify({ error: `Инструмент "${call.name}" не разрешён.` }),
            );
        } else {
            const tool = tools.find((item) => item.name === call.name);
            if (!tool) {
                output = this.#truncate(
                    JSON.stringify({ error: `Инструмент "${call.name}" не найден.` }),
                );
            } else {
                this.#throwIfAborted(deadline);
                try {
                    const result = await this.#raceDeadline(
                        Promise.resolve(
                            tool.execute(call.arguments, controller, {
                                signal: deadline.signal,
                            }),
                        ),
                        deadline,
                    );
                    output = this.#serializeToolResult(result);
                } catch (error) {
                    this.#throwIfAborted(deadline);
                    if (this.#options.toolError === 'throw') {
                        throw new LlmError(`Инструмент "${call.name}" завершился ошибкой.`, {
                            kind: 'tool',
                            cause: error,
                        });
                    }
                    output = this.#truncate(JSON.stringify({ error: errorMessage(error) }));
                }
            }
        }
        if (key !== null) {
            memo.set(key, output);
        }
        return output;
    }

    /**
     * Ждёт промис в пределах общего дедлайна reply.
     * @param pending Ожидаемая операция (инструмент, чтение/запись истории)
     * @param deadline Дедлайн
     * @returns Результат
     */
    #raceDeadline<T>(pending: Promise<T>, deadline: IDeadline): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            const cleanup = (): void => {
                deadline.signal.removeEventListener('abort', onAbort);
            };
            const onAbort = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(this.#abortError(deadline));
            };
            deadline.signal.addEventListener('abort', onAbort, { once: true });
            pending.then(
                (value) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    cleanup();
                    resolve(value);
                },
                (error: unknown) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    cleanup();
                    reject(error);
                },
            );
            if (deadline.signal.aborted) {
                onAbort();
            }
        });
    }

    /**
     * Сериализует результат инструмента и ограничивает размер.
     *
     * Лимит применяется до построения строки: полный `JSON.stringify` большого
     * объекта сначала занимал память под всю сериализацию, и только потом она
     * обрезалась. Обход прекращается, как только набрано `maxToolResultChars`.
     * @param value Результат
     * @returns Строка для модели (не длиннее `maxToolResultChars`)
     */
    #serializeToolResult(value: unknown): string {
        if (typeof value === 'string') {
            return this.#truncate(value);
        }
        try {
            return serializeJsonLimited(value, this.#options.maxToolResultChars);
        } catch {
            return this.#truncate(String(value));
        }
    }

    /**
     * Обрезает текст результата инструмента.
     * @param text Текст
     * @returns Текст в пределах `maxToolResultChars`
     */
    #truncate(text: string): string {
        return cutUtf16(text, this.#options.maxToolResultChars);
    }

    /**
     * Запускает «печатает» на время ответа модели.
     * @param controller Контроллер
     * @returns Остановка индикатора или `null`
     */
    #startTyping(controller: BotController): { stop(): void } | null {
        if (!this.#options.typing || !this.#bot) {
            return null;
        }
        const bot = this.#bot;
        let stopped = false;
        let timer: ReturnType<typeof setInterval> | null = null;
        const stop = (): void => {
            if (stopped) {
                return;
            }
            stopped = true;
            if (timer !== null) {
                clearInterval(timer);
                timer = null;
            }
        };
        const ping = (): void => {
            if (stopped) {
                return;
            }
            try {
                void bot.typing(controller).then(
                    (ok) => {
                        if (!ok) {
                            stop();
                        }
                    },
                    (): void => stop(),
                );
            } catch {
                stop();
            }
        };
        ping();
        timer = setInterval(ping, this.#options.typingIntervalMs);
        timer.unref();
        return { stop };
    }

    /**
     * Собирает контекст, инструменты и запускает tool-цикл.
     * @param controller Контроллер запроса
     * @param input Ввод пользователя
     * @param deadline Дедлайн reply
     * @returns Финальный текст ответа
     */
    async #replyWithTools(
        controller: BotController,
        input: string | undefined,
        deadline: IDeadline,
    ): Promise<string> {
        const messages = await this.#buildMessages(controller, input, deadline);
        const allowedTools = await this.#resolveToolsAllow(controller, deadline);
        const configuredTools = this.#options.tools;
        const tools =
            allowedTools === null
                ? configuredTools
                : configuredTools.filter((tool) => allowedTools.has(tool.name));
        const definitions = tools.map((tool): ILlmToolDefinition => ({
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            ...(tool.parameters ? { parameters: tool.parameters } : {}),
        }));
        const conversationKey =
            this.#options.maxTokensPerConversation !== null
                ? this.#conversationKey(controller)
                : null;
        return await this.#runToolLoop(
            controller,
            messages,
            tools,
            definitions,
            allowedTools,
            conversationKey,
            deadline,
        );
    }

    /**
     * Цикл «модель → инструменты → модель» с проверкой бюджета на каждом шаге.
     * @param controller Контроллер запроса
     * @param messages Контекст (мутируется в ходе цикла)
     * @param tools Разрешённые инструменты
     * @param definitions Описания инструментов для провайдера
     * @param allowedTools Разрешённые имена или `null`
     * @param conversationKey Ключ разговора для бюджета
     * @param deadline Дедлайн reply
     * @returns Финальный текст ответа
     */
    async #runToolLoop(
        controller: BotController,
        messages: ILlmMessage[],
        tools: readonly ILlmTool[],
        definitions: readonly ILlmToolDefinition[],
        allowedTools: ReadonlySet<string> | null,
        conversationKey: string | null,
        deadline: IDeadline,
    ): Promise<string> {
        const memo = new Map<string, string>();
        let calls = 0;
        let turnTokens = 0;
        const trackTokens = this.#options.maxTokensPerTurn !== null || conversationKey !== null;
        for (let iteration = 0; iteration < this.#options.maxIterations; iteration += 1) {
            this.#throwIfAborted(deadline);
            const estimatedInput = trackTokens ? this.#estimateInput(messages, definitions) : 0;
            this.#assertBudget(turnTokens, conversationKey, estimatedInput);
            const response = await this.#completeWithRetry(messages, definitions, deadline);
            const toolCalls = this.#validateResponse(response);
            if (trackTokens) {
                const tokens = this.#tokensForResponse(response, estimatedInput);
                turnTokens += tokens;
                if (conversationKey !== null) {
                    this.#addConversationTokens(conversationKey, tokens);
                }
            }
            const finalText = this.#takeFinalAnswer(response, toolCalls);
            if (finalText !== null) {
                // Финальный текст последнего вызова возвращается: превышение
                // фактического usage на последнем шаге не отбирает ответ.
                return finalText;
            }
            if (this.#options.tools.length === 0) {
                throw new LlmError('Модель запросила инструмент, но tools не настроены.', {
                    kind: 'tool',
                });
            }
            // Лимит исчерпан ответом с tool calls — инструменты ещё не выполнялись.
            this.#assertBudgetExhausted(turnTokens, conversationKey);
            messages.push({
                role: 'assistant',
                content: response.text,
                toolCalls,
            });
            for (const call of toolCalls) {
                calls += 1;
                if (calls > this.#options.maxToolCalls) {
                    throw new LlmError('Превышен лимит tool-вызовов за один reply.', {
                        kind: 'budget',
                    });
                }
                await this.#runToolCall(
                    call,
                    messages,
                    tools,
                    controller,
                    deadline,
                    memo,
                    allowedTools,
                );
            }
        }
        throw new LlmError(
            `Модель не завершила ответ за ${this.#options.maxIterations} итераций.`,
            { kind: 'budget' },
        );
    }

    /**
     * Финальный текст ответа, если модель не запросила инструменты.
     * @param response Ответ модели
     * @param toolCalls Проверенные tool calls
     * @returns Текст или `null`, если модель запросила инструменты
     */
    #takeFinalAnswer(response: ILlmResponse, toolCalls: readonly ILlmToolCall[]): string | null {
        if (toolCalls.length > 0) {
            return null;
        }
        if (!response.text.trim()) {
            throw new LlmError('Модель вернула пустой ответ.', {
                kind: 'invalid_response',
            });
        }
        return response.text;
    }

    /**
     * Выполняет один tool call, добавляет результат в контекст и (опционально) в историю.
     * @param call Вызов
     * @param messages Контекст (мутируется)
     * @param tools Разрешённые инструменты
     * @param controller Контроллер запроса
     * @param deadline Дедлайн
     * @param memo Кэш результатов одного reply
     * @param allowedTools Разрешённые имена или `null`
     */
    async #runToolCall(
        call: ILlmToolCall,
        messages: ILlmMessage[],
        tools: readonly ILlmTool[],
        controller: BotController,
        deadline: IDeadline,
        memo: Map<string, string>,
        allowedTools: ReadonlySet<string> | null,
    ): Promise<void> {
        const output = await this.#executeTool(
            call,
            tools,
            controller,
            deadline,
            memo,
            allowedTools,
        );
        messages.push({
            role: 'tool',
            content: output,
            name: call.name,
            toolCallId: call.id,
        });
        if (!this.#options.recordToolMessages || !this.#options.history) {
            return;
        }
        // Запись tool-сообщения не должна задерживать ответ за
        // дедлайном: медленный store обрывается, как и чтение.
        await this.#raceDeadline(
            this.#options.history.append(controller, {
                role: 'tool',
                text: output,
                meta: { toolCallId: call.id, name: call.name },
            }),
            deadline,
        );
    }

    /** @inheritdoc */
    async reply(
        controller: BotController,
        input?: string,
        options?: { readonly signal?: AbortSignal },
    ): Promise<string> {
        const deadline = this.#createDeadline(options?.signal);
        try {
            this.#warnBudgetOnce(controller.appContext);
            const guardAnswer = await this.#runPreLlmGuard(controller, deadline);
            if (guardAnswer !== null) {
                return guardAnswer;
            }
            const typing = this.#startTyping(controller);
            try {
                return await this.#replyWithTools(controller, input, deadline);
            } finally {
                typing?.stop();
            }
        } finally {
            deadline.dispose();
        }
    }

    /** @inheritdoc */
    async complete(
        messages: readonly ILlmMessage[],
        options?: ILlmCompleteOptions,
    ): Promise<ILlmResponse> {
        const deadline = this.#createDeadline(options?.signal);
        try {
            return await this.#completeWithRetry(
                messages,
                undefined,
                deadline,
                options?.maxOutputTokens,
            );
        } finally {
            deadline.dispose();
        }
    }
}

/**
 * Создаёт LLM-коннектор.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import {
 *     createLlmConnector,
 *     createMessageHistory,
 *     type ILlmProvider,
 * } from 'umbot/extPlugins';
 *
 * function installAssistant(bot: Bot, provider: ILlmProvider): void {
 *     // История обязательна до первого reply: коннектор читает её из latest.
 *     const history = createMessageHistory();
 *     bot.use(history.plugin);
 *
 *     const llm = createLlmConnector({
 *         provider,
 *         history,
 *         system: 'Ты — ассистент поддержки.',
 *     });
 *     bot.use(llm.plugin);
 *
 *     bot.addCommand('ask', ['спроси'], async (_, ctx) => {
 *         ctx.text = await llm.reply(ctx);
 *     });
 * }
 * ```
 *
 * @param options Провайдер, история, инструменты и бюджеты
 * @returns Коннектор: плагин и вызовы модели
 *
 * @group Дополнительные плагины
 */
export function createLlmConnector(options: ILlmConnectorOptions): ILlmConnector {
    return new LlmConnector(options);
}
