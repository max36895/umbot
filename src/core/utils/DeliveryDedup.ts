import { hash } from 'node:crypto';
import type { AppContext } from '../AppContext';
import type { IAckEarly, IPlatformAdapter } from '../interfaces/IBot';
import type {
    IDeliveryDedup,
    IDeliveryHandle,
    IDeliveryResponse,
    IDuplicateDelivery,
} from '../interfaces/ICoordination';

/** Сколько ID доставок помнит дедупликация вебхуков по умолчанию (старые вытесняются). */
export const DELIVERY_CACHE_SIZE = 10_000;
/** Меньше этого настраиваемый предел не имеет смысла: окно схлопнется до секунд. */
const DELIVERY_CACHE_MIN_SIZE = 100;
/**
 * Больше этого предел не принимается: миллион записей — примерно 200 МБ при
 * полном заполнении, и значение сверх предела JS-массива роняло бы
 * `new Array()` с RangeError на первом вебхуке.
 */
const DELIVERY_CACHE_MAX_SIZE = 1_000_000;
/**
 * Сколько помнится ID доставки, мс. Платформы повторяют доставку через секунды
 * или минуты (MAX — через 60 с, затем с множителем 2.5), час покрывает эти повторы.
 */
const DELIVERY_CACHE_TTL = 60 * 60 * 1000;

/**
 * Предел повторов одной доставки, ожидающих исхода. Исходный handler может
 * зависнуть, а удерживаемые клиентом повторы — накапливаться. Сверх предела
 * повтор получает временный отказ без постановки в очередь.
 */
const MAX_DELIVERY_WAITERS = 16;

/**
 * Принятая доставка вебхука (см. {@link DeliveryDedup.accept}).
 *
 * Внутреннее состояние in-memory реализации: `waiters` и `ackEarly` не входят
 * в публичный `IDeliveryHandle`, внешние реализации хранят своё состояние сами.
 */
export interface IDelivery extends IDeliveryHandle {
    /** Время, после которого запись забывается, мс */
    expiresAt: number;
    /**
     * Исход обработки: `true` — обработана, `false` — сбой сервера, повтор
     * обрабатывается заново; `undefined` — исходный запрос ещё выполняется
     */
    outcome: boolean | undefined;
    /**
     * Разрешённый ранний ack исходной операции. Заполняется ядром в момент
     * отправки подтверждения: ожидающие повторы и повторы, пришедшие позже,
     * получают то же протокольное подтверждение.
     */
    ackEarly: IAckEarly | null;
    /**
     * Повторы, ждущие исхода. Промис создаётся только для ждущего повтора —
     * у обычной (единственной) доставки его нет вовсе.
     */
    waiters: Set<(processed: boolean | 'ack' | 'aborted') => void> | null;
}

/** Исход исходной доставки с точки зрения повтора: обработана / упала / ранний ack отправлен. */
type TDeliveryOutcome = boolean | 'ack';

/**
 * Хэш тела запроса для ключа дедупликации. Повтор доставки платформа шлёт с тем же
 * телом, а атакующий без секрета вебхука не угадает тело будущего апдейта и не
 * сможет заранее «занять» его ID (у Telegram update_id идут подряд). ID доставки
 * адаптеры берут из тела, поэтому хэш тела различает и сами доставки.
 *
 * Для событий batch-конверта хэш считается от содержимого САМОГО события, а не от
 * конверта: у событий одной пачки конверт одинаков, и по нему разные события
 * коллидировали бы как повторы друг друга.
 * @param body Тело запроса или событие конверта
 * @returns Хэш тела
 */
function hashBody(body: string | object): string {
    return hash('sha1', typeof body === 'string' ? body : JSON.stringify(body), 'base64');
}

/**
 * Отличает дескриптор этой реализации от произвольного `IDeliveryHandle`
 * внешнего провайдера: полям `waiters`/`ackEarly` чужие объекты не доверяем.
 * @param handle Дескриптор доставки
 * @returns true, если это внутренняя доставка in-memory реализации
 */
function isOwnDelivery(handle: IDeliveryHandle): handle is IDelivery {
    return 'expiresAt' in handle && 'waiters' in handle;
}

/**
 * Дедупликация доставок вебхуков.
 *
 * Мессенджеры повторяют доставку, если не получили 2xx вовремя, — а ответ
 * уходит только после исходящих вызовов API (загрузка медиа, очередь MAX).
 * Без дедупликации повтор снова запускает логику, и пользователь получает
 * ответ дважды. Работает для адаптеров, реализующих `getDeliveryId`.
 *
 * Повтор ждёт завершения исходной операции или её разрешённого раннего ack.
 * После ошибки один ожидающий повтор берёт обработку на себя (takeover).
 * Без разрешения ack успешное подтверждение по таймеру не отправляется.
 * Отключение клиента освобождает его ожидание, не отменяя обработчик.
 *
 * Ключ доставки — ID от адаптера, если подпись вебхука проверена
 * (`isSignatureCheckEnabled()`): подделать запрос нельзя, и хэш тела не нужен.
 * Без подписи ключ — хэш тела (см. {@link hashBody}); для событий batch-конверта
 * — хэш содержимого самого события.
 *
 * Внутренний класс ядра: вызывается из `Bot.webhookHandle`/`Bot.webhookEvent`.
 * @internal
 */
export class DeliveryDedup implements IDeliveryDedup {
    /**
     * Принятые доставки вебхуков: платформа → ключ доставки. Повтор той же доставки
     * (платформа не дождалась ответа) подтверждается без повторного выполнения логики.
     */
    readonly #deliveries = new Map<string, Map<string, IDelivery>>();

    /**
     * Доставки в порядке поступления (кольцевой буфер на предел записей):
     * старейшая вытесняется за O(1). Обход Map с начала после удалений проходит
     * «дыры» хэш-таблицы V8 и стоил O(ёмкости) на каждый запрос.
     * Создаётся при первой доставке: размер задаёт конфигурация приложения.
     */
    #deliveryRing: (IDelivery | undefined)[] | null = null;
    #deliveryHead = 0;
    #deliveryCount = 0;

    /** Контекст приложения: конфигурация предела и предупреждение о сокращении окна. */
    readonly #appContext: AppContext | undefined;
    /** Предел записей, прочитанный из конфигурации при первой доставке. */
    #maxEntries: number | null = null;
    /** О сокращении окна дедупликации предупреждаем один раз за процесс. */
    #warnedCapacity = false;

    /**
     * @param appContext Контекст приложения; без него действует предел по умолчанию
     *   и предупреждения не выводятся (прямое использование в тестах)
     */
    constructor(appContext?: AppContext) {
        this.#appContext = appContext;
    }

    /**
     * Предел числа записей: `appConfig.deliveryDedupSize` или значение по умолчанию.
     * Неверное значение (дробное, вне диапазона) не ломает дедупликацию —
     * действует предел по умолчанию, о значении сообщается в лог.
     * @returns Предел записей в кольцевом буфере
     */
    #resolveMaxEntries(): number {
        if (this.#maxEntries !== null) {
            return this.#maxEntries;
        }
        const configured = this.#appContext?.appConfig.deliveryDedupSize;
        if (
            configured !== undefined &&
            (!Number.isInteger(configured) ||
                configured < DELIVERY_CACHE_MIN_SIZE ||
                configured > DELIVERY_CACHE_MAX_SIZE)
        ) {
            this.#appContext?.logWarn(
                `DeliveryDedup: deliveryDedupSize=${String(configured)} — нужно целое число от ` +
                    `${DELIVERY_CACHE_MIN_SIZE} до ${DELIVERY_CACHE_MAX_SIZE}; используется предел ` +
                    `по умолчанию (${DELIVERY_CACHE_SIZE}).`,
            );
        } else if (configured !== undefined) {
            this.#maxEntries = configured;
            return configured;
        }
        this.#maxEntries = DELIVERY_CACHE_SIZE;
        return this.#maxEntries;
    }

    /**
     * Предупреждает, что окно дедупликации сократилось: запись вытесняется
     * по пределу размера раньше TTL, и повтор, пришедший после этого, будет
     * обработан заново. Один раз за процесс: предупреждение на каждое
     * вытеснение превратилось бы в поток логов под нагрузкой.
     * @param maxEntries Действующий предел записей
     */
    #warnCapacity(maxEntries: number): void {
        if (this.#warnedCapacity) {
            return;
        }
        this.#warnedCapacity = true;
        this.#appContext?.logWarn(
            `DeliveryDedup: кэш доставок заполнен (${maxEntries} записей) — актуальные записи ` +
                'вытесняются раньше часа, и повтор платформы после этого обработается заново. ' +
                'Увеличьте appConfig.deliveryDedupSize или подключите общий провайдер через ' +
                'bot.setCoordination().',
        );
    }

    /**
     * Регистрирует доставку вебхука для дедупликации.
     *
     * Первая доставка регистрируется синхронно; промис — только когда нужно ждать
     * исходный запрос.
     *
     * @param adapter Адаптер платформы запроса
     * @param query Разобранное тело запроса
     * @param body Тело запроса в исходном виде (для хэша ключа без подписи)
     * @param signal Сигнал отключения клиента: ожидание исхода прекращается,
     *   ответ не отправляется
     * @returns Доставка, исход которой нужно сообщить через {@link finish};
     *   `null` — адаптер не даёт ID; {@link IDuplicateDelivery} — повтор,
     *   отвечать готовым ответом без обработки
     */
    accept(
        adapter: IPlatformAdapter,
        query: unknown,
        body: string | object,
        signal?: AbortSignal | (() => AbortSignal),
    ): IDelivery | null | IDuplicateDelivery | Promise<IDelivery | null | IDuplicateDelivery> {
        let key: string;
        try {
            const id = adapter.getDeliveryId?.(query);
            if (id === null || id === undefined || id === '') {
                return null;
            }
            key = adapter.isSignatureCheckEnabled?.() === true ? String(id) : hashBody(body);
        } catch {
            // Ошибка в адаптере не должна мешать обработке запроса.
            return null;
        }
        return this.#acceptKey(adapter.platformName, key, signal);
    }

    #acceptKey(
        platform: string,
        key: string,
        signal?: AbortSignal | (() => AbortSignal),
    ): IDelivery | IDuplicateDelivery | Promise<IDelivery | IDuplicateDelivery> {
        const existing = this.#deliveries.get(platform)?.get(key);
        if (existing && existing.expiresAt > Date.now()) {
            return this.#wait(platform, key, existing, signal);
        }
        return this.#register(platform, key);
    }

    /**
     * Регистрирует логическое событие batch-конверта для дедупликации.
     *
     * Отличается от {@link accept} границей ключа: без включённой подписи ключ —
     * хэш содержимого САМОГО события, а не HTTP-тела. У событий одной пачки
     * конверт одинаковый, и по его хэшу разные события принимались бы за повторы
     * друг друга. С включённой подписью ключ — стабильный ID события
     * (`getDeliveryId(event)`); ID всего конверта для дедупликации событий
     * недостаточен.
     * @param adapter Адаптер платформы
     * @param event Логическое событие конверта
     * @param signal Сигнал отключения клиента
     * @returns Доставка события; `null` — адаптер не даёт ID; {@link IDuplicateDelivery} — повтор
     */
    acceptEvent(
        adapter: IPlatformAdapter,
        event: string | object,
        signal?: AbortSignal | (() => AbortSignal),
    ): IDelivery | null | IDuplicateDelivery | Promise<IDelivery | null | IDuplicateDelivery> {
        if (adapter.isSignatureCheckEnabled?.() === true) {
            return this.accept(adapter, event, event, signal);
        }
        return this.#acceptKey(adapter.platformName, hashBody(event), signal);
    }

    /**
     * Сохраняет разрешённый ранний ack исходной операции. Вызывается ядром в момент
     * отправки подтверждения: ожидающие повторы получают то же подтверждение,
     * а пришедшие позже отвечают сразу, без ожидания исхода.
     * @param delivery Доставка из {@link accept}
     * @param ack Разрешённое раннее подтверждение операции
     */
    setDeliveryAck(delivery: IDeliveryHandle | null, ack: IAckEarly): void {
        if (!delivery || !isOwnDelivery(delivery)) {
            return;
        }
        delivery.ackEarly = ack;
        const waiters = delivery.waiters;
        if (waiters !== null) {
            delivery.waiters = null;
            for (const resolve of waiters) {
                resolve('ack');
            }
        }
    }

    /**
     * Повтор доставки, исходный запрос которой уже принят: ждёт его исхода.
     * @param platform Платформа
     * @param key Ключ доставки
     * @param existing Принятая ранее доставка
     * @param signal Сигнал отключения клиента
     * @returns Доставка для обработки заново (takeover) или готовый ответ повтора
     */
    async #wait(
        platform: string,
        key: string,
        existing: IDelivery,
        signal?: AbortSignal | (() => AbortSignal),
    ): Promise<IDelivery | IDuplicateDelivery> {
        let current: IDelivery | undefined = existing;
        while (current && current.expiresAt > Date.now()) {
            // Ранний ack уже отправлен исходной операции: повтор подтверждается
            // тем же протокольным ответом сразу, без ожидания исхода.
            if (current.ackEarly) {
                return { duplicate: true, respond: this.#ackResponse(current.ackEarly) };
            }
            const processed = await this.#awaitOutcome(
                current,
                typeof signal === 'function' ? signal() : signal,
            );
            if (processed === 'aborted') {
                // Клиент отключился — отвечать некому, ожидание прекращено.
                return { duplicate: true, respond: null };
            }
            if (processed === 'ack') {
                // setDeliveryAck сохраняет дескриптор до уведомления ожидающих —
                // здесь он задан.
                return { duplicate: true, respond: this.#ackResponse(current.ackEarly!) };
            }
            if (processed === 'overflow') {
                // Сохраняем платформе возможность повтора, пока исход неизвестен.
                return {
                    duplicate: true,
                    respond: { statusCode: 503, body: 'Service Unavailable' },
                };
            }
            if (!processed) {
                // Исходный запрос упал. Повторов могло прийти несколько: обработку
                // берёт первый, остальные снова ждут — уже его.
                current = this.#deliveries.get(platform)?.get(key);
                continue;
            }
            if (processed) {
                // Исходный запрос обработан — подтверждаем повтор корректным
                // ответом протокола.
                const ack = current.ackEarly;
                return {
                    duplicate: true,
                    respond: ack ? this.#ackResponse(ack) : { statusCode: 200, body: 'ok' },
                };
            }
        }
        // Запись вытеснена или истёк TTL — платформа повторяет доставку после
        // долгой паузы, обрабатываем как первую.
        return this.#register(platform, key);
    }

    /**
     * Ждёт исход или разрешённый ack. Отключённый клиент удаляется из списка
     * ожидающих сразу, даже если исходный обработчик никогда не завершится.
     */
    #awaitOutcome(
        delivery: IDelivery,
        signal?: AbortSignal,
    ): Promise<TDeliveryOutcome | 'aborted' | 'overflow'> {
        if (signal?.aborted) {
            return Promise.resolve('aborted');
        }
        if (delivery.outcome !== undefined) {
            return Promise.resolve(delivery.outcome);
        }
        if ((delivery.waiters?.size ?? 0) >= MAX_DELIVERY_WAITERS) {
            return Promise.resolve('overflow');
        }
        return new Promise((resolve) => {
            const finish = (outcome: TDeliveryOutcome | 'aborted'): void => {
                delivery.waiters?.delete(finish);
                signal?.removeEventListener('abort', onAbort);
                resolve(outcome);
            };
            const onAbort = (): void => finish('aborted');
            (delivery.waiters ??= new Set()).add(finish);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    /**
     * Протокольное подтверждение по разрешённому раннему ack.
     * @param ack Разрешённое раннее подтверждение
     * @returns Статус и тело ответа
     */
    #ackResponse(ack: IAckEarly): IDeliveryResponse {
        return {
            statusCode: ack.statusCode ?? 200,
            body: ack.body ?? 'ok',
            ...(ack.headers ? { headers: ack.headers } : {}),
        };
    }

    /**
     * Запоминает новую доставку и вытесняет истёкшие и лишние (сверх предела
     * записей) — старейшие по кольцевому буферу, за O(1).
     * @param platform Платформа
     * @param key Ключ доставки
     * @returns Новая доставка
     */
    #register(platform: string, key: string): IDelivery {
        const now = Date.now();
        const maxEntries = this.#resolveMaxEntries();
        if (this.#deliveryRing === null) {
            this.#deliveryRing = new Array<IDelivery | undefined>(maxEntries);
        }
        let byPlatform = this.#deliveries.get(platform);
        if (byPlatform === undefined) {
            byPlatform = new Map();
            this.#deliveries.set(platform, byPlatform);
        } else {
            byPlatform.delete(key);
        }
        // TTL одинаков для всех записей, поэтому порядок вставки совпадает с порядком истечения.
        const ring = this.#deliveryRing;
        while (this.#deliveryCount > 0) {
            const old = ring[this.#deliveryHead] as IDelivery;
            const isAlive = old.expiresAt > now;
            if (isAlive && this.#deliveryCount < maxEntries) {
                break;
            }
            if (isAlive) {
                // Живую запись вытесняет только предел размера: окно дедупликации
                // сократилось — оператор должен узнать, как его восстановить.
                this.#warnCapacity(maxEntries);
            }
            const oldMap = this.#deliveries.get(old.platform);
            if (oldMap?.get(old.key) === old) {
                oldMap.delete(old.key);
            }
            ring[this.#deliveryHead] = undefined;
            this.#deliveryHead = (this.#deliveryHead + 1) % maxEntries;
            this.#deliveryCount--;
        }
        const delivery: IDelivery = {
            platform,
            key,
            expiresAt: now + DELIVERY_CACHE_TTL,
            outcome: undefined,
            ackEarly: null,
            waiters: null,
        };
        byPlatform.set(key, delivery);
        ring[(this.#deliveryHead + this.#deliveryCount) % maxEntries] = delivery;
        this.#deliveryCount++;
        return delivery;
    }

    /**
     * Сообщает исход обработки доставки повторам, которые его ждут. После сбоя сервера
     * доставка забывается, чтобы её повтор обработался заново.
     * @param delivery Доставка из {@link accept}
     * @param processed `false` — сбой сервера (ответ-отказ)
     */
    finish(delivery: IDeliveryHandle | null, processed: boolean): void {
        if (!delivery || !isOwnDelivery(delivery)) {
            return;
        }
        if (!processed) {
            const byPlatform = this.#deliveries.get(delivery.platform);
            if (byPlatform?.get(delivery.key) === delivery) {
                byPlatform.delete(delivery.key);
            }
        }
        delivery.outcome = processed;
        const waiters = delivery.waiters;
        if (waiters !== null) {
            delivery.waiters = null;
            for (const resolve of waiters) {
                resolve(processed);
            }
        }
    }
}
