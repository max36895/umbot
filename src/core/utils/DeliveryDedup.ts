import { hash } from 'node:crypto';
import type { IAckEarly, IPlatformAdapter, TBotContent } from '../interfaces/IBot';

/** Сколько ID доставок помнит дедупликация вебхуков (старые вытесняются). */
const DELIVERY_CACHE_SIZE = 10_000;
/**
 * Сколько помнится ID доставки, мс. Платформы повторяют доставку через секунды
 * или минуты (MAX — через 60 с, затем с множителем 2.5), час покрывает эти повторы.
 */
const DELIVERY_CACHE_TTL = 60 * 60 * 1000;
/** Ответ, которым ядро подтверждает или отклоняет повтор доставки. */
export interface IDeliveryResponse {
    statusCode: number;
    body: TBotContent;
    headers?: Record<string, string>;
}

/**
 * Принятая доставка вебхука (см. {@link DeliveryDedup.accept}).
 */
export interface IDelivery {
    /** Платформа доставки */
    platform: string;
    /** Ключ доставки внутри платформы: ID (подписанный вебхук) или хэш тела/события */
    key: string;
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

/**
 * Повтор доставки, который не обрабатывается заново: ядро отвечает платформе
 * готовым ответом. `respond: null` — клиент уже отключился, отвечать не нужно.
 */
export interface IDuplicateDelivery {
    duplicate: true;
    respond: IDeliveryResponse | null;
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
export class DeliveryDedup {
    /**
     * Принятые доставки вебхуков: платформа → ключ доставки. Повтор той же доставки
     * (платформа не дождалась ответа) подтверждается без повторного выполнения логики.
     */
    readonly #deliveries = new Map<string, Map<string, IDelivery>>();

    /**
     * Доставки в порядке поступления (кольцевой буфер на DELIVERY_CACHE_SIZE):
     * старейшая вытесняется за O(1). Обход Map с начала после удалений проходит
     * «дыры» хэш-таблицы V8 и стоил O(ёмкости) на каждый запрос.
     */
    readonly #deliveryRing: (IDelivery | undefined)[] = [];
    #deliveryHead = 0;
    #deliveryCount = 0;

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
    setDeliveryAck(delivery: IDelivery | null, ack: IAckEarly): void {
        if (!delivery) {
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
    ): Promise<TDeliveryOutcome | 'aborted'> {
        if (signal?.aborted) {
            return Promise.resolve('aborted');
        }
        if (delivery.outcome !== undefined) {
            return Promise.resolve(delivery.outcome);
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
     * Запоминает новую доставку и вытесняет истёкшие и лишние (сверх
     * DELIVERY_CACHE_SIZE) — старейшие по кольцевому буферу, за O(1).
     * @param platform Платформа
     * @param key Ключ доставки
     * @returns Новая доставка
     */
    #register(platform: string, key: string): IDelivery {
        const now = Date.now();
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
            if (old.expiresAt > now && this.#deliveryCount < DELIVERY_CACHE_SIZE) {
                break;
            }
            const oldMap = this.#deliveries.get(old.platform);
            if (oldMap?.get(old.key) === old) {
                oldMap.delete(old.key);
            }
            ring[this.#deliveryHead] = undefined;
            this.#deliveryHead = (this.#deliveryHead + 1) % DELIVERY_CACHE_SIZE;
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
        ring[(this.#deliveryHead + this.#deliveryCount) % DELIVERY_CACHE_SIZE] = delivery;
        this.#deliveryCount++;
        return delivery;
    }

    /**
     * Сообщает исход обработки доставки повторам, которые его ждут. После сбоя сервера
     * доставка забывается, чтобы её повтор обработался заново.
     * @param delivery Доставка из {@link accept}
     * @param processed `false` — сбой сервера (ответ-отказ)
     */
    finish(delivery: IDelivery | null, processed: boolean): void {
        if (!delivery) {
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
