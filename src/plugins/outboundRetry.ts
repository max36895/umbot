/**
 * Опциональный плагин исходящего auto-retry: повтор запросов к API платформ
 * при 429 (flood control) и сетевых сбоях, с уважением паузы `Retry-After`.
 *
 * Оборачивает `appContext.httpClient`: единая точка запросов к API платформ
 * (см. `AppContext.httpClient`), поэтому retry автоматически работает и для
 * встроенных адаптеров, и для кастомных — без правок ядра и адаптеров.
 * Загрузка вложений идёт отдельным транспортом (`attachmentHttpClient`) и здесь не повторяется.
 * Без подключения плагина поведение прежнее: отказ 429/сети завершает отправку
 * как неуспех.
 */
import { createPlugin } from '../core/plugin';
import { clampTimerMs } from '../core/utils/promise';
import { extractRetryAfterSeconds, parseRetryAfterHeader } from '../api/request/PlatformError';
import type { AppContext, IPluginFn, THttpClient } from '../core';
import {
    handledRateLimitResponses,
    handledRateLimitSignals,
    RETRY_CLIENT_MARKER,
    type TRetryWrappedClient,
} from '../api/request/retryClient';

/**
 * Опции плагина {@link outboundRetry}.
 *
 * @example
 * ```ts
 * bot.use(outboundRetry({ maxAttempts: 5, maxDelayMs: 15000 }));
 * ```
 */
export interface IOutboundRetryOptions {
    /**
     * Сколько всего попыток отправки, включая первую.
     * 1 — повторов нет: 429 сразу возвращается вызывающему коду, а встроенный
     * повтор `TelegramRequest` тоже не срабатывает — политикой владеет плагин.
     * Значение округляется вниз до целого не меньше 1 (`0` и дробное меньше 1 дают 1);
     * отрицательное, `NaN` и `Infinity` дают 3.
     * @defaultValue 3
     */
    maxAttempts?: number;
    /**
     * Пауза перед первым повтором (мс), когда платформа не назвала `Retry-After`.
     * Дальше пауза удваивается с каждой попыткой (500 → 1000 → 2000 …).
     * `0` — без паузы; положительная дробь округляется вниз до целого ≥ 1;
     * отрицательное, `NaN` и `Infinity` дают 500; значения больше предела таймера
     * Node (2^31−1 мс) ограничиваются им.
     * @defaultValue 500
     */
    baseDelayMs?: number;
    /**
     * Потолок паузы повтора (мс). Экспоненциальная пауза не превышает его;
     * если платформа попросила в `Retry-After` ждать дольше потолка — повтор
     * не делается: повторить раньше просьбы платформы нельзя.
     * `0` — без паузы; положительная дробь округляется вниз до целого ≥ 1;
     * отрицательное, `NaN` и `Infinity` дают 8000; значения больше предела таймера
     * Node (2^31−1 мс) ограничиваются им.
     * @defaultValue 8000
     */
    maxDelayMs?: number;
}

/** Значения по умолчанию: три попытки, пауза от полсекунды до восьми секунд. */
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 8000;
/** Предел тела 429, достаточный для штатного ответа API с retry_after. */
const MAX_RETRY_BODY_BYTES = 4096;

/**
 * Коды сетевых ошибок, возникающих до отправки HTTP-запроса: соединение не
 * установлено, DNS не разрешён, сеть недоступна. Только их безопасно повторять
 * для неидемпотентных POST — запрос ещё не мог дойти до платформы.
 *
 * `UND_ERR_SOCKET`/`ECONNRESET` сюда сознательно не входят: сокет мог оборваться
 * уже после отправки, и повтор доставил бы сообщение дважды. Причина без кода
 * (сторонний fetch) тоже не повторяется — доказательств «до отправки» нет.
 */
const PRE_CONNECTION_ERROR_CODES = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Проверяет, что сетевой сбой произошёл до установления соединения.
 * @param error Исключение HTTP-клиента
 * @returns `true` — повтор безопасен (запрос не мог быть обработан платформой)
 */
function isRetryableNetworkError(error: unknown): boolean {
    if (!(error instanceof TypeError)) {
        return false;
    }
    const cause = (error as { cause?: unknown }).cause;
    if (!cause || typeof cause !== 'object') {
        return false;
    }
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' && PRE_CONNECTION_ERROR_CODES.has(code);
}

/**
 * Нормализованные опции: значения вычисляются один раз при подключении.
 */
interface IResolvedRetryOptions {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
}

/**
 * Подключает исходящий auto-retry: повтор 429 и сетевых сбоев с уважением `Retry-After`.
 *
 * Повторяются только два класса отказов: 429 (запрос платформой не принят —
 * безопасно повторить) и сетевые ошибки до установления соединения (`TypeError`
 * от fetch с причиной `ECONNREFUSED`/`ENOTFOUND`/`UND_ERR_CONNECT_TIMEOUT` и
 * подобными). TypeError после отправки (обрыв сокета) не повторяется: платформа
 * могла уже обработать запрос, и повтор неидемпотентного POST доставил бы
 * сообщение дважды — тот же риск, из-за которого 5xx сознательно не повторяется.
 * Остальные статусы не повторяются: 4xx — запрос неверен и при
 * повторе отклонится снова.
 *
 * Плагин подключается после адаптеров и работает для всех платформ сразу.
 * Он оборачивает клиент, установленный на момент подключения: меняйте
 * `appContext.httpClient` до `bot.use(outboundRetry())`, иначе обёртка
 * останется на прежнем клиенте и повтора не будет.
 * Пауза повтора живёт в бюджете вызова: сигнал `Request` (тайм-аут `maxTimeQuery`
 * или остановка бота) прерывает её, и вызывающий получает последний отказ платформы
 * — 429 с `retry_after` в теле, а не ошибку тайм-аута. Держите `maxDelayMs`
 * умеренным, если ответы вебхука не должны задерживаться надолго.
 *
 * @param options Пределы попыток и пауз
 * @returns Плагин для `bot.use()`
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { fullPlatforms, outboundRetry } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(fullPlatforms)
 *     // 429 с Retry-After: платформа назвала паузу — ждём её (в пределах 10 с)
 *     .use(outboundRetry({ maxAttempts: 4, maxDelayMs: 10000 }));
 *
 * // Рассылка на 500 получателей при flood control сама разредится повторами
 * await bot.broadcast(userIds, 'Акция!', T_TELEGRAM);
 * ```
 */
export function outboundRetry(options: IOutboundRetryOptions = {}): IPluginFn {
    return createPlugin((appContext) => {
        const resolved: IResolvedRetryOptions = {
            maxAttempts: resolveAttempts(appContext, options.maxAttempts, DEFAULT_MAX_ATTEMPTS),
            baseDelayMs: resolveDelayMs(
                appContext,
                options.baseDelayMs,
                DEFAULT_BASE_DELAY_MS,
                'baseDelayMs',
            ),
            maxDelayMs: resolveDelayMs(
                appContext,
                options.maxDelayMs,
                DEFAULT_MAX_DELAY_MS,
                'maxDelayMs',
            ),
        };
        const current = appContext.httpClient as TRetryWrappedClient;
        if (current?.[RETRY_CLIENT_MARKER]) {
            appContext.logWarn(
                'outboundRetry: HTTP-клиент уже обёрнут auto-retry — повторное подключение пропущено.',
            );
            return;
        }
        const previous: THttpClient = current;
        const wrapped = makeRetryClient(previous, resolved);
        appContext.httpClient = wrapped;
        // Восстанавливаем только свою обёртку: если после подключения плагина
        // клиент уже заменили, чужая замена не откатывается к нашей истории.
        return (): void => {
            if (appContext.httpClient === wrapped) {
                appContext.httpClient = previous;
            }
        };
    });
}

/**
 * Проверяет значение опции: число конечное и неотрицательное, иначе —
 * значение по умолчанию с предупреждением (опечатка в конфигурации не должна
 * молча отключать или искажать повтор).
 */
function invalidOption(
    appContext: AppContext,
    name: string,
    value: number | undefined,
    fallback: number,
): number {
    appContext.logWarn(
        `outboundRetry: опция "${name}" должна быть конечным неотрицательным числом, получено "${String(value)}" — используется значение по умолчанию (${fallback}).`,
    );
    return fallback;
}

/**
 * Нормализует число попыток: целое ≥ 1, иначе значение по умолчанию с предупреждением.
 * @param appContext Контекст для предупреждения
 * @param value Значение опции
 * @param fallback Значение по умолчанию
 * @returns Целое число попыток ≥ 1
 */
function resolveAttempts(
    appContext: AppContext,
    value: number | undefined,
    fallback: number,
): number {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return invalidOption(appContext, 'maxAttempts', value, fallback);
    }
    return Math.max(1, Math.floor(value));
}

/**
 * Нормализует задержку в мс: 0 сохраняется, положительная дробь округляется
 * вниз до целого ≥ 1, значение ограничивается пределом таймера Node.
 * @param appContext Контекст для предупреждения
 * @param value Значение опции
 * @param fallback Значение по умолчанию
 * @param name Имя опции для предупреждения
 * @returns Задержка в мс
 */
function resolveDelayMs(
    appContext: AppContext,
    value: number | undefined,
    fallback: number,
    name: string,
): number {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return invalidOption(appContext, name, value, fallback);
    }
    return value === 0 ? 0 : clampTimerMs(value);
}

/**
 * Собирает HTTP-клиент с повторами 429 и сетевых сбоев.
 * Запросы уходят строго в клиент, захваченный при подключении: замена
 * httpClient после `bot.use(outboundRetry())` устанавливается поверх обёртки
 * и retry на неё уже не действует — подключайте плагин после замены клиента.
 * @param previous Клиент, установленный на момент подключения плагина
 * @param options Нормализованные пределы попыток и пауз
 */
function makeRetryClient(
    previous: THttpClient,
    options: IResolvedRetryOptions,
): TRetryWrappedClient {
    const wrapped = (async (url: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        // Сигнал вызова — это бюджет времени Request (AbortSignal.timeout по
        // maxTimeQuery) вместе с отменой бота. Пауза повтора не должна пережить
        // его: иначе повтор уйдёт с уже отменённым сигналом, а вызывающий получит
        // TimeoutError вместо отказа платформы (например, 429 с retry_after).
        const signal = init?.signal ?? undefined;
        let attempt = 1;
        for (;;) {
            let response: Response;
            try {
                response = await previous(url, init);
            } catch (e) {
                // Отменённый запрос (тайм-аут Request, остановка бота через signal)
                // не повторяется: сигнал уже сработал, повтор с ним мгновенно отклонится.
                // fetch несёт сетевой сбой как TypeError, но TypeError бывает и
                // после отправки запроса (обрыв сокета). Повторяем только ошибки
                // до установления соединения, иначе неидемпотентный POST
                // (sendMessage/sendDocument) мог бы доставить сообщение дважды.
                if (
                    attempt >= options.maxAttempts ||
                    signal?.aborted ||
                    !isRetryableNetworkError(e)
                ) {
                    throw e;
                }
                if (!(await waitBeforeRetry(backoffDelayMs(attempt, options), signal))) {
                    // Бюджет вызова истёк во время паузы — исходная ошибка остаётся
                    // ответом вызывающему, повторять её уже нечем.
                    throw e;
                }
                attempt += 1;
                continue;
            }
            if (response.status !== 429) {
                return response;
            }
            if (attempt < options.maxAttempts) {
                const delayMs = await rateLimitDelayMs(response, attempt, options);
                if (delayMs !== null && (await waitBeforeRetry(delayMs, signal))) {
                    // При повторе читается следующий ответ, поток этого ответа больше не нужен.
                    response.body?.cancel().catch(() => undefined);
                    attempt += 1;
                    continue;
                }
            }
            // Отмечаем и ответ, и сигнал вызова: обёртка клиента может клонировать Response.
            handledRateLimitResponses.add(response);
            if (signal) {
                handledRateLimitSignals.add(signal);
            }
            return response;
        }
    }) as TRetryWrappedClient;
    wrapped[RETRY_CLIENT_MARKER] = true;
    return wrapped;
}

/**
 * Пауза повтора для ответа 429: явная просьба платформы (`Retry-After`) главнее
 * экспоненциального backoff. Просьба дольше потолка — `null` (повтора нет).
 * @param response Ответ со статусом 429
 * @param attempt Номер неудавшейся попытки (с 1)
 * @param options Нормализованные пределы пауз
 */
async function rateLimitDelayMs(
    response: Response,
    attempt: number,
    options: IResolvedRetryOptions,
): Promise<number | null> {
    const requestedMs = retryAfterHeaderMs(response) ?? (await retryAfterBodyMs(response));
    if (requestedMs === undefined) {
        return null;
    }
    if (requestedMs === null) {
        // Платформа не назвала паузу — повторяем по собственному расписанию.
        return backoffDelayMs(attempt, options);
    }
    return requestedMs <= options.maxDelayMs ? requestedMs : null;
}

/**
 * Пауза из заголовка `Retry-After` (RFC 7231): секунды либо HTTP-дата.
 * @returns Пауза в мс; `null` — заголовка нет или он не разобран
 */
function retryAfterHeaderMs(response: Response): number | null {
    return parseRetryAfterHeader(response.headers?.get('retry-after') ?? undefined);
}

/**
 * Пауза из тела отказа 429: `parameters.retry_after` (Telegram) или `retry_after`
 * на верхнем уровне. Тело читается через `clone()` — поток ответа остаётся
 * вызывающему коду, который по этому же ответу запишет причину отказа.
 * @returns Пауза в мс, null при отсутствии паузы, undefined если тело превышает предел
 */
async function retryAfterBodyMs(response: Response): Promise<number | null | undefined> {
    try {
        const reader = response.clone().body?.getReader();
        if (!reader) {
            return null;
        }
        const decoder = new TextDecoder();
        let received = 0;
        let text = '';
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                received += value.byteLength;
                if (received > MAX_RETRY_BODY_BYTES) {
                    // Нельзя узнать Retry-After из неполного тела; не повторяем запрос.
                    // cancel клона ждёт исходную ветку потока, оставленную вызывающему коду.
                    reader.cancel().catch(() => undefined);
                    return undefined;
                }
                text += decoder.decode(value, { stream: true });
            }
        } finally {
            reader.releaseLock();
        }
        const seconds = extractRetryAfterSeconds(text + decoder.decode());
        return seconds === null ? null : seconds * 1000;
    } catch {
        // Тело недоступно или не JSON — паузы повтора в нём нет.
        return null;
    }
}

/**
 * Экспоненциальный backoff без `Retry-After`: пауза удваивается с каждой
 * неудачей (base, 2×base, 4×base …) до потолка.
 * @param attempt Номер неудавшейся попытки (с 1)
 * @param options Нормализованные пределы пауз
 */
function backoffDelayMs(attempt: number, options: IResolvedRetryOptions): number {
    return Math.min(options.baseDelayMs * 2 ** (attempt - 1), options.maxDelayMs);
}

/**
 * Ждёт паузу повтора, прерываясь сигналом вызова.
 *
 * Таймер без `unref()`, как и очередь отправок `BasePlatform`: отправку ждёт
 * вызывающий код (рассылка, ответ вебхука), и процесс не должен завершиться,
 * пока сообщение не доставлено или не исчерпаны попытки. Сигнал снимает паузу
 * сразу: бюджет вызова (`AbortSignal.timeout`) или остановка бота важнее повтора.
 *
 * @param ms Длительность паузы
 * @param signal Сигнал вызова; уже сработавший — пауза не начинается
 * @returns `true` — пауза выдержана, `false` — сигнал сработал раньше
 */
function waitBeforeRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
        return Promise.resolve(false);
    }
    return new Promise((resolve) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve(false);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
