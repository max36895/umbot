import type { IAttachment } from './IAttachment';
/**
 * Интерфейсы и типы для работы с приложением.
 * Определяют основные контракты и структуры данных для взаимодействия
 */

import { AppContext } from '../AppContext';
import type { BotController, IControllerApi } from '../../controller';
import { IncomingHttpHeaders, IncomingMessage, type ServerResponse } from 'node:http';
import {
    IButtonType,
    Buttons,
    IButtonOptions,
    IImageType,
    ISound,
    TButtonPayload,
} from '../../components';
import { IModelRes, TQueryCb, IQuery, IQueryData, IDbTableSchema } from '../../models';
import { Bot } from '../Bot';
import type { TEventType } from '../events';
import type { BotPlatformError } from '../utils/errors';
import type { TAppType } from './IAppContext';

/**
 * Тип содержимого запроса к голосовому навыку или боту
 * Определяет возможные форматы данных, которые могут быть переданы навыку/боту
 *
 * @remarks
 * Возможные значения:
 * - string: JSON или текстовое содержимое запроса
 *   ```ts
 *   const content: TBotContent = '{"text": "Привет мир!"}';
 *   ```
 * - object: Уже распарсенный объект запроса
 *   ```ts
 *   const content: TBotContent = { request: { command: 'Привет' } };
 *   ```
 * - null: Пустой запрос или ошибка
 *   ```ts
 *   const content: TBotContent = null; // запрос не содержит данных
 *   ```
 */
export type TBotContent = object | string | null;

/**
 * Тип авторизационного токена.
 * Определяет формат данных для авторизации пользователя
 *
 * @remarks
 * Возможные значения:
 * - string: Валидный токен авторизации
 *   ```ts
 *   const auth: TBotAuth = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...';
 *   ```
 * - null: Пользователь не авторизован или авторизация не требуется
 *   ```ts
 *   const auth: TBotAuth = null; // авторизация отсутствует
 *   ```
 */
export type TBotAuth = string | null;

/**
 * Интерфейс для базового ответа
 */
export interface IBotResponse {
    /**
     * Статус код ответа.
     *  - 200 в случае успеха
     *  - 400 если запрос пустой/некорректный или адаптер не смог его разобрать
     *    (`BotBadRequestError`); ошибки обработки дают 500
     *  - 401 при неверном токене/подписи вебхука
     *  - 404 если платформа вернула 'notFound'
     *  - 413 если тело запроса превышает лимит
     *  - 500 в случае ошибки самого сервера
     *  - 503 если бот закрывается и новые запросы не принимает
     */
    statusCode: number;
    /**
     * Содержимое, которое необходимо отобразить
     */
    body: string | object;
    /**
     * Дополнительные HTTP-заголовки ответа. Ответы ингресса (challenge-echo
     * протокола, ответы форм) могут требовать собственных заголовков.
     */
    headers?: Record<string, string>;
}

/**
 * Интерфейс для состояния, которое придет в пользовательском обработчике ответа
 */
export interface IBotResponseState extends IBotResponse {
    /**
     * Базовый метод для отправки ответа
     * @param {ServerResponse} res - Объект ответа HTTP-сервера
     * @param {IBotResponse} state - Состояние ответа фреймворка
     */
    defaultSend: (res: ServerResponse, state: IBotResponse) => void;
}

/**
 * Тип для пользовательской обработки запроса
 * @param reg - Объект входящего запроса (IncomingMessage или совместимый)
 * @param res - Объект ответа (ServerResponse или совместимый)
 * @param state Состояние выполненного запроса
 * @returns Тип возврата — `void`: синхронный результат (например, `res.end()`) допустим,
 *   а возвращённый промис фреймворк дожидается в `close()`.
 *   При повторной доставке колбэк вызывается снова с сохранённым состоянием ответа,
 *   без повторной обработки запроса: результат должен быть детерминированным.
 * @example const responseCb: TBotResponseCb = (_req, res, state) => state.defaultSend(res, state);
 */
export type TBotResponseCb = (
    reg: IncomingMessage,
    res: ServerResponse,
    state: IBotResponseState,
) => void;

/**
 * Запрос HTTP-ингресса: то, что адаптер видит ДО любого разбора тела.
 * Нужен протоколам, где стандартного POST JSON недостаточно: подпись по сырым
 * байтам, form-urlencoded и GET-challenge. Алгоритм подписи и формат
 * подтверждения определяет адаптер по протоколу своей платформы.
 * @example const request: IIngressRequest = { method: 'POST', url: '/', headers: {}, rawBodyBuffer: Buffer.from('{}'), rawBody: '{}' };
 */
export interface IIngressRequest {
    /** HTTP-метод запроса (`GET`, `POST`, …) */
    method: string;
    /** URL запроса как пришёл, включая query-строку — для GET-challenge */
    url: string;
    /** HTTP-заголовки запроса (как отдаёт Node, имена в нижнем регистре) */
    headers: IncomingHttpHeaders;
    /**
     * Тело запроса — исходные байты без преобразований. Подписи считаются от них:
     * повторное кодирование строки не всегда восстанавливает исходные байты.
     */
    rawBodyBuffer: Buffer;
    /** То же тело, декодированное как UTF-8 — для разбора JSON/form */
    rawBody: string;
}

/**
 * Ответ ингресса, завершающий HTTP-запрос на месте. Используется для
 * проверки адреса (challenge-echo), отказов
 * по подписи (401/403) и других ответов, после которых логика не выполняется.
 * Дедупликация на этом пути не участвует: delivery нет.
 * @example const ack: IIngressAck = { statusCode: 200, body: 'challenge' };
 */
export interface IIngressAck {
    /** Статус ответа; по умолчанию 200 */
    statusCode?: number;
    /** Тело ответа; по умолчанию `'ok'` */
    body?: TBotContent;
    /** Дополнительные заголовки ответа */
    headers?: Record<string, string>;
}

/**
 * Результат `handleIngress`: либо разобранный payload, продолжающий обычный
 * pipeline (дедупликация → `run` → ответ), либо ответ, завершающий HTTP-запрос.
 * @example const result: IIngressResult = { query: { message: 'test' } };
 */
export type IIngressResult =
    | {
          /** Разобранный адаптером payload (уже после проверки подписи) */
          query: TBotContent;
          ack?: never;
      }
    | {
          /** Ответ, завершающий HTTP-запрос: логика не выполняется */
          ack: IIngressAck;
          query?: never;
      };

/**
 * Раннее HTTP-подтверждение: адаптер разрешает ядру ответить платформе до
 * завершения обработки запроса. Отличается от `sendInInit`: то пропускает
 * обработку целиком (ответ — готовый shortcut), а `ackEarly` лишь подтверждает
 * приём — turn продолжается, и его результат доставляется платформе native-способом
 * отдельным API-вызовом или другим способом, предусмотренным протоколом.
 * Разрешение — всегда за адаптером и только для конкретного запроса:
 * адаптеры, которым ответ нужен в теле вебхука, раннее подтверждение не объявляют.
 *
 * Устанавливается адаптером в `setQueryData` через
 * `controller.platformOptions.ackEarly`.
 * @example const ack: IAckEarly = { when: 'deadline', body: '' };
 */
export interface IAckEarly {
    /**
     * `'now'` — подтвердить сразу после разбора запроса. `'deadline'` — подтвердить
     * не раньше целевого момента дедлайна ({@link IPlatformAdapter.getAckDeadline},
     * `webhookAckTimeout`); если к дедлайну верификация не пройдена или дескриптор
     * не появился, успешное подтверждение ради таймера не отправляется.
     */
    when: 'now' | 'deadline';
    /** Статус ответа; по умолчанию 200 */
    statusCode?: number;
    /** Тело ответа; по умолчанию `'ok'` */
    body?: TBotContent;
    /** Дополнительные заголовки ответа */
    headers?: Record<string, string>;
}

/**
 * Разделение batch-конверта: одно HTTP-тело содержит несколько логических событий.
 * Подпись всегда проверяется по исходному конверту ДО разделения; проверять
 * подписи фрагментов вместо исходного тела нельзя.
 * @example const split: ISplitDeliveryResult = { events: [{ id: '1' }], ack: { when: 'now', body: '' } };
 */
export interface ISplitDeliveryResult {
    /** Логические события конверта */
    events: unknown[];
    /**
     * Раннее подтверждение КОНВЕРТА. Адаптер определяет его явно после
     * верификации и разбора структуры — не по первому событию. Отсутствует →
     * ранний ack конверта запрещён. Внутри пачки per-request `ackEarly`
     * событий для HTTP-ответа не используется: envelope уже подтверждён.
     */
    ack?: IAckEarly;
}

/**
 * Ответ-отказ: сигнал платформе «доставку не приняли, повторите» — для
 * batch-события с временной ошибкой и других временных отказов доставки. По умолчанию ядро отвечает 500.
 * @example const refusal: IWebhookRefusal = { statusCode: 503, body: 'retry' };
 */
export interface IWebhookRefusal {
    /** Статус отказа; по умолчанию 500 */
    statusCode?: number;
    /** Тело отказа; по умолчанию `'Internal Server Error'` */
    body?: TBotContent;
}

/**
 * Параметры запуска long polling ({@link Bot.startPolling}).
 * Настройки конкретной платформы задаются опциями её адаптера
 * (например, `telegram_delete_webhook` у `TelegramAdapter`).
 * @example
 * ```ts
 * await bot.startPolling({ platforms: ['telegram'] });
 * ```
 */
export interface IPollingOptions {
    /**
     * Платформы, для которых запустить polling. По умолчанию — все подключённые
     * адаптеры, реализующие `getUpdates`.
     */
    platforms?: string[];
}

/**
 * Интерфейс для плагина в виде объекта.
 */
export interface IPlugin {
    /**
     * Метод инициализации плагина.
     * Вызывается один раз при подключении через `bot.use()`.
     * @param appContext Контекст приложения
     * @param bot Основной класс приложения
     */
    init: (appContext: AppContext, bot: Bot) => void;
    /**
     * Метод, который вызывается при уничтожении плагина: `bot.clearUse()` или
     * `bot.close()`. Замена DB-адаптера также вызывает его через
     * `BaseDbAdapter.init()`; повторная регистрация платформенного адаптера
     * под тем же именем старый экземпляр не уничтожает. Асинхронная очистка
     * возвращается промисом: `close()` дожидается его завершения, ошибка
     * логируется и не отменяет завершение остальных плагинов.
     * @param bot Основной класс приложения
     */
    destroy: (bot: Bot) => void | Promise<void>;
}

/**
 * Возвращаемый результат после инициализации плагина.
 * Возвращает либо void, либо функция, которая будет вызвана после уничтожения.
 * Функция очистки может быть асинхронной — `close()` дожидается её промиса.
 */
export type TPluginFnResult = void | ((bot: Bot) => void | Promise<void>);

/**
 * Тип для плагина в виде функции.
 * Должен иметь свойство `isPlugin = true` для отличия от обычных функций.
 */
export interface IPluginFn {
    /**
     * Инициализация плагина; вызывается в `bot.use()`.
     * Возвращённая функция очистки вызывается при уничтожении (`clearUse`/`close`).
     *
     * @example
     * ```ts
     * import { Bot, createPlugin } from 'umbot';
     *
     * const myPlugin = createPlugin((appContext) => {
     *     // Логика инициализации
     *     return () => {
     *         // Очистка при уничтожении
     *     };
     * });
     *
     * const application = new Bot();
     * application.use(myPlugin); // именно плагин, а не middleware
     * ```
     * @param appContext Контекст приложения
     * @param bot Основной класс приложения
     */
    (appContext: AppContext, bot: Bot): TPluginFnResult;

    /**
     * Флаг, говорящий о том, что функция является плагином
     */
    isPlugin: boolean;
}

/**
 * Объединённый тип для любого плагина.
 */
export type TPlugin = IPlugin | IPluginFn;

/**
 * Интерфейс для адаптеров платформы (Алиса, SmartApp, Telegram, VK и др.).
 *
 * Обеспечивает унификацию обработки запросов от разных платформ.
 * Реализуется как плагин (`IPlugin`) и регистрируется в приложении.
 */
export interface IPlatformAdapter<TQuery = unknown> extends IPlugin {
    /**
     * Имя http-заголовка, в котором платформа передаёт подпись/секрет вебхука.
     *
     * Заполняется адаптером для подписи в http-заголовке. Для проверки в теле
     * или собственном ingress поле не обязательно: адаптер явно заявляет
     * поддержку и включение проверки через методы ниже.
     * Используется ядром для предупреждения при старте о вебхуке без защиты.
     */
    signatureName?: string;
    /**
     * Возвращает, включена ли проверка подписи вебхука для этой платформы
     * с текущей конфигурацией (секрет задан).
     *
     * Используется ядром в `bot.start()` для предупреждения о вебхуке, который
     * принимает запросы платформы без проверки подлинности. Адаптеры платформ
     * с подписью переопределяют метод: базовая реализация считает проверку
     * включённой при заданных `tokens[platform].token` и `signatureName`
     * при проверке секрета или подписи в HTTP-заголовке.
     */
    isSignatureCheckEnabled?: () => boolean;
    /**
     * Умеет ли платформа подписывать вебхук (секрет в заголовке или в теле).
     *
     * `bot.start()` различает выключенную проверку подписи и отсутствие
     * заявленной проверки источника. `BasePlatform` отвечает `true`, если задан `signatureName`
     * или переопределён `isSignatureCheckEnabled`. Без метода (прямая реализация
     * интерфейса) ядро судит по тем же признакам.
     *
     * @returns `true`, если у платформы есть механизм подписи вебхука
     *
     * @example
     * ```ts
     * class MyAdapter extends BasePlatformAdapter {
     *     // Протокол платформы принимает вебхуки без подписи.
     *     isSignatureSupported(): boolean {
     *         return false;
     *     }
     * }
     * ```
     */
    isSignatureSupported?: () => boolean;
    /**
     * Уникальный ID доставки вебхука — для дедупликации повторов.
     *
     * Мессенджеры повторяют доставку, если не получили 2xx вовремя. Ядро помнит ID
     * принятых доставок (в памяти процесса, 1 час) и на повтор отвечает сохранённым
     * ответом (для ack-протоколов — `200 ok`), не запуская логику повторно. Ответ
     * с содержимым сохраняется в пределах `deliveryDedupResponseBytes`; если он
     * не помещается, ожидающий повтор получает `503`. Повтор, пришедший во время
     * обработки исходного запроса, ждёт его исхода и обрабатывается заново, если
     * исходный упал с 500. При включённой проверке подписи ключ — ID доставки;
     * без неё — хэш тела, поэтому поддельный запрос с угаданным ID не заблокирует
     * настоящий апдейт.
     *
     * Реализуйте и для ответов с содержимым (Telegram `telegram_webhook_reply`, Discord/Slack-like):
     * ядро воспроизведёт ответ. `null` возвращайте, только если ответ принципиально
     * невоспроизводим (одноразовый токен, поток) — тогда повтор выполнит handler заново.
     * Голосовым платформам метод не нужен.
     *
     * @param query - разобранное тело запроса или отдельное событие после `splitDelivery`
     * @returns ID доставки или `null`, если в запросе его нет
     *
     * @example
     * ```ts
     * getDeliveryId(query: IMyUpdate): string | null {
     *     return query.update_id === undefined ? null : String(query.update_id);
     * }
     * ```
     */
    getDeliveryId?: (query: TQuery) => string | null;
    /**
     * Вход нестандартного формата: подпись по сырым байтам, form-urlencoded,
     * GET-challenge. Ядро вызывает метод до любого разбора тела — только для
     * GET/POST (прочие методы отклоняются) и после проверки лимита размера.
     *
     * Контракт:
     * - `null` — строго «это другой маршрут/протокол»: ядро пробует следующий
     *   ingress-адаптер, затем обычный JSON-путь. Запрос, распознанный адаптером,
     *   но не прошедший проверку подписи, — НЕ `null`: верните
     *   `{ ack: { statusCode: 401 } }`, иначе чужой протокол получит доступ
     *   к legacy-пути;
     * - `{ ack }` — ингресс заканчивается на месте (challenge-echo, 401/403);
     *   логика и дедупликация не выполняются;
     * - `{ query }` — payload разобран (подпись уже проверена по
     *   `rawBodyBuffer`), продолжается обычный pipeline: дедупликация → `run` →
     *   `getContent` → HTTP-ответ. `isCorrectQuery` ядро на этом пути не вызывает —
     *   верификация выполняется ровно один раз, здесь.
     *
     * Метод обязателен только для протоколов с нестандартным входом; JSON-платформам
     * достаточно `isPlatformOnQuery` + `isCorrectQuery`.
     *
     * @param request Запрос до разбора: сырые байты, заголовки, метод, URL
     * @returns Результат ингресса или `null` — запрос не этого протокола
     *
     * @example
     * ```ts
     * async handleIngress(request: IIngressRequest): Promise<IIngressResult | null> {
     *     if (!request.headers['x-my-signature']) return null; // не мой протокол
     *     if (!this.#verify(request.rawBodyBuffer, request.headers)) {
     *         return { ack: { statusCode: 401 } }; // распознан, но подпись неверна
     *     }
     *     if (request.method === 'GET') {
     *         return { ack: { statusCode: 200, body: challengeOf(request.url) } };
     *     }
     *     return { query: parseBody(request.rawBody) };
     * }
     * ```
     */
    handleIngress?: (
        request: IIngressRequest,
    ) => IIngressResult | null | Promise<IIngressResult | null>;
    /**
     * Разделение batch-конверта на логические события: одно HTTP-тело несёт
     * несколько событий. Ядро обрабатывает их строго последовательно;
     * дедупликация — по каждому событию
     * (`getDeliveryId(event)` при включённой подписи, иначе хэш содержимого
     * самого события). `getDeliveryId` получает отдельное событие и должен
     * возвращать его стабильный ID, а не общий ID всей пачки.
     *
     * @param query Разобранный конверт (после проверки подписи)
     * @returns События и/или раннее подтверждение конверта; `null`/`undefined` —
     *   конверт не batch, обрабатывать как одно событие
     *
     * @example
     * ```ts
     * splitDelivery(query: IMyWebhook): ISplitDeliveryResult | null {
     *     if (!Array.isArray(query.events)) {
     *         return null;
     *     }
     *     return { events: query.events };
     * }
     * ```
     */
    splitDelivery?: (query: TQuery) => unknown[] | ISplitDeliveryResult | null | undefined;
    /**
     * Предельный срок HTTP-подтверждения платформы, мс.
     *
     * Это отдельное понятие, не связанное с `getResponseTimeout` (тот управляет
     * очередью запросов платформ с ограниченным сроком ответа). Используется вместе с
     * `platformOptions.ackEarly`: при `when: 'deadline'` ядро подтверждает приём
     * раньше дедлайна с запасом; `when: 'now'` также допускается только до границы срока.
     * Конфиг `webhookAckTimeout` дополнительно
     * ограничивает срок (берётся минимум). Без раннего подтверждения метод ни на
     * что не влияет: подтверждение ради таймера не отправляется.
     *
     * @returns Предельный срок в мс или `null`, если платформа не ограничивает
     *
     * @example
     * ```ts
     * class MyAdapter extends BasePlatformAdapter {
     *     // Платформа обрывает соединение, если нет ответа за 3 секунды
     *     getAckDeadline(): number | null {
     *         return 3000;
     *     }
     * }
     * ```
     */
    getAckDeadline?: () => number | null;
    /**
     * Ответ-отказ для платформы: сигнал «доставку не приняли, повторите».
     * Используется, когда batch-событие упало с временной ошибкой (HTTP-ответ ещё
     * не отправлен) и для ошибок доставки, которые адаптер считает временными. По умолчанию ядро отвечает 500.
     *
     * Переопределите сознательно: успешный ответ при ошибке — отказ от
     * восстановления через повторную доставку. Такой вариант нужен, если протокол
     * требует успешного подтверждения даже при отказе прикладной обработки.
     *
     * @returns Статус и тело отказа или `null` — ответ по умолчанию (500)
     *
     * @example
     * ```ts
     * class NoRetryAdapter extends BasePlatformAdapter {
     *     // Протокол не допускает повторов через HTTP-ошибку.
     *     getRetryResponse(): IWebhookRefusal | null {
     *         return { statusCode: 200, body: 'ok' };
     *     }
     * }
     * ```
     */
    getRetryResponse?: () => IWebhookRefusal | null;
    /**
     * Сколько платформа ждёт ответа на запрос, мс.
     *
     * Ядро выполняет запросы одного пользователя по очереди. Если платформа ждёт ответ
     * ограниченное время (Алиса, Маруся, SmartApp), запрос ждёт предыдущий не дольше
     * половины оставшегося времени и затем выполняется параллельно — иначе ответ опоздал бы.
     * `BasePlatform` отвечает `null`: мессенджеры получают ответ через API, и жёсткого
     * срока у них нет.
     *
     * @returns Срок ответа в мс или `null`, если срока нет
     *
     * @example
     * ```ts
     * class MyVoiceAdapter extends BasePlatformAdapter {
     *     // Платформа обрывает запрос через 4 секунды
     *     getResponseTimeout(): number | null {
     *         return 3900;
     *     }
     * }
     * ```
     */
    getResponseTimeout?: () => number | null;
    /**
     * Long polling: один запрос за новыми обновлениями платформы (Telegram `getUpdates`,
     * VK Bots Long Poll, MAX `GET /updates`). Реализуйте, если платформа умеет отдавать
     * обновления по запросу, — тогда бота можно запустить `bot.startPolling()` без
     * публичного HTTPS-адреса.
     *
     * Ядро вызывает метод в цикле и обрабатывает каждое обновление как запрос вебхука,
     * но без проверки подписи: обновление получено от API платформы по токену бота.
     * Позицию чтения (offset, marker, ts) хранит адаптер: следующий вызов должен вернуть
     * обновления после уже отданных. Запрос должен завершаться по `signal` — так
     * `bot.stopPolling()` и `bot.close()` не ждут окончания долгого запроса. Передавайте
     * сигнал через `Request.signal`: `AbortSignal.any()` с этим сигналом в Node 20 копит
     * память, ведь сигнал живёт весь сеанс polling.
     *
     * Временную ошибку (сеть, 5xx) бросайте исключением — ядро повторит вызов с растущей
     * паузой. Если polling невозможен (неверный токен, у бота активен вебхук), запишите
     * причину в лог и верните `null`: ядро остановит цикл этой платформы.
     * @param signal Сигнал остановки polling
     * @returns Обновления в формате тела вебхука платформы, `[]` — новых нет, `null` — остановить polling
     * @example
     * ```ts
     * import { BasePlatformAdapter } from 'umbot/plugins';
     * import { Request } from 'umbot';
     *
     * // Остальные обязательные методы BasePlatformAdapter реализует ваш адаптер.
     * abstract class MyAdapter extends BasePlatformAdapter {
     *     #offset = 0;
     *
     *     async getUpdates(signal: AbortSignal): Promise<unknown[] | null> {
     *         const appContext = this.appContext;
     *         if (!appContext) return null; // адаптер не подключён — токена нет
     *         const request = new Request(appContext);
     *         request.maxTimeQuery = 35_000; // дольше, чем платформа держит запрос (25 с)
     *         request.signal = signal;
     *         const res = await request.send<{ id: number }[]>(
     *             `https://api.example.com/updates?offset=${this.#offset}&timeout=25`,
     *         );
     *         if (res.httpStatus === 401) {
     *             this.appContext?.logError('MyAdapter: неверный токен, polling остановлен.');
     *             return null;
     *         }
     *         if (!res.status || !res.data) {
     *             throw new Error(`HTTP ${res.httpStatus ?? 'нет ответа'}`);
     *         }
     *         const updates = res.data;
     *         if (updates.length) {
     *             this.#offset = updates[updates.length - 1].id + 1;
     *         }
     *         return updates;
     *     }
     * }
     * ```
     */
    getUpdates?: (signal: AbortSignal) => Promise<unknown[] | null>;
    /**
     * Определяет, принадлежит ли входящий запрос данной платформе.
     *
     * Метод проверяет заголовки или структуру тела запроса.
     * Используется для маршрутизации входящих запросов между адаптерами.
     *
     * @param query - входящий запрос (тело или объект)
     * @param headers - HTTP-заголовки (если есть)
     * @returns `true`, если запрос относится к этой платформе, иначе `false`
     *
     * @example
     * ```ts
     * // Telegram узнаёт свой апдейт по полю update_id; секрет вебхука проверяет isCorrectQuery
     * isPlatformOnQuery(query) {
     *   return typeof query === 'object' && query !== null && 'update_id' in query;
     * }
     * ```
     */
    isPlatformOnQuery: (query: TQuery, headers?: Record<string, unknown>) => boolean;
    /**
     * Проверяет полученный запрос от платформы на корректность.
     * Реализация зависит от адаптера, как правило, в чувствительных платформах есть токен,
     * который приходит с запросом, и желательно проверять, что пришедший токен соответствует тому, который сохранён в настройках.
     * @param {TQuery} query - Запрос от платформы. В `webhookHandle` — сырое тело строкой
     *   (от него считается HMAC-подпись)
     * @param {Record<string, unknown>} [headers] - HTTP-заголовки запроса
     * @param {unknown} [parsedQuery] - То же тело, уже разобранное из JSON фреймворком.
     *   Передаётся в `webhookHandle`/`webhookEvent`: адаптеру, которому для проверки нужен
     *   объект (например, секрет в теле), не нужно разбирать JSON второй раз.
     * @returns `true`, если запрос прошёл проверку
     *
     * @example
     * ```ts
     * isCorrectQuery(query, headers, parsedQuery) {
     *   const body = (parsedQuery ?? (typeof query === 'string' ? JSON.parse(query) : query)) as { secret?: string };
     *   const got = Buffer.from(body.secret ?? '');
     *   const expected = Buffer.from(this.secret);
     *   // timingSafeEqual из node:crypto — сравнение секрета за постоянное время
     *   return got.length === expected.length && timingSafeEqual(got, expected);
     * }
     * ```
     */
    isCorrectQuery: (
        query: TQuery,
        headers?: Record<string, unknown>,
        parsedQuery?: unknown,
    ) => boolean;
    /**
     * Инициализирует данные запроса в контроллере приложения.
     *
     * Парсит входящий запрос и заполняет `controller.userCommand`, `controller.payload` и другие поля.
     * Вызывается после подтверждения, что запрос принадлежит этой платформе.
     *
     * @param query - входящий запрос
     * @param controller - контроллер приложения для текущего запроса
     * @returns `false`, если запрос повреждён или не может быть обработан; иначе `true`
     */
    setQueryData: (query: TQuery, controller: BotController) => boolean | Promise<boolean>;
    /**
     * Формирует тело ответа для отправки пользователю.
     *
     * Возвращает платформо-специфичный ответ (например, JSON для Алисы).
     * Для платформ, которые отправляют ответ напрямую (например, Telegram через `sendMessage`),
     * метод может возвращать `{ ok: true }` или аналог.
     *
     * @param controller - контроллер с готовым ответом
     * @param stateData - данные для локального хранилища
     * @returns ответ в формате, понятном платформе
     */
    getContent: (
        controller: BotController,
        stateData?: Record<string, unknown> | null,
    ) => object | string | Promise<object | string>;
    /**
     * Формирует контекст для отправки рейтинга (если поддерживается платформой).
     *
     * Используется только на платформах с поддержкой рейтинга (например, Сбер SmartApp).
     * Метод обязателен, но `BasePlatform` уже даёт реализацию по умолчанию
     * (делегирует `getContent`), поэтому переопределять его нужно только
     * для спец-формата рейтинга.
     *
     * @param controller - контроллер приложения
     * @returns данные для отправки рейтинга
     */
    getRatingContext: (controller: BotController) => object | string | Promise<object | string>;
    /**
     * Устанавливает время начала обработки запроса.
     *
     * Используется для измерения времени отклика (`processingTime`).
     *
     * @param controller - контроллер приложения
     */
    updateTimeStart: (controller: BotController) => void;
    /**
     * Возвращает время обработки запроса в миллисекундах.
     *
     * Основано на разнице между `updateTimeStart` и текущим временем.
     *
     * @param controller - контроллер приложения
     * @returns время обработки в мс
     */
    getProcessingTime: (controller: BotController) => number;
    /**
     * Уникальное имя платформы (например, 'telegram', 'alisa').
     */
    platformName: string;
    /**
     * Универсальные события (`TEventType`), которые адаптер может выставить
     * в `controller.eventType`. Источник знания для валидации `bot.addEvent(...)`:
     * таблица принадлежит адаптеру, поэтому кастомные платформы участвуют
     * в проверке автоматически.
     *
     * Опционально: `BasePlatform` уже объявляет дефолт `['message']`, поэтому
     * наследникам достаточно переопределить поле при поддержке других событий.
     * Отсутствие поля (прямая реализация интерфейса) приравнивается к `['message']`.
     */
    supportedEvents?: readonly TEventType[];
    /**
     * Доступно ли локальное хранилище платформы для этого запроса.
     * Алиса и Маруся отвечают `true`, когда платформа прислала `state`;
     * SmartApp — всегда `true` (внешнее хранилище). Ядро вызывает метод один
     * раз за запрос, результат попадает в `platformOptions.usedLocalStorage`.
     *
     * @param controller - контроллер приложения
     * @returns `true`, если локальное хранилище доступно в этом запросе
     */
    isLocalStorage: (controller: BotController) => boolean;
    /**
     * Получает данные из локального хранилища платформы.
     *
     * @param controller - контроллер приложения
     * @returns данные, сохранённые ранее
     */
    getLocalStorage: <TStorageResult = unknown>(
        controller: BotController,
    ) => TStorageResult | Promise<TStorageResult>;
    /**
     * Сохраняет данные в локальное хранилище платформы.
     *
     * @param data - данные для сохранения
     * @param controller - контроллер приложения
     */
    setLocalStorage: <TStorageData>(
        data: TStorageData,
        controller: BotController,
    ) => void | Promise<void>;
    /**
     * Флаг, указывающий, что платформа голосовая (например, Алиса, Маруся).
     */
    isVoice: boolean;
    /**
     * Генерирует пример входящего запроса для локального тестирования навыка/бота.
     *
     * Используется в инструментах отладки и авто-тестах.
     *
     * @param query - текст запроса
     * @param userId - идентификатор пользователя
     * @param count - счётчик для уникальности
     * @param state - состояние сессии
     * @returns объект, имитирующий входящий запрос платформы
     */
    getQueryExample: (
        query: string,
        userId: string,
        count: number,
        state: Record<string, unknown> | string,
    ) => Record<string, unknown>;

    /**
     * Отправка текста пользователю
     * Этот метод используется для активных рассылок — когда навык или бот инициирует диалог первым (например, уведомление).
     * В данном методе необходимо поддержать отправку результата пользователю.
     * Это необходимо для того, чтобы само приложение смогло продолжить диалог.
     *
     * Если платформа не поддерживает отправку без входящего запроса (как Алиса),
     * оставьте реализацию пустой или верните заглушку.
     * @param userId ID пользователя, которому нужно отправить сообщение
     * @param controllerOrText Контроллер приложения или текст. Для простого текста
     * можно передать строку; для картинки, звука или другого содержимого заполните контроллер.
     */
    send(userId: string | number, controllerOrText: BotController | string): unknown | boolean;

    /**
     * Извлекает идентификатор отправленного сообщения из ответа API платформы.
     * Вызывается `BasePlatform.checkSendResult()` после отправки: ядро берёт
     * первый полученный идентификатор (у медиагрупп последующие вызовы его не
     * перезаписывают). Значение попадает в `controller.platformOptions.sentMessageId`,
     * из которого ядро собирает {@link IMessageRef} для `bot.sendTo()`.
     *
     * Опционален: без метода `sendTo()` не сможет вернуть ссылку на сообщение и
     * вернёт `null` с записью в лог. Реализуйте, если API платформы возвращает
     * идентификатор созданного сообщения.
     *
     * @param result Ответ API платформы из запроса отправки
     * @returns Идентификатор сообщения или `null`, если API его не вернул
     *
     * @example
     * ```ts
     * getSentMessageId(result: unknown): string | number | null {
     *     const r = result as { message_id?: number };
     *     return typeof r?.message_id === 'number' ? r.message_id : null;
     * }
     * ```
     */
    getSentMessageId?(result: unknown): string | number | null;

    /**
     * Уточняет адрес доставленного сообщения после отправки — источник полей
     * {@link IMessageRef}. Нужен адаптерам, которые резолвят адрес при отправке:
     * `sendTo({ userId })` в Slack открывает DM, и `chat.postMessage` возвращает
     * фактический `channel`; без этого ссылка осталась бы с `userId` и последующий
     * `editMessage` не нашёл бы сообщение.
     *
     * Вызывается `BasePlatform.checkSendResult()` только при проактивной отправке
     * (`isProactive`). Возвращаемые поля сливаются с адресом `sendTo()`: `chatId`/
     * `threadId` из ответа API главнее адреса назначения, `userId` сохраняется.
     * `messageId` можно не возвращать, если адаптер реализует {@link getSentMessageId}.
     *
     * @param result Ответ API платформы из запроса отправки
     * @param destination Адрес, по которому отправляли
     * @returns Уточнённые поля ссылки или `null`, если уточнять нечего
     *
     * @example
     * ```ts
     * getSentMessageRef(
     *     result: unknown,
     *     destination: IMessageDestination,
     * ): Partial<IMessageRef> | null {
     *     const chat = result as { channel?: string } | null;
     *     // ts сообщения отдаёт getSentMessageId, здесь — фактический канал.
     *     return chat?.channel ? { chatId: chat.channel } : null;
     * }
     * ```
     */
    getSentMessageRef?(
        result: unknown,
        destination: IMessageDestination,
    ): Partial<IMessageRef> | null;

    /**
     * Предел текста одного сообщения для разбиения длинного ответа.
     *
     * `StreamingReply.finish()` делит финальный текст на части этого размера:
     * первая — правка уже отправленного сообщения (или первый пост), остальные
     * уходят следом. Опционален: без метода (или при `0`) ядро не делит текст —
     * длинный ответ обрезается штатным лимитом платформы, как обычное сообщение.
     * Отказ отправки адаптер отмечает штатно (`sendFailed`/`false`): по этому
     * признаку `finish()` отличает отказ от доставки без ID сообщения. Если
     * адаптер не отдаёт ID (`getSentMessageId`), ссылка на первое сообщение
     * будет `null`, но части финального ответа всё равно уйдут.
     *
     * Верните `0`, если делить текст нельзя без потери форматирования:
     * например, Telegram при включённом `telegram_parse_mode` разрезает
     * HTML/Markdown-сущность и отклоняет сообщение.
     *
     * @returns Лимит в символах или `0`, если разбиение недоступно
     *
     * @example
     * ```ts
     * getMessageTextLimit(): number {
     *     return 4096;
     * }
     * ```
     */
    getMessageTextLimit?(): number;

    /**
     * Изменяет ранее отправленное сообщение — операция {@link Bot.editMessage}.
     * Реализуйте, если API платформы поддерживает редактирование (Telegram
     * `editMessageText`, VK `messages.edit`, MAX edit).
     *
     * Опционален: без метода `bot.editMessage()` бросит ошибку
     * «операция не поддерживается» — молчаливого успеха нет.
     *
     * @param ref Ссылка на сообщение (платформа, чат, id сообщения)
     * @param controller Контроллер с новым текстом и кнопками
     * @param outcome Необязательный результат операции: адаптер заполняет
     *   `error`, если API отказал, но метод вернул `null`
     * @returns Обновлённая ссылка на сообщение или `null` при отказе API
     *
     * @example
     * ```ts
     * async editMessage(
     *     ref: IMessageRef,
     *     controller: BotController,
     *     outcome?: IPlatformOperationOutcome,
     * ): Promise<IMessageRef | null> {
     *     const res = await this.request.editMessageText(ref.chatId!, ref.messageId, controller.text);
     *     if (!res) {
     *         if (outcome) {
     *             // У TelegramRequest и MaxRequest ошибку возвращает getPlatformError();
     *             // свой клиент на Request.send() собирает её через platformErrorFromRequest().
     *             outcome.error = this.request.getPlatformError();
     *         }
     *         return null;
     *     }
     *     return ref;
     * }
     * ```
     */
    editMessage?(
        ref: IMessageRef,
        controller: BotController,
        outcome?: IPlatformOperationOutcome,
    ): Promise<IMessageRef | null>;

    /**
     * Удаляет ранее отправленное сообщение — операция {@link Bot.deleteMessage}.
     * Опционален: без метода `bot.deleteMessage()` бросит ошибку
     * «операция не поддерживается».
     *
     * @param ref Ссылка на сообщение
     * @returns `true`, если платформа подтвердила удаление
     */
    deleteMessage?(ref: IMessageRef): Promise<boolean>;

    /**
     * Показывает индикатор «печатает» в чате — операция {@link Bot.typing} и
     * подготовка первого сообщения {@link Bot.streaming}.
     *
     * Реализуйте, если API платформы умеет показывать набор текста (Telegram
     * `sendChatAction` с `action: 'typing'`, VK `messages.setActivity`). Опционален:
     * без метода (или при `false`) `Bot.typing()` вернёт `false`, а `Bot.streaming()`
     * просто не показывает индикатор — сообщение всё равно будет отправлено.
     *
     * Действие индикатора недолговечно (у Telegram ~5 с): ядро повторяет вызов
     * само, пока поток не отправит первое сообщение.
     *
     * @param controller Контроллер с адресом чата: `chatId`, а где платформа
     *   не разделяет чаты — `userId`
     * @returns `true`, если платформа показала индикатор
     *
     * @example
     * ```ts
     * class MyAdapter extends BasePlatformAdapter {
     *     async sendTyping(controller: BotController): Promise<boolean> {
     *         const chatId = controller.chatId ?? controller.userId;
     *         if (chatId == null) return false;
     *         const res = await new MyRequest(this.appContext).call('typingOn', chatId);
     *         return res !== null;
     *     }
     * }
     * ```
     */
    sendTyping?(controller: BotController): boolean | Promise<boolean>;

    /**
     * Отправляет сообщение, видимое только получателю, — операция
     * {@link Bot.ephemeral} (Slack `chat.postMessage`-эффект «ephemeral»,
     * Discord interaction followup с флагом `EPHEMERAL`; Telegram — `sendMessage`
     * с `ephemeral_message_parameters`, Bot API 10.2+, поле — с 10.3).
     *
     * Реализуйте, только если платформа умеет скрывать сообщение от остальных
     * участников канала. Опционален: без метода `Bot.ephemeral()` бросит
     * `BotUnsupportedError` — скрытый ответ сознательно НЕ заменяется
     * публичным сообщением: деградация видимости была бы утечкой. Наличие
     * метода — признак capability: адаптер, умеющий ephemeral, читает и
     * `platformOptions.ephemeral` в `getContent` (скрытый ответ на текущий
     * запрос); ядро по отсутствию метода предупреждает, если контроллер
     * запроса выставил `platformOptions.ephemeral`, но платформа флаг не
     * поддерживает.
     *
     * @param userId Получатель (пользователь, которому виден ответ)
     * @param controllerOrText Контроллер с содержимым сообщения или строка
     * @returns Ответ API платформы; `false` — платформа отклонила отправку
     *
     * @example
     * ```ts
     * class MyAdapter extends BasePlatformAdapter {
     *     async sendEphemeral(
     *         userId: string | number,
     *         controllerOrText: BotController | string,
     *     ): Promise<boolean> {
     *         const text = typeof controllerOrText === 'string' ? controllerOrText : controllerOrText.text;
     *         const res = await new MyRequest(this.appContext).postEphemeral(userId, text);
     *         return res !== null;
     *     }
     * }
     * ```
     */
    sendEphemeral?(
        userId: string | number,
        controllerOrText: BotController | string,
    ): unknown | boolean | Promise<unknown | boolean>;

    /**
     * Тело подтверждения для необработанного запроса в режиме
     * `turnConcurrency: 'drop'` / `'latest'` и при переполнении очереди `'serial'`:
     * платформа должна получить корректный ответ, хотя обработчик не выполнялся.
     * `BasePlatform` отвечает `'ok'` — стандартные чат-платформы принимают любое
     * 2xx-тело; переопределите, если платформе нужен особый формат.
     */
    getBusyResponse?(): string | object;

    /**
     * Возвращает вложения текущего запроса синхронно. Загрузка файла
     * выполняется при вызове download().
     *
     * @param controller Контроллер запроса после setQueryData()
     * @returns Нормализованные вложения в порядке входящего сообщения
     *
     * @example
     * ```ts
     * getAttachments(controller: BotController): IAttachment[] {
     *     return extractMyAttachments(controller.requestObject);
     * }
     * ```
     */
    getAttachments?(controller: BotController): IAttachment[];

    /**
     * Создаёт API-фасад платформы для `controller.api`.
     *
     * Фасад даёт бизнес-логике доступ к исходящим возможностям платформы
     * (отправить медиа, ответить на callback-кнопку) без ручного конструирования
     * платформенных Request-классов. Ядро вызывает этот метод само — знает о
     * платформах только через данный контракт, поэтому добавить фасад новой
     * платформе можно, не трогая ядро.
     *
     * Опционален: `BasePlatform` даёт реализацию по умолчанию (возвращает
     * `null` — фасад недоступен), поэтому переопределять его нужно только
     * платформам с исходящими API-вызовами. Голосовым платформам (Алиса,
     * Маруся, SmartApp) фасад не нужен: их ответ формируется телом webhook.
     *
     * @param controller - Контроллер текущего запроса
     * @returns Фасад либо `null`, если для платформы он недоступен
     *
     * @example
     * ```ts
     * class MyPlatformAdapter extends BasePlatformAdapter {
     *     // Своя платформа + свой фасад — достаточно переопределить один метод
     *     createApi(controller: BotController): IControllerApi | null {
     *         return makeMyApi(controller);
     *     }
     * }
     * ```
     */
    createApi?(controller: BotController): IControllerApi | null;

    /**
     * Лимит запросов платформы в секунду.
     * Middleware `rateLimiter` сверяет с ним частоту входящих запросов и ставит
     * лишние в очередь. Исходящую отправку ограничивает `BasePlatform.sendLimit`
     * (опция `send_rate_limit`). `0` или `null` — без ограничения.
     * @defaultValue null
     */
    limit: number | null;
}

/**
 * Результат запроса к базе данных.
 *
 * Поддерживает доступ как по строковым, так и по числовым ключам.
 * Используется для представления результатов SELECT-запросов.
 *
 * @template TValue — тип записей в результате (например, `User`, `Session`).
 *
 * @example
 * ```ts
 * const users: IDbResult<User> = {
 *   'user:123': { id: '123', name: 'Alice' },
 *   456: { id: '456', name: 'Bob' }
 * };
 * ```
 */
export interface IDbResult<TValue = unknown> {
    /**
     * Результат запроса, доступный по строковым ключам
     */
    [keyStr: string]: TValue;

    /**
     * Результат запроса, доступный по числовым ключам
     */
    [keyInt: number]: TValue;
}

/**
 * Адаптер для работы с базой данных.
 *
 * Обеспечивает унифицированный интерфейс для различных СУБД (файловая, MongoDB, PostgreSQL и др.).
 * Все данные подключения и соединения хранятся в `AppContext` через `IDatabaseInfo`,
 * чтобы избежать повторного подключения при каждом запросе.
 *
 * При наследовании `BaseDbAdapter` переопределяйте `_select`, `_insert`, `_update`
 * и `_remove`, а не публичные обёртки `select`/`insert`/...: обёртки пишут метрики,
 * а точки расширения — методы с подчёркиванием.
 */
export interface IDatabaseAdapter extends IPlugin {
    /**
     * Закрывает ресурсы, связанные с таблицей. Базовая реализация пуста;
     * `FileAdapter` вызывает метод из `destroy()` для каждой таблицы.
     * @param tableName Название таблицы, подключение к которой закрывается
     */
    close: (tableName: string) => void | Promise<void>;
    /**
     * Вызывается при завершении работы приложения или замене адаптера.
     * Используйте для закрытия соединений, сохранения данных и т.п.
     * Реализация должна быть идемпотентной. Возвращайте промис всей очистки,
     * чтобы bot.close() дождался её и при замене адаптера.
     */
    destroy: () => void | Promise<void>;
    /**
     * Выполняет SELECT-запрос.
     * @param selectData Дополнительная информация для запроса. Содержит информацию о таблице и структуре.
     * @param where Условия фильтрации (WHERE)
     * @param isOne Определяет нужно ли вернуть только 1 найденную запись, либо отдать все доступные данные.
     */
    select: (selectData: IQuery, where: IQueryData | null, isOne: boolean) => Promise<IModelRes>;
    /**
     * Выполняет INSERT-запрос.
     * @param insertData — Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     */
    insert: (insertData: IQuery) => Promise<boolean>;
    /**
     * Выполняет UPDATE-запрос.
     * @param updateData — Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     */
    update: (updateData: IQuery) => Promise<boolean>;
    /**
     * Выполняет DELETE-запрос.
     * @param removeData — Дополнительная информация для запроса. Содержит сам запрос, а также название таблицы и прочие данные.
     */
    remove: (removeData: IQuery) => Promise<boolean>;
    /**
     * Выполняет произвольный запрос через callback.
     *
     * @param callback функция обработчик
     */
    query: (callback: TQueryCb) => unknown;
    /**
     * Проверяет, установлено ли соединение с БД.
     */
    isConnected: () => Promise<boolean> | boolean;

    /**
     * Сохраняет данные (INSERT или UPDATE в зависимости от `isNew`).
     * @param query Данные для запроса. Включает как запрос, так и сами данные
     * @param isNew Флаг, говорящий о том, что добавляется новая запись
     */
    save(query: IQuery, isNew: boolean): Promise<boolean>;

    /**
     * Извлекает значения из результата запроса.
     * @param data Результат запроса. В случае успешного запроса вернутся данные, в противном случае null
     */
    getValue: (data: IModelRes) => IDbResult | null;
    /**
     * Выполняет SELECT с ограничением до одной записи.
     * @param selectData Дополнительные данные для запроса
     * @param where — Условия поиска
     */
    selectOne: (selectData: IQuery, where: IQueryData | null) => Promise<IModelRes | null>;
    /**
     * Экранирует строку для безопасного использования в SQL-запросах.
     * @param str — Экранируемая строка
     */
    escapeString: (str: string | number) => string;

    /**
     * Устанавливает подключение к базе данных.
     * В случае успешного подключения возвращается true
     */
    connect: () => Promise<boolean> | boolean;

    /**
     * Подготавливает хранилище под таблицы umbot: создаёт недостающие таблицы, колонки
     * в существующих таблицах и индексы. Фреймворк вызывает метод один раз после каждого
     * успешного подключения (connect), до первого запроса к базе. Метод обязан быть
     * идемпотентным: таблицы и индексы, которые уже есть, не пересоздаются.
     *
     * Метод только добавляет недостающее. Существующие колонки, ключи и индексы он не
     * переименовывает, не удаляет и не меняет: метод выполняется без человека при каждом
     * старте, поэтому такие изменения делает миграция приложения.
     *
     * Повторный вызов с подмножеством таблиц не сбрасывает подготовленное для
     * остальных: TTL-политики и индексы таблиц вне аргумента сохраняются. Так
     * `DbMessageHistoryStore` добавляет свою таблицу, не ломая TTL `DocumentTokens`.
     *
     * Необязательный: адаптер без метода (или базовый адаптер) ничего не готовит —
     * так работают хранилища без схемы (FileAdapter). SQL-адаптер без метода падает
     * на первом же запросе с «таблица не существует».
     *
     * @param tables Описания таблиц: встроенные (`DB_TABLES_SCHEMA`) и таблицы приложения
     *   (`appConfig.dbTables`)
     * @returns false (или Promise<false>), если подготовить схему не удалось —
     *   фреймворк запишет ошибку в лог и продолжит работу с базой
     *
     * @example
     * ```ts
     * // Полная реализация для PostgreSQL — в спецификации внешних адаптеров,
     * // раздел «Подготовка схемы» (src/docs/adapter/external-db-adapter-spec.md)
     * async ensureSchema(tables: readonly IDbTableSchema[]): Promise<boolean> {
     *     for (const table of tables) {
     *         await createTableIfMissing(table); // CREATE TABLE IF NOT EXISTS
     *         await addMissingColumns(table); // ALTER TABLE ... ADD COLUMN
     *         await createMissingIndexes(table); // CREATE INDEX IF NOT EXISTS
     *     }
     *     return true;
     * }
     * ```
     */
    ensureSchema?: (tables: readonly IDbTableSchema[]) => boolean | Promise<boolean>;
}

/**
 * Хранилище для данных подключения и состояния базы данных.
 *
 * Содержит произвольные поля, зависящие от типа БД:
 * - Для файловой БД: `{ userData: {...}, image: {...} }`
 * - Для MongoDB: `{ mongoClient: MongoClient, mongoConnect: MongoClient }`
 *
 * Используется в `AppContext<IDatabaseInfo>` для избежания повторного подключения
 * при каждом запросе.
 */
export interface IDatabaseInfo {
    [key: string]: unknown;
}

/**
 * Реестр подключённых платформ.
 *
 * Ключ — имя платформы (например, `'telegram'`), значение — её адаптер.
 */
export interface IPlatform<TQuery = unknown> {
    [name: string]: IPlatformAdapter<TQuery>;
}

/**
 * Обработчик кнопок для кастомизации отображения под платформу.
 *
 * Используется внутри адаптеров платформ для преобразования общего формата кнопок
 * в платформо-специфичный (например, для Telegram или Алисы).
 *
 * @param buttons - массив кнопок в общем формате
 * @returns результат в формате, понятном платформе
 * @example
 * ```ts
 * import type { IButtonType, TButtonProcessing } from 'umbot';
 *
 * // Собрать из общих кнопок структуру, которую ждёт платформа.
 * const buttonProcessing: TButtonProcessing<{ title: string; payload: unknown }[]> = (buttons) =>
 *     buttons.map((button: IButtonType) => ({
 *         title: button.title ?? '',
 *         payload: button.payload,
 *     }));
 * ```
 */
export type TButtonProcessing<
    TResult = unknown,
    TType = Record<string, unknown> | string | null,
> = (buttons: IButtonType<TType>[]) => TResult;

/**
 * Данные для формирования карточки (галерея, кнопки, заголовок).
 *
 * Используется в `TCardProcessing` для кастомизации отображения под платформу.
 */
export interface ICardInfo {
    /**
     * Используется ли режим галереи (несколько карточек).
     */
    usedGallery: boolean;
    /**
     * Массив изображений для карточки(ек).
     */
    images: IImageType[];
    /**
     * Кнопки, привязанные к карточке.
     */
    buttons: Buttons;
    /**
     * Заголовок карточки.
     */
    title: string | null;
    /**
     * Описание карточки
     */
    description: string | null;
    /**
     * Показывать только первую карточку.
     */
    showOne?: boolean;
}

/**
 * Обработчик карточек для кастомизации отображения под платформу.
 *
 * @param cardInfo - данные карточки в общем формате
 * @param controller - контроллер приложения
 * @returns результат в формате, понятном платформе
 */
export type TCardProcessing<TResult = unknown> = (
    cardInfo: ICardInfo,
    controller: BotController,
) => TResult;

/**
 * Данные для формирования звукового ответа.
 *
 * Используется в `TSoundProcessing` для генерации TTS или аудиофайлов.
 */
export interface ISoundInfo {
    /**
     * Используется ли стандартный звуковой ответ (TTS).
     */
    usedStandardSound: boolean;
    /**
     * Текст для озвучки (если используется TTS).
     */
    text: string;
    /**
     * Список кастомных аудиофайлов.
     */
    sounds: ISound[];
}

/**
 * Обработчик звуковых сообщений.
 *
 * @param soundInfo - данные для звукового ответа
 * @param controller - контроллер приложения
 * @returns строка, массив строк или промис с медиа-контентом
 */
export type TSoundProcessing<TResult = string | Promise<string> | Promise<string[]>> = (
    soundInfo: ISoundInfo,
    controller: BotController,
) => TResult;

/**
 * Тип, определяющий режим работы с группировкой регулярных выражений.
 *  - auto - Режим, при котором регулярные выражения группируются при достижении определенного количества.
 *  - no-group - Режим, запрещающий группировать регулярные выражения.
 *  - group - Режим, при котором все регулярные выражения группируются.
 */
export type TCommandGroupMode = 'auto' | 'no-group' | 'group';

/**
 * Контекст формы — данные, переданные в {@link Bot.startForm} (например, id комнаты).
 * Хранится в `userData` между шагами, поэтому должен сериализоваться в JSON.
 * Служебная история переходов и счётчик попыток лежат отдельно в
 * `userData.__formmeta_<имя>`; имена `history` и `__attempts` зарезервированы —
 * в контексте формы их не используйте (старые незавершённые формы переносятся
 * из `__formctx_` в `__formmeta_` автоматически).
 */
export type TFormContext = Record<string, unknown> & {
    /** @deprecated Зарезервирован за историей навигации формы; не используйте в своих данных. */
    history?: number[];
};

/**
 * Результат `parse` поля формы: преобразованное значение либо текст ошибки
 * (тогда вопрос задаётся повторно).
 */
export type TFormParseResult<TResult = unknown> = { value: TResult } | { error: string };

/**
 * Тип для функции валидации ответа поля формы.
 * Второй аргумент передаётся FormWizard: встроенное правило `date` читает из
 * контекста нативную сущность NLU (голосовые платформы размечают дату сами).
 */
export type TValidateCb = (
    value: string,
    ctx?: BotController,
) => boolean | string | Promise<boolean | string>;
/**
 * Тип для функции преобразования
 */
export type TParseCb<TBotController extends BotController = BotController, TResult = unknown> = (
    value: string,
    ctx: TBotController,
) => TFormParseResult<TResult> | Promise<TFormParseResult<TResult>>;

/**
 * Имена встроенных правил валидации и преобразования для `validate`/`parse`
 * поля формы: text, number, int, date, email, phone, time, url, yesNo.
 * Правило по имени берётся из `validators` (`umbot/validate`).
 */
export type TFormValidatorName =
    'text' | 'number' | 'int' | 'date' | 'email' | 'phone' | 'time' | 'url' | 'yesNo';

/**
 * Описание одного поля формы в {@link Bot.addForm}.
 *
 * @template TBotController Контроллер (по умолчанию `BotController`)
 */
export interface IAddFormField<TBotController extends BotController = BotController> {
    /**
     * Имя поля. Станет ключом в объекте ответов, который получит `onComplete`.
     * Должно быть валидным ключом объекта.
     * @example 'name', 'email', 'age'
     */
    name: string;

    /**
     * Текст, который бот отправит пользователю с просьбой ввести это поле.
     * Может быть строкой или функцией от контроллера и контекста формы (см. {@link Bot.startForm}).
     * @example 'Как вас зовут?' | (ctx, context) => `Комната ${context.roomId}. Ваше имя?`
     */
    prompt: string | ((ctx: TBotController, context: TFormContext) => string);

    /**
     * Варианты ответа: показываются кнопками, ответ должен совпасть с одним из них (без учёта
     * регистра). В ответы попадает вариант в написании из списка. Иначе вопрос задаётся
     * повторно с текстом `invalidOptionText` формы.
     * @example ['Утро', 'День', 'Вечер']
     */
    options?: string[];

    /**
     * Необязательное поле: к вопросу добавляется кнопка `skipText` формы («Пропустить»).
     * Пропущенное поле не попадает в ответы.
     */
    optional?: boolean;

    /**
     * Валидатор пользовательского ввода.
     *
     * Может быть синхронным или асинхронным.
     * Возвращаемое значение:
     * - `true` — значение принято, переходим к следующему полю.
     * - `false` — валидация не прошла, повторяем prompt без сообщения об ошибке.
     * - `string` — эта строка отправляется пользователю как текст ошибки.
     *
     * @example
     * ```ts
     * // Синхронная валидация
     * validate: (v) => v.length > 0
     *
     * // Сообщение, если неверно
     * validate: (v) => /\S+@\S+/.test(v) || 'Некорректный email'
     *
     * // Асинхронная (например, проверка через API)
     * validate: async (v) => {
     *     // userRepository — ваш слой доступа к данным
     *     const exists = await userRepository.findByEmail(v);
     *     return exists ? 'Email уже занят' : true;
     * }
     * ```
     */
    validate?: TFormValidatorName | TValidateCb;

    /**
     * Проверка с преобразованием ответа (вызывается после `validate`): вернуть `{ value }` —
     * в ответы попадёт `value`; `{ error }` — вопрос задаётся повторно с этим текстом.
     * Значение хранится в `userData` до конца формы, поэтому должно сериализоваться в JSON
     * (дату возвращайте строкой ISO).
     *
     * @example
     * ```ts
     * parse: (v) => (Number.isInteger(+v) && +v > 0 ? { value: +v } : { error: 'Нужно целое число' })
     * ```
     */
    parse?: TFormValidatorName | TParseCb<TBotController>;

    /**
     * Условный переход после поля (opt-in): имя следующего поля или функция от
     * ответа, возвращающая имя. Форма продолжается с этого поля, пропуская
     * промежуточные. `null` или пустая строка — переход к следующему полю по
     * порядку; имя несуществующего поля логируется ошибкой, форма не зависает.
     * @example
     * ```ts
     * next: (answer) => (answer === 'сегодня' ? 'timeToday' : 'timeDate')
     * ```
     */
    next?: string | null | ((answer: unknown, ctx: TBotController) => string | null);

    /**
     * Предел неверных попыток ответа на это поле (opt-in): после N невалидных
     * ответов подряд форма завершается без `onComplete` — в ветку отказа.
     * Валидный ответ, пропуск (`optional`) и «Назад» сбрасывают счётчик.
     * Перекрывает `maxAttempts` формы. Без значения (и без значения формы)
     * поле принимается без ограничения попыток.
     * @example 3
     */
    maxAttempts?: number;

    /**
     * Ветка отказа при исчерпании `maxAttempts` (сначала проверяется поле,
     * затем форма). Форма уже завершена: ответы очищены, счётчик снят, —
     * колбек получает снимок частичных ответов и может записать их, перезапустить
     * форму (`Bot.startForm`) или просто выставить `ctx.text`. Пропуск вызова
     * даёт пользователю стандартный текст формы (`onExhaustedText`).
     *
     * @param ctx Контроллер текущего запроса
     * @param answers Копия уже собранных ответов (форма к этому моменту завершена)
     * @param context Контекст формы
     *
     * @example
     * ```ts
     * onExhausted: (ctx, answers) => {
     *     ctx.text = 'Не получилось распознать адрес. Оператор скоро свяжется.';
     *     supportQueue.enqueue(answers);
     * }
     * ```
     */
    onExhausted?: (
        ctx: TBotController,
        answers: Record<string, unknown>,
        context: TFormContext,
    ) => void | Promise<void>;
}

/**
 * Ключевые параметры метода {@link Bot.addForm} — регистрации многошаговой формы.
 *
 * @template TBotController Контроллер
 * @template TAnswers Тип ответов в `onComplete` (по умолчанию — строки)
 */
export interface IAddFormOptions<
    TBotController extends BotController = BotController,
    TAnswers extends Record<string, unknown> = Record<string, string>,
> {
    /**
     * Список полей формы. Обрабатываются последовательно — каждое поле становится своим шагом.
     */
    fields: IAddFormField<TBotController>[];

    /**
     * Колбек, вызываемый после того как заполнены ВСЕ поля.
     * Может быть синхронным или асинхронным — фреймворк дождётся его завершения
     * перед формированием ответа.
     *
     * @param ctx BotController — имеет доступ к userData, тексту, кнопкам и т.д.
     * @param answers Объект с ответами: ключ — name поля, значение — введённый текст
     *   (или результат `parse`). Пропущенных необязательных полей в нём нет.
     * @param context Контекст, переданный в {@link Bot.startForm} (`{}`, если форма запущена иначе)
     *
     * @example
     * ```ts
     * onComplete: (ctx, answers) => {
     *     ctx.text = `Спасибо, ${answers.name}! Мы вас записали (${answers.email}).`;
     * }
     * ```
     */
    onComplete: (
        ctx: TBotController,
        answers: TAnswers,
        context: TFormContext,
    ) => void | Promise<void>;

    /**
     * Текст, который получит пользователь при отмене формы.
     * @defaultValue 'Форма отменена.'
     */
    cancelText?: string;

    /**
     * Список команд, которые отменяют форму. Работают в любом регистре.
     * @defaultValue ['отмена', 'cancel']
     */
    cancelCommands?: string[];

    /**
     * Надпись кнопки пропуска необязательного поля (`optional`). Работает и как текст ответа.
     * @defaultValue 'Пропустить'
     */
    skipText?: string;

    /**
     * Текст ошибки, когда ответ не совпал ни с одним из `options` поля.
     * @defaultValue 'Выберите один из вариантов.'
     */
    invalidOptionText?: string;

    /**
     * Выход по чужой кнопке или команде: нажатие callback-кнопки или текст, точно совпавший
     * с зарегистрированной командой (`addCommand`/`addAction`), если это не вариант ответа
     * поля, завершает форму без `onComplete`, и запрос уходит обычному конвейеру (команды,
     * интенты). Без опции такой ввод считается ответом на вопрос.
     * @defaultValue false
     */
    escape?: boolean;
    /**
     * Предел неверных попыток ответа для всех полей формы (opt-in): после N
     * невалидных ответов подряд на текущее поле форма завершается без
     * `onComplete` — в ветку отказа. Валидный ответ, пропуск (`optional`) и
     * «Назад» сбрасывают счётчик. Поле может перекрыть значение своим
     * `maxAttempts`. Без значения (у поля и у формы) повтор не ограничен.
     * @example 3
     */
    maxAttempts?: number;

    /**
     * Ветка отказа при исчерпании `maxAttempts` (у полей без своего колбека
     * берётся форма). Форма уже завершена: ответы очищены, счётчик снят, —
     * колбек получает снимок частичных ответов и может записать их,
     * перезапустить форму (`Bot.startForm`) или выставить `ctx.text`.
     *
     * @param ctx Контроллер текущего запроса
     * @param answers Копия уже собранных ответов (форма к этому моменту завершена)
     * @param context Контекст формы
     *
     * @example
     * ```ts
     * onExhausted: (ctx, answers) => {
     *     ctx.text = 'Опрос прерван: слишком много неверных ответов.';
     * }
     * ```
     */
    onExhausted?: (
        ctx: TBotController,
        answers: Record<string, unknown>,
        context: TFormContext,
    ) => void | Promise<void>;

    /**
     * Текст пользователю при исчерпании `maxAttempts`, когда ни поле, ни форма
     * не задали `onExhausted`.
     * @defaultValue 'Превышен лимит попыток ввода. Форма завершена.'
     */
    onExhaustedText?: string;
    /**
     * Настройки возврата к предыдущему полю (opt-in).
     * Если не задано, навигация назад запрещена.
     */
    back?: {
        /**
         * Слово-триггер или массив слов (например, 'назад', '<', 'back').
         * Сравнивается точно, без учёта регистра. Текст кнопки (`text`)
         * тоже работает как триггер возврата.
         */
        command: string | string[];
        /**
         * Текст кнопки, которая будет добавляться к каждому вопросу (опционально)
         * @defaultValue 'Назад'
         */
        text?: string;
    };
}

/**
 * Результат выполнения запроса от платформы - ответ, который будет отправлен пользователю
 * Может быть ответом для Алисы, Маруси или текстовым сообщением
 *
 * @example
 * ```ts
 * // Ответ для Алисы
 * const alisaResponse: TRunResult = {
 *   response: {
 *     text: 'Привет!',
 *     end_session: false
 *   },
 *   version: '1.0'
 * };
 *
 * // Ответ для Маруси
 * const marusiaResponse: TRunResult = {
 *   response: {
 *     text: 'Привет!',
 *     end_session: false
 *   },
 *   version: '1.0'
 * };
 *
 * // Простой текстовый ответ
 * const textResponse: TRunResult = 'Привет!';
 * ```
 */
export type TRunResult = object | string;
/**
 * Кнопка сообщения {@link ISendMessage}: как аргументы `buttons.addBtn(title, url, payload, options)`.
 */
export interface ISendButton {
    /** Текст кнопки */
    title: string;
    /** Ссылка (кнопка-ссылка) */
    url?: string;
    /** Payload кнопки — например, `action.payload(data)` из {@link Bot.defineAction} */
    payload?: TButtonPayload;
    /** Опции кнопки */
    options?: IButtonOptions;
}

/**
 * Сообщение для {@link Bot.send} и {@link Bot.broadcast} без ручной сборки контроллера.
 *
 * @example
 * ```ts
 * await bot.send(userId, { text: 'Комната готова', buttons: ['Открыть', { title: 'Сайт', url: 'https://example.com' }] }, T_TELEGRAM);
 * ```
 */
export interface ISendMessage {
    /** Текст сообщения */
    text: string;
    /** Текст для озвучки (TTS), где платформа его поддерживает */
    tts?: string;
    /** Кнопки: строка — обычная кнопка с этим текстом */
    buttons?: (string | ISendButton)[];
}

/**
 * Параметры {@link Bot.broadcast}.
 */
export interface IBroadcastOptions {
    /**
     * Вызывается после каждой отправки: прогресс рассылки, отметка в БД.
     * @param userId Получатель
     * @param ok `true` — доставлено, `false` — нет (причина в логе)
     */
    onResult?: (userId: string | number, ok: boolean) => void | Promise<void>;
}

/**
 * Результат {@link Bot.broadcast}.
 */
export interface IBroadcastResult {
    /** Кому сообщение доставлено */
    sent: (string | number)[];
    /** Кому не доставлено: пользователь заблокировал бота, неверный id, сбой сети */
    failed: (string | number)[];
}

/**
 * Адрес доставки сообщения: платформа и место (пользователь, чат, тред), куда
 * отправить или в котором изменить сообщение. Чат обязателен либо адресом
 * (`chatId`), либо получателем личного диалога (`userId`) — адаптер сам выберет
 * корректное поле API. Объект плоский и сериализуемый в JSON, поэтому
 * {@link IMessageRef} можно хранить в `userData` и использовать после перезапуска.
 *
 * @example
 * ```ts
 * const dest: IMessageDestination = { platform: 'telegram', chatId: -100123456 };
 * await bot.sendTo(dest, 'Напоминание для группы');
 * ```
 */
export interface IMessageDestination {
    /** Платформа, чей адаптер выполнит отправку */
    platform: TAppType;
    /** Получатель личного диалога (для личных чатов `chatId` совпадает с ним) */
    userId?: string | number;
    /** Идентификатор чата или группы в адресном пространстве адаптера */
    chatId?: string | number;
    /** Идентификатор темы или ветки внутри чата, если протокол поддерживает их */
    threadId?: string | number;
}

/**
 * Ссылка на доставленное сообщение — {@link IMessageDestination} с идентификатором
 * сообщения. Возвращается {@link Bot.sendTo} и принимается {@link Bot.editMessage},
 * {@link Bot.deleteMessage} и {@link Bot.replyTo}. Плоский объект без методов:
 * хранится в `userData`, переживает рестарт и сериализацию.
 *
 * @example
 * ```ts
 * const ref = await bot.sendTo({ platform: 'telegram', chatId: ctx.chatId! }, 'Меню');
 * // Позже — в другом запросе или после перезапуска:
 * if (ref) {
 *     await bot.editMessage(ref, 'Новое меню');
 * }
 * ```
 */
export interface IMessageRef extends IMessageDestination {
    /** Идентификатор сообщения на платформе */
    messageId: string | number;
    /**
     * Пространство идентификатора: platform по умолчанию, conversation — номер
     * внутри диалога. Сохраняйте вместе с messageId.
     */
    messageIdScope?: 'platform' | 'conversation';
}

/**
 * Необязательный результат операции адаптера, выполненной ядром.
 *
 * Адаптер заполняет `error`, если API отказал, но метод по контракту вернул
 * `null`: так ядро получает типизированную причину (`kind`, `retryAfterMs`)
 * без изменения публичного результата операции. Сейчас используется
 * `StreamingReply`: пауза после неудачной правки учитывает `retryAfterMs`.
 *
 * Клиент API создавайте на операцию: экземпляры `Request` и API-клиентов на его
 * основе (`TelegramRequest`, `MaxRequest`, `VkRequest`) хранят состояние одного
 * запроса и не рассчитаны на параллельные вызовы. У `TelegramRequest` и
 * `MaxRequest` ошибку последнего вызова возвращает `getPlatformError()`; в своём
 * клиенте на `Request.send()` её собирает `platformErrorFromRequest()`.
 *
 * @example
 * ```ts
 * async editMessage(ref, controller, outcome?: IPlatformOperationOutcome) {
 *     const res = await this.api.edit(ref.messageId, controller.text);
 *     if (!res.status) {
 *         if (outcome) {
 *             outcome.error = platformErrorFromRequest(res, {
 *                 platform: 'my_platform',
 *                 action: 'editMessage',
 *             });
 *         }
 *         return null;
 *     }
 *     return res.data ? ref : null;
 * }
 * ```
 */
export interface IPlatformOperationOutcome {
    /** Типизированная ошибка платформы, если операция завершилась отказом */
    error?: BotPlatformError | null;
}

/**
 * Опции {@link Bot.sendTo}.
 *
 * @example
 * ```ts
 * await bot.sendTo(destination, 'Ответ в тред', { replyTo: savedRef });
 * ```
 */
export interface ISendToOptions {
    /** Сообщение, на которое нужно ответить: Telegram, VK и MAX проставят нативное цитирование */
    replyTo?: IMessageRef;
}

/**
 * Режим конкурентности запросов одного разговора (ключ разговорной сессии) —
 * опция `turnConcurrency.mode` в {@link IAppConfig}.
 *
 * Значения:
 * - `'wait'` (по умолчанию) — запрос ждёт завершения предыдущего до `maxWait`
 *   миллисекунд, затем выполняется параллельно. Зависший обработчик не блокирует
 *   пользователя навсегда.
 * - `'serial'` — строгая очередь: запросы одного разговора выполняются строго
 *   по очереди, без потолка ожидания. Глубина очереди ограничена `maxQueue`;
 *   при переполнении запрос не обрабатывается, как в режиме `'drop'`.
 * - `'drop'` — пока предыдущий запрос выполняется, новый не обрабатывается:
 *   платформа получает пустое подтверждение (см. `getBusyResponse` адаптера).
 * - `'latest'` — «последний выигрывает»: новый запрос отменяет ожидающие
 *   предыдущие, выполняется только самый свежий.
 *
 * Политика применяется к чат-платформам. Голосовые платформы с ограниченным
 * сроком ответа (`getResponseTimeout`) продолжают ждать не дольше половины
 * оставшегося времени — иначе ответ опоздал бы в любом режиме.
 *
 * @example
 * ```ts
 * bot.setAppConfig({
 *     turnConcurrency: { mode: 'serial', maxQueue: 64 },
 * });
 * ```
 */
export type TTurnConcurrencyMode = 'wait' | 'serial' | 'drop' | 'latest';

/**
 * Настройка конкурентности обработки запросов одного разговора —
 * `bot.setAppConfig({ turnConcurrency })`.
 *
 * Очередь ключуется разговорной сессией (см. `chatId` контроллера): запросы
 * одного пользователя в разных чатах не блокируют друг друга, запросы разных
 * пользователей одного чата — не мешают состоянию друг друга.
 *
 * Ключ очереди совпадает с `conversationKey`. Если подменить его бизнес-ключом
 * (номером заявки), вместе с очередью объединится и `userData` пользователей.
 * Бизнес-сериализация — транзакция/compare-and-set приложения; очередь защищает
 * состояние разговора, а не бизнес-объект.
 *
 * @example
 * ```ts
 * // LLM-обработчик: строго по очереди, очередь до 64 запросов
 * bot.setAppConfig({ turnConcurrency: { mode: 'serial', maxQueue: 64 } });
 * ```
 */
export interface ITurnConcurrency {
    /**
     * Режим конкурентности.
     * @defaultValue 'wait'
     */
    mode?: TTurnConcurrencyMode;
    /**
     * Сколько миллисекунд запрос ждёт предыдущий в режиме `'wait'`, после чего
     * выполняется параллельно.
     * @defaultValue 10000
     */
    maxWait?: number;
    /**
     * Максимальная глубина очереди ожидания на разговор в режиме `'serial'`.
     * При переполнении новый запрос не обрабатывается (как `'drop'`).
     * @defaultValue 32
     */
    maxQueue?: number;
}

/**
 * Данные кнопки действия ({@link Bot.defineAction}): плоский объект, который уходит в payload
 * кнопки и возвращается обработчику при нажатии. Ключи `action` и `command` зарезервированы
 * для маршрутизации нажатия — они игнорируются в данных кнопки.
 */
export type TActionData = Record<string, string | number | boolean | null>;

/**
 * Действие кнопки с данными — результат {@link Bot.defineAction}. Одно описание служит и для
 * создания кнопки (payload `{ action: name, ...data }`), и для обработчика нажатия, который
 * получает уже разобранные данные.
 *
 * @template TData Данные кнопки
 * @template TBotController Контроллер
 *
 * @example
 * ```ts
 * const kick = bot.defineAction<{ p: string }>('kick');
 * kick.handle((data, ctx) => {
 *     ctx.text = `Исключаем участника ${data.p}`;
 * });
 *
 * bot.addCommand('members', ['участники'], (_, ctx) => {
 *     const participants = [{ id: '42', name: 'Иван' }];
 *     for (const participant of participants) {
 *         kick.addBtn(ctx.buttons, `Исключить ${participant.name}`, { p: participant.id });
 *     }
 * });
 * ```
 */
export interface IButtonAction<
    TData extends TActionData = TActionData,
    TBotController extends BotController = BotController,
> {
    /** Имя действия */
    readonly name: string;
    /**
     * Payload кнопки этого действия — для `card.addButton()` и других мест, где кнопка
     * создаётся не через {@link IButtonAction.addBtn}. Зарезервированные ключи `action` и
     * `command` из данных исключаются: маршрутизация нажатия всегда ведёт на это действие.
     * @param data Данные кнопки
     * @returns `{ action: name, ...data }` без зарезервированных ключей
     */
    payload(data?: TData): Record<string, unknown>;
    /**
     * Добавляет кнопку действия. Если payload длиннее 64 байт и подключён Telegram, пишет
     * предупреждение: Telegram такую кнопку не примет.
     * @param buttons Кнопки ответа (`ctx.buttons`)
     * @param title Текст кнопки
     * @param data Данные кнопки
     * @param options Опции кнопки (как у `buttons.addBtn`)
     * @returns `buttons` для цепочки
     */
    addBtn(buttons: Buttons, title: string, data?: TData, options?: IButtonOptions): Buttons;
    /**
     * Регистрирует обработчик нажатия (через {@link Bot.addAction}).
     * @param cb Обработчик: данные кнопки (payload без поля `action`) и контроллер;
     *   может вернуть строку-ответ, поддерживает `async`
     * @returns Это же действие
     */
    handle(
        cb: (data: TData, ctx: TBotController) => void | string | Promise<void | string>,
    ): IButtonAction<TData, TBotController>;
}

/**
 * Кнопка экрана меню ({@link Bot.defineMenu}). Задайте одно из полей
 * `to`, `url` или `payload`; если заполнено несколько, приоритет у `to`, затем `url`.
 */
export interface IMenuButton {
    /** Текст кнопки; его же пользователь может сказать или написать */
    title: string;
    /** Экран, на который ведёт кнопка */
    to?: string;
    /** Ссылка (кнопка-ссылка) */
    url?: string;
    /** Payload другого действия — например, `action.payload(data)` из {@link Bot.defineAction} */
    payload?: TButtonPayload;
}

/**
 * Экран меню ({@link Bot.defineMenu}).
 */
export interface IMenuScreen<TBotController extends BotController = BotController> {
    /** Текст экрана: строка или функция от контроллера (баланс, имя пользователя) */
    text: string | ((ctx: TBotController) => string);
    /** Кнопки экрана в порядке показа */
    buttons?: IMenuButton[];
    /** Экран, куда ведёт кнопка «Назад»; без поля кнопки нет */
    parent?: string;
    /**
     * Вызывается после того, как текст и кнопки экрана заданы: карточки, список с
     * `Navigation`, запуск формы. Может быть `async`.
     */
    onShow?: (ctx: TBotController) => void | Promise<void>;
}

/**
 * Параметры {@link Bot.defineMenu}.
 */
export interface IMenuOptions<TBotController extends BotController = BotController> {
    /** Экраны по именам */
    screens: Record<string, IMenuScreen<TBotController>>;
    /** Экран по умолчанию; без поля — первый в `screens` */
    start?: string;
    /** Текст кнопки возврата (по умолчанию «Назад») */
    backText?: string;
}

/**
 * Меню, созданное {@link Bot.defineMenu}.
 */
export interface IMenu<TBotController extends BotController = BotController> {
    /** Имя меню */
    readonly name: string;
    /**
     * Показывает экран: текст, кнопки, «Назад», затем `onShow`.
     * @param ctx Контроллер запроса
     * @param screen Имя экрана; без него или для неизвестного — экран по умолчанию
     * @returns Промис, только если `onShow` экрана асинхронный
     */
    show(ctx: TBotController, screen?: string): void | Promise<void>;
    /**
     * Payload кнопки перехода на экран — для кнопок вне меню (`buttons.addBtn`, `bot.send`).
     * @param screen Имя экрана
     * @returns `{ action, s: screen }`
     */
    payload(screen: string): Record<string, unknown>;
}
