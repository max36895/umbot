import { getCrypto } from '../../utils/lazyModule';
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
 * Предел тела одного ответа, который дедупликация сохраняет для повтора, байт.
 * Протокольные ответы заметно меньше (Telegram — 4 КБ, Discord — около 2 КБ,
 * Slack-блоки — до ~50 КБ); более крупный ответ не кэшируется, повтор получит
 * 503 и обработается заново.
 */
const DELIVERY_RESPONSE_MAX_ENTRY_BYTES = 64 * 1024;

/**
 * Бюджет памяти на ответы с содержимым по умолчанию, байт. Ответ `200 ok`
 * бюджет не занимает: для ack-протоколов поведение и память прежние.
 */
export const DELIVERY_RESPONSE_BUDGET_DEFAULT = 16 * 1024 * 1024;

/**
 * Верхняя граница настраиваемого бюджета: 256 МиБ. Больше не имеет смысла —
 * это уже не окно повторов, а архив сообщений.
 */
const DELIVERY_RESPONSE_BUDGET_MAX = 256 * 1024 * 1024;

/**
 * Протокольное подтверждение ack-платформ. Общая неизменяемая константа:
 * ответ `200 ok` не занимает бюджет и не требует снимка на каждом вебхуке.
 */
const DELIVERY_OK_RESPONSE = Object.freeze({
    statusCode: 200,
    body: 'ok',
});

/**
 * Предел повторов одной доставки, ожидающих исхода. Исходный handler может
 * зависнуть, а удерживаемые клиентом повторы — накапливаться. Сверх предела
 * повтор получает временный отказ без постановки в очередь.
 */
const MAX_DELIVERY_WAITERS = 16;

type TDeliveryResponseHead = Pick<IDeliveryResponse, 'statusCode' | 'headers'>;

/** JSON, подготовленный для HTTP-ответа встроенной дедупликации. @internal */
export interface ISerializedDeliveryResponse extends TDeliveryResponseHead {
    json: string;
}

type TDeliverySnapshot =
    (TDeliveryResponseHead & { body: string | null }) | ISerializedDeliveryResponse;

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
     * Ответ, отправленный платформе. Повтор получает его без повторного запуска
     * логики. `null` — ответ не сохранён (не поместился в бюджет или не
     * сериализуется): повтор получит 503 и обработается заново.
     */
    response: TDeliverySnapshot | null;
    /** Сколько байт ответ занимает в бюджете (ответ `200 ok` — 0). */
    responseBytes: number;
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
    return getCrypto().hash(
        'sha1',
        typeof body === 'string' ? body : JSON.stringify(body),
        'base64',
    );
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
    /** Бюджет ответов, прочитанный из конфигурации при первой доставке. */
    #responseBudget: number | null = null;
    /** Сколько байт ответов сейчас занято (ответы `200 ok` не считаются). */
    #responseBytes = 0;
    /** Об исчерпании бюджета ответов предупреждаем один раз за процесс. */
    #warnedResponseBudget = false;
    /** О слишком крупном ответе предупреждаем один раз за процесс. */
    #warnedOversize = false;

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
     * Бюджет памяти на ответы с содержимым: `appConfig.deliveryDedupResponseBytes`
     * или значение по умолчанию. Неверное значение не ломает дедупликацию.
     * @returns Бюджет в байтах
     */
    #resolveResponseBudget(): number {
        if (this.#responseBudget !== null) {
            return this.#responseBudget;
        }
        const configured = this.#appContext?.appConfig.deliveryDedupResponseBytes;
        if (
            configured !== undefined &&
            (!Number.isInteger(configured) ||
                configured < 0 ||
                configured > DELIVERY_RESPONSE_BUDGET_MAX)
        ) {
            this.#appContext?.logWarn(
                `DeliveryDedup: deliveryDedupResponseBytes=${String(configured)} — нужно целое число ` +
                    `от 0 до ${DELIVERY_RESPONSE_BUDGET_MAX}; используется значение по умолчанию ` +
                    `(${DELIVERY_RESPONSE_BUDGET_DEFAULT}).`,
            );
        } else if (configured !== undefined) {
            this.#responseBudget = configured;
            return configured;
        }
        this.#responseBudget = DELIVERY_RESPONSE_BUDGET_DEFAULT;
        return this.#responseBudget;
    }

    /**
     * Предупреждает, что бюджет ответов исчерпан: новые ответы с содержимым
     * не сохраняются, их повторы будут обработаны заново. Один раз за процесс.
     * Бюджет `0` — осознанное отключение, а не исчерпание, поэтому молчим.
     * @param budget Действующий бюджет, байт
     */
    #warnResponseBudget(budget: number): void {
        if (budget <= 0 || this.#warnedResponseBudget) {
            return;
        }
        this.#warnedResponseBudget = true;
        this.#appContext?.logWarn(
            `DeliveryDedup: бюджет ответов для повторов исчерпан (${budget} байт) — новые ответы ` +
                'с содержимым не сохраняются, их повторы получат 503 и обработаются заново. ' +
                'Увеличьте appConfig.deliveryDedupResponseBytes или подключите общий провайдер ' +
                'через bot.setCoordination().',
        );
    }

    /** Предупреждает один раз, что ответ не помещается в предел одной записи. */
    #warnOversize(): void {
        if (this.#warnedOversize) {
            return;
        }
        this.#warnedOversize = true;
        this.#appContext?.logWarn(
            `DeliveryDedup: ответ больше ${DELIVERY_RESPONSE_MAX_ENTRY_BYTES} байт не сохраняется — ` +
                'его повтор получит 503 и обработается заново. Для повторов с содержимым ' +
                'ответ должен быть меньше этого предела.',
        );
    }

    /**
     * Сохраняет точный JSON HTTP-ответа или сериализует тело для serverless и responseCb.
     * Строковый снимок не зависит от дальнейших изменений исходного объекта.
     * @param response Ответ, отправленный платформе
     * @returns Снимок и размер или `null`, если ответ не сериализуется/слишком велик
     */
    #snapshotResponse(
        response: IDeliveryResponse | ISerializedDeliveryResponse,
    ): { response: TDeliverySnapshot; bytes: number } | null {
        let snapshot: TDeliverySnapshot;
        let bytes: number;
        try {
            const { statusCode } = response;
            let text: string | null;
            if ('json' in response) {
                text = response.json;
                snapshot = response.headers ? { statusCode, json: text } : response;
            } else if (typeof response.body === 'string' || response.body === null) {
                text = response.body;
                snapshot = { statusCode, body: text };
            } else {
                const json = JSON.stringify(response.body);
                if (json === undefined) {
                    return null;
                }
                text = json;
                snapshot = { statusCode, json };
            }
            bytes = Buffer.byteLength(text ?? 'null');
            if (response.headers) {
                snapshot.headers = { ...response.headers };
                bytes += Buffer.byteLength(JSON.stringify(snapshot.headers));
            }
        } catch {
            return null;
        }
        if (bytes > DELIVERY_RESPONSE_MAX_ENTRY_BYTES) {
            this.#warnOversize();
            return null;
        }
        return { response: snapshot, bytes };
    }

    /**
     * Ответ `200 ok` без заголовков — протокольное подтверждение ack-платформ.
     * Он не занимает бюджет ответов и сохраняется всегда.
     * @param response Снимок ответа
     * @returns true для дефолтного подтверждения
     */
    #isDefaultResponse(response: IDeliveryResponse | ISerializedDeliveryResponse): boolean {
        return (
            response.statusCode === 200 &&
            'body' in response &&
            response.body === 'ok' &&
            !response.headers
        );
    }

    /**
     * HTTP без колбэка получает готовый JSON. Для serverless и responseCb
     * восстанавливаем из снимка отдельное логическое тело.
     * @param response Сохранённый ответ
     * @param replayAsHttp Отправка обычным HTTP-транспортом
     * @returns Копия ответа
     */
    #copyResponse(response: TDeliverySnapshot, replayAsHttp: boolean): IDeliveryResponse {
        if ('json' in response && replayAsHttp) {
            return {
                statusCode: response.statusCode,
                body: response.json,
                headers: { 'Content-Type': 'application/json', ...response.headers },
            };
        }
        return {
            statusCode: response.statusCode,
            body:
                'json' in response
                    ? (JSON.parse(response.json) as IDeliveryResponse['body'])
                    : response.body,
            ...(response.headers ? { headers: { ...response.headers } } : {}),
        };
    }

    /**
     * Освобождает бюджет ответа записи. Идемпотентно: повторный вызов ничего не меняет.
     * @param delivery Запись доставки
     */
    #releaseResponseBytes(delivery: IDelivery): void {
        if (delivery.responseBytes === 0) {
            return;
        }
        this.#responseBytes -= delivery.responseBytes;
        if (this.#responseBytes < 0) {
            this.#responseBytes = 0;
        }
        delivery.responseBytes = 0;
    }

    /**
     * Удаляет запись доставки и освобождает её ответ в бюджете.
     * @param delivery Запись доставки
     */
    #forget(delivery: IDelivery): void {
        const byPlatform = this.#deliveries.get(delivery.platform);
        if (byPlatform?.get(delivery.key) === delivery) {
            byPlatform.delete(delivery.key);
        }
        this.#releaseResponseBytes(delivery);
        // Снимок тела может быть большим: снимаем ссылку сразу, не дожидаясь,
        // пока кольцевой буфер дойдёт до вытесненной записи.
        delivery.response = null;
    }

    /**
     * Помечает ответ невоспроизводимым: повтор получит 503 и обработается
     * заново. Запись удаляется, чтобы следующий повтор начал с чистого листа.
     * @param delivery Запись доставки
     */
    #markUnreplayable(delivery: IDelivery): void {
        this.#forget(delivery);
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
     * @param replayAsHttp Повтор можно отправить сохранёнными JSON-байтами
     * @returns Доставка, исход которой нужно сообщить через {@link finish};
     *   `null` — адаптер не даёт ID; {@link IDuplicateDelivery} — повтор,
     *   отвечать готовым ответом без обработки
     */
    accept(
        adapter: IPlatformAdapter,
        query: unknown,
        body: string | object,
        signal?: AbortSignal | (() => AbortSignal),
        replayAsHttp = false,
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
        return this.#acceptKey(adapter.platformName, key, signal, replayAsHttp);
    }

    #acceptKey(
        platform: string,
        key: string,
        signal?: AbortSignal | (() => AbortSignal),
        replayAsHttp = false,
    ): IDelivery | IDuplicateDelivery | Promise<IDelivery | IDuplicateDelivery> {
        const existing = this.#deliveries.get(platform)?.get(key);
        if (existing !== undefined) {
            const now = Date.now();
            if (existing.expiresAt > now) {
                return this.#wait(platform, key, existing, signal, now, replayAsHttp);
            }
            return this.#register(platform, key, now);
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
        signal: AbortSignal | (() => AbortSignal) | undefined,
        initialNow: number,
        replayAsHttp: boolean,
    ): Promise<IDelivery | IDuplicateDelivery> {
        let current: IDelivery | undefined = existing;
        let now: number | undefined = initialNow;
        while (current) {
            const checkedAt = now ?? Date.now();
            now = undefined;
            if (current.expiresAt <= checkedAt) {
                // Запись истекла, пока шло ожидание: обрабатываем как первую.
                return this.#register(platform, key, checkedAt);
            }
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
                // Исходный запрос обработан — повтор получает тот же ответ.
                const ack = current.ackEarly;
                if (ack) {
                    return { duplicate: true, respond: this.#ackResponse(ack) };
                }
                if (current.response) {
                    return {
                        duplicate: true,
                        respond: this.#copyResponse(current.response, replayAsHttp),
                    };
                }
                // Ответ не сохранён (слишком большой/бюджет/не сериализуется):
                // подменять его на `ok` нельзя. 503 просит платформу повторить;
                // запись уже удалена, следующий повтор обработает запрос заново.
                this.#forget(current);
                return {
                    duplicate: true,
                    respond: { statusCode: 503, body: 'Service Unavailable' },
                };
            }
        }
        // Запись вытеснена из Map, пока повтор ждал исход: обрабатываем как первую.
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
     * @param now Момент регистрации, если он уже прочитан при проверке TTL
     * @returns Новая доставка
     */
    #register(platform: string, key: string, now: number = Date.now()): IDelivery {
        const maxEntries = this.#resolveMaxEntries();
        if (this.#deliveryRing === null) {
            this.#deliveryRing = new Array<IDelivery | undefined>(maxEntries);
        }
        let byPlatform = this.#deliveries.get(platform);
        if (byPlatform === undefined) {
            byPlatform = new Map();
            this.#deliveries.set(platform, byPlatform);
        } else {
            // Истёкшая запись могла ещё лежать в Map до обхода кольца: её ответ
            // нужно освободить в бюджете сразу, а не ждать вытеснения.
            const expired = byPlatform.get(key);
            if (expired !== undefined) {
                this.#forget(expired);
            }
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
            // Освобождаем ответ и удаляем запись из Map, только если она ещё
            // указывает на эту доставку: бюджет считает все записи кольцевого
            // буфера, а не только Map.
            this.#forget(old);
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
            response: null,
            responseBytes: 0,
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
     *
     * `response` — ответ, который ядро отправило платформе. Встроенная реализация
     * сохраняет его снимок в пределах бюджета; провайдер может сохранить ответ
     * в общем хранилище. `null` — ответ невоспроизводим: повтор получит 503.
     * @param delivery Доставка из {@link accept}
     * @param processed `false` — сбой сервера (ответ-отказ)
     * @param response Ответ платформе; `undefined` — считать его `200 ok` (совместимость)
     */
    finish(
        delivery: IDeliveryHandle | null,
        processed: boolean,
        response?: IDeliveryResponse | ISerializedDeliveryResponse | null,
    ): void {
        if (!delivery || !isOwnDelivery(delivery)) {
            return;
        }
        if (!processed) {
            this.#forget(delivery);
            delivery.outcome = false;
            this.#resolveWaiters(delivery, false);
            return;
        }
        const actual = response === undefined ? DELIVERY_OK_RESPONSE : response;
        if (actual === null) {
            this.#markUnreplayable(delivery);
        } else if (actual === DELIVERY_OK_RESPONSE || this.#isDefaultResponse(actual)) {
            // Горячий путь ack-платформ: без снимка и без бюджета.
            this.#releaseResponseBytes(delivery);
            delivery.response = DELIVERY_OK_RESPONSE;
        } else {
            const snapshot = this.#snapshotResponse(actual);
            if (snapshot === null) {
                this.#markUnreplayable(delivery);
            } else {
                const tracked =
                    this.#deliveries.get(delivery.platform)?.get(delivery.key) === delivery;
                if (!tracked) {
                    // Запись вытеснена, пока handler ещё выполнялся: её уже нет
                    // в буфере, поэтому ответ нужен только ожидающим повторам
                    // и не должен занимать бюджет.
                    this.#releaseResponseBytes(delivery);
                    delivery.response = snapshot.response;
                } else {
                    const bytes = snapshot.bytes;
                    const budget = this.#resolveResponseBudget();
                    if (bytes > 0 && this.#responseBytes + bytes > budget) {
                        this.#warnResponseBudget(budget);
                        this.#markUnreplayable(delivery);
                    } else {
                        // finish вызывается один раз, но повторный вызов не должен
                        // терять учёт бюджета: старый ответ сначала освобождаем.
                        this.#releaseResponseBytes(delivery);
                        delivery.response = snapshot.response;
                        delivery.responseBytes = bytes;
                        this.#responseBytes += bytes;
                    }
                }
            }
        }
        delivery.outcome = true;
        this.#resolveWaiters(delivery, true);
    }

    /**
     * Будит ожидающих повторов исходом обработки.
     * @param delivery Запись доставки
     * @param processed Исход: `true` — обработана, `false` — сбой сервера
     */
    #resolveWaiters(delivery: IDelivery, processed: boolean): void {
        const waiters = delivery.waiters;
        if (waiters !== null) {
            delivery.waiters = null;
            for (const resolve of waiters) {
                resolve(processed);
            }
        }
    }
}
