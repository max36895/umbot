import { BasePlugin } from '../../Base';
import {
    AppContext,
    IPlatformAdapter,
    BotController,
    BaseBotController,
    IDatabaseInfo,
    IControllerApi,
    IMessageDestination,
    IMessageRef,
} from '../../../index';
import type { TEventType } from '../../../core/events';
import { isPromise } from '../../../utils/isPromise';
import { coarseTime } from '../../../core/utils/coarseTime';
import { similarText } from '../../../utils/standard/util';
import { verifyHmacSha256 } from './utils';

/**
 * Опции, общие для всех адаптеров платформ: `send_rate_limit` — переопределение
 * лимита исходящих сообщений в секунду (см. `sendLimit`). Платформенные ключи
 * адаптер перечисляет в `_knownPlatformOptions`.
 */
const BASE_PLATFORM_OPTIONS: readonly string[] = ['send_rate_limit'];

/**
 * Тип ответа, который может вернуть адаптер после обработки запроса.
 * Адаптер возвращает этот тип из метода getContent() — объект (JSON) или строка.
 *
 * @example
 * ```ts
 * // Объект (для Алисы, SmartApp — JSON в теле ответа)
 * const content: TContent = { version: '1.0', response: { text: 'Привет!' } };
 *
 * // Строка (для Telegram, VK — ответ уже отправлен через API)
 * const content: TContent = 'ok';
 * ```
 */
export type TContent = object | string | Promise<object | string>;

/**
 * Дополнительные опции, которые передаются в конструктор адаптера.
 * Формат зависит от конкретной платформы.
 *
 * @example
 * ```ts
 * const options: IOptions = {
 *     vk_confirmation_token: 'abc123',
 *     vk_api_version: '5.199',
 * };
 * ```
 */
export interface IOptions {
    /**
     * Любое свойство, необходимое для работы платформы, в нужном формате
     */
    [key: string]: unknown;
}

/**
 * Ошибка, возникающая при получении пустого тела запроса от платформы.
 */
export const EMPTY_QUERY_ERROR =
    'Получено пустое тело запроса от платформы, дальнейшая корректная работа невозможна. Скорее всего запрос пришел не от платформы.';
/**
 * Ошибка, возникающая при отсутствии контекста приложения.
 */
export const EMPTY_CONTEXT_ERROR =
    'Не указан контекст приложения, дальнейшая работа приложения невозможна. Проверьте корректность настройки приложения.';

/**
 * Базовый адаптер для создания голосовых навыков и чат-ботов для собственной платформы (WeChat, WhatsApp, Slack и др.).
 *
 * Чтобы подключить другую платформу, которая не поставляется из коробки, унаследуйтесь от класса и реализуйте
 * все абстрактные методы. Адаптер автоматически зарегистрируется в системе
 * при подключении через `bot.use(new MyPlatformAdapter())`.
 *
 * === Обязательные методы ===
 * - {@link isPlatformOnQuery} — определяет, относится ли запрос к платформе или нет
 * - {@link setQueryData} — обрабатывает запрос и заполняет `controller` данными
 * - {@link getContent} — формирует ответ в формате платформы
 *
 * === Опциональные ===
 * - {@link getQueryExample} — генерирует пример запроса необходимого для тестов
 * - {@link isCorrectQuery}, {@link isSignatureCheckEnabled} — проверка подписи запроса (если платформа её присылает)
 * - {@link isLocalStorage}, {@link getLocalStorage}, {@link setLocalStorage} — если платформа поддерживает сохранение локального состояния
 * - {@link soundProcessing} — кастомная обработка TTS/звуков (для голосовых платформ, или отправка аудиофайла в боте).
 *
 * @see Bot
 * @see BotController
 *
 * @group Свой адаптер
 */
export abstract class BasePlatform<TQuery = unknown>
    extends BasePlugin
    implements IPlatformAdapter<TQuery>
{
    /**
     * Порог предупреждения в миллисекундах (по умолчанию 2500): при его превышении в лог записывается warning
     */
    protected WARNING_TIME_REQUEST = 2500;
    /**
     * Максимальное время обработки запроса в миллисекундах: при его превышении в лог
     * записывается ошибка (ответ платформе при этом не модифицируется). Порог 3,9 с
     * оставляет запас на сеть до ответа голосовых платформ (Алиса ждёт 4,5 с, Маруся — 5 с,
     * SmartApp — 7 с)
     */
    protected MAX_TIME_REQUEST = 3900;

    /**
     * Токен из конструктора адаптера (`new MyAdapter(token)`). Во время работы берите токен из
     * `appContext.appConfig.tokens`: туда он попадает при `bot.use()` и может быть перезаписан из `.env`.
     */
    protected _token?: string;
    /**
     * Опции из второго аргумента конструктора (`new TelegramAdapter(token, { telegram_parse_mode })`).
     */
    protected _platformOptions?: IOptions;

    /**
     * Имя поля в заголовке запроса, по которому можно проверить корректность полученного запроса от платформы.
     */
    signatureName?: string;

    /**
     * Лимит запросов/сек для входящего rateLimiter; null — не ограничивать. Переопределяется адаптером платформы.
     */
    limit: number | null = null;

    /**
     * Сколько сообщений в секунду отправляет {@link send} (рассылки, `bot.broadcast`); null — без
     * ограничения. Ответы на входящие запросы не ограничиваются. Переопределяется адаптером по
     * лимиту платформы и опцией адаптера `send_rate_limit`.
     */
    sendLimit: number | null = null;

    /**
     * Извлечение идентификатора отправленного сообщения из ответа API — контракт
     * `IPlatformAdapter.getSentMessageId`. Реализуется в адаптерах, поддерживающих
     * refs (`bot.sendTo`); в `checkSendResult` вызывается через контракт, поэтому
     * адаптеры без метода не требуют ничего.
     * @param result Ответ API платформы из запроса отправки
     * @returns Идентификатор сообщения или `null`, если адаптер не реализовал метод
     */
    #getSentMessageId(result: unknown): string | number | null {
        return (this as unknown as IPlatformAdapter).getSentMessageId?.(result) ?? null;
    }

    /**
     * Уточнение адреса доставки — контракт `IPlatformAdapter.getSentMessageRef`.
     * Опциональный метод класса не объявлен (его реализуют наследники), поэтому
     * вызов идёт через интерфейс, как у `getSentMessageId`.
     * @param result Ответ API платформы из запроса отправки
     * @param destination Адрес, по которому отправляли
     * @returns Уточнённые поля ссылки или `null`
     */
    #getSentMessageRef(
        result: unknown,
        destination: IMessageDestination,
    ): Partial<IMessageRef> | null {
        return (this as IPlatformAdapter<TQuery>).getSentMessageRef?.(result, destination) ?? null;
    }

    /**
     * Время (мс), с которого можно отправить следующее сообщение через {@link send}.
     */
    #nextSendAt = 0;

    /**
     * Контекст приложения
     */
    appContext?: AppContext;
    /**
     * Имя платформы
     */
    platformName: string = 'unknown';
    /**
     * Голосовая ли платформа (TTS-ответ в теле HTTP). Единственный источник
     * классификации: ядро и наборы botPlatforms/voicePlatforms читают это поле
     * экземпляра. Чат-платформы переопределяют на false.
     */
    isVoice = true;

    /**
     * Конструктор базового адаптера платформы.
     * @param platformToken - Токен платформы (опционально)
     * @param additionalPlatformOptions - Дополнительные опции платформы (опционально)
     */
    constructor(platformToken?: string, additionalPlatformOptions?: IOptions) {
        super();
        // exactOptionalPropertyTypes: поля не заполняем, если значения не переданы.
        if (platformToken !== undefined) {
            this._token = platformToken;
        }
        if (additionalPlatformOptions !== undefined) {
            this._platformOptions = additionalPlatformOptions;
        }
    }

    /**
     * Универсальные события (`TEventType`), которые этот адаптер может выставить
     * в `controller.eventType`.
     *
     * Источник знания для валидации `bot.addEvent(...)`: обработчик на событие,
     * которое ни один подключённый адаптер не поддерживает, — почти всегда
     * опечатка, и о ней предупреждают при регистрации. Таблица живёт у адаптера,
     * а не в ядре: кастомная платформа, унаследованная от `BasePlatform`,
     * объявляет собственный перечень и автоматически участвует в проверке.
     *
     * **Для кастомных платформ:** перечислите события, которые ваш `setQueryData`
     * реально записывает в `controller.eventType`:
     * ```ts
     * class MyPlatformAdapter extends BasePlatform {
     *     supportedEvents: readonly TEventType[] = ['message', 'photo', 'callback'];
     *     // ...
     * }
     * ```
     * Если платформа умеет только текст — поле можно не трогать: базовое значение
     * `['message']` уже корректно. Событий вне `TEventType` (например, платформенная
     * «покупка») в валидации не участвуют — их можно отслеживать в `action()` по
     * `requestObject`.
     *
     * Базовое значение — только `'message'`: самый минимум, верный для любой
     * платформы. Встроенные адаптеры переопределяют поле (Telegram — медиа и
     * callback/inline, VK — callback, MAX — start/edited и т.д.).
     */
    supportedEvents: readonly TEventType[] = ['message'];

    /**
     * Известные ключи опций адаптера (второй аргумент конструктора,
     * `new TelegramAdapter(token, { telegram_parse_mode: 'HTML' })`).
     *
     * Опции адаптера — строковые ключи: опечатка молча игнорируется, и пользователь
     * думает, что опция работает. Поэтому при `init()` (подключении через `bot.use()`)
     * неизвестный ключ даёт предупреждение с подсказкой. Общая для всех адаптеров
     * опция `send_rate_limit` учитывается базовым классом, здесь перечисляются только
     * ключи платформы.
     *
     * **Для кастомных платформ:** перечислите ключи, которые читает ваш адаптер:
     * ```ts
     * class MyPlatformAdapter extends BasePlatform {
     *     protected _knownPlatformOptions: readonly string[] = ['my_option'];
     * }
     * ```
     * Без поля любая переданная опция считается неизвестной — так и задумано:
     * адаптер без опций не должен молча принимать ключи.
     */
    protected _knownPlatformOptions?: readonly string[];

    /**
     * Инициализация адаптера.
     * Определять не обязательно. Стоит указывать в случаях, когда нужно выполнить доп логику, например указать токены или писать какую-то статистику по использованию.
     * @param appContext - Контекст приложения
     */
    init(appContext: AppContext<IDatabaseInfo, TQuery>): void {
        appContext.platforms[this.platformName] = this;
        this.appContext = appContext as AppContext;
        appContext.appConfig.tokens[this.platformName] ??= {};
        this.#warnUnknownPlatformOptions();
    }

    /**
     * Предупреждает об опциях адаптера, которых нет в `_knownPlatformOptions`:
     * неизвестный ключ — почти всегда опечатка, и опция молча игнорируется.
     */
    #warnUnknownPlatformOptions(): void {
        if (!this._platformOptions) {
            return;
        }
        const known = [...BASE_PLATFORM_OPTIONS, ...(this._knownPlatformOptions ?? [])];
        for (const key of Object.keys(this._platformOptions)) {
            if (known.includes(key)) {
                continue;
            }
            let suggestion = '';
            let bestPercent = 0;
            for (const knownKey of known) {
                const percent = similarText(key, knownKey);
                if (percent > bestPercent) {
                    bestPercent = percent;
                    suggestion = knownKey;
                }
            }
            this.appContext?.logWarn(
                `${this.constructor.name}: неизвестная опция "${key}" — она будет проигнорирована.` +
                    (bestPercent >= 60 ? ` Возможно, вы имели в виду "${suggestion}".` : ''),
            );
        }
    }

    /**
     * Создаёт API-фасад платформы для `controller.api` — унифицированный доступ
     * к исходящим возможностям платформы (`sendPhoto`, `answerCallback` и т.д.).
     *
     * Базовая реализация возвращает `null`: фасад считается недоступным. Ядро
     * подключает фасад к контроллеру только у адаптеров, переопределивших этот
     * метод, — поэтому добавить фасад своей платформе можно без правок ядра.
     *
     * **Для кастомных платформ:** если платформа умеет исходящие API-вызовы
     * (отправка медиа, ответ на callback-кнопку), переопределите метод и
     * верните свой фасад `IControllerApi`. Удобно завернуть готовую фабрику
     * и дополнить её, либо собрать фасад с нуля. Для голосовых платформ
     * (ответ формируется телом webhook) переопределять не нужно.
     *
     * @param _controller - Контроллер текущего запроса (не используется
     *   базовой реализацией; доступен переопределяющим методам)
     * @returns Фасад либо `null`, если для платформы он недоступен
     *
     * @example
     * ```ts
     * class MyPlatformAdapter extends BasePlatform {
     *     createApi(controller: BotController): IControllerApi | null {
     *         return makeMyApi(controller); // своя фабрика фасада
     *     }
     * }
     * ```
     */
    createApi(_controller: BotController): IControllerApi | null {
        return null;
    }

    /**
     * Генерирует пример входящего запроса для локального тестирования вашего приложения.
     * Позволяет эмулировать запрос от платформы с заданным текстом, ID пользователя, номером сообщения и состоянием.
     * Необходимо указывать для того, чтобы можно было корректно проверить работоспособность приложения.
     *
     * Обязательно определите метод, если планируется тестирование приложения через инструменты предоставляемые платформой. Это существенно упростит процесс разработки приложения.
     * @param query Запрос пользователя
     * @param userId Идентификатор пользователя
     * @param count Порядковый номер запроса
     * @param state Данные из локального хранилища
     * @returns Пример входящего запроса платформы (Record)
     *
     * @example
     * ```ts
     * // Пример переопределения для кастомной платформы
     * getQueryExample(query, userId, count, state) {
     *     return { text: query, userId, messageId: count, state };
     * }
     * ```
     */
    getQueryExample(
        query: string,
        userId: string,
        count: number,
        state: Record<string, unknown> | string,
    ): Record<string, unknown> {
        // Формат запроса от вашей платформы
        return {
            text: query,
            userId,
            messageId: count,
            state,
        };
    }

    /**
     * Возвращает признак того, соответствует ли запрос текущей платформе или нет
     *
     * @example Кастомная платформа, которая помечает запросы своим заголовком. Здесь только
     * распознаётся формат; подпись запроса проверяет `isCorrectQuery`.
     * ```ts
     * isPlatformOnQuery(query, headers) {
     *   return headers?.['x-my-platform-event'] !== undefined;
     * }
     * ```
     *
     * @example Алиса
     * ```ts
     * isPlatformOnQuery(query) {
     *   return !!(query.request && query.version && query.session);
     * }
     * ```
     * @param query Запрос, который пришел в приложение
     * @param headers Заголовок с которым был отправлен запрос
     * @returns `true`, если запрос относится к этой платформе, иначе `false`
     */
    abstract isPlatformOnQuery(query: TQuery, headers?: Record<string, unknown>): boolean;

    /**
     * Проверяет полученный запрос от платформы на корректность.
     * Из коробки проверка идет по sha256-hmac и **включается только если одновременно заданы**:
     * - `appConfig.tokens[<platformName>].token` — секретный ключ
     * - `this.signatureName` — имя http-заголовка с подписью
     *
     * Если хотя бы один из этих параметров не задан, метод вернёт `true` без проверки — это **opt-in** механизм.
     *
     * **Важно:** не все платформы используют HMAC-SHA256 от тела. Переопределите этот метод
     * в адаптере платформы, если её формат подписи отличается:
     * - **Telegram** — переопределён (использует plain `x-telegram-bot-api-secret-token`).
     * - **Viber** — умолчание корректно (Viber шлёт `x-viber-content-signature` как HMAC-SHA256(auth_token, body)).
     * - **VK** — переопределён: сверяет поле `secret` из тела запроса с `secret_key` из конфигурации
     *   (plain-сравнение через timingSafeEqual, без HMAC).
     * - **Max** — переопределён: сверяет заголовок `x-max-bot-api-secret` со значением webhook-secret
     *   (`options.secret` / `tokens.max_app.webhookSecret`).
     * - Для платформ без подписи (Alisa, SmartApp) проверка пропускается из-за отсутствия `signatureName`.
     *   У Маруси подпись есть, но её ключ — отдельное поле `webhookSecret` (не `token`):
     *   проверка включается опцией `marusia_verify_signature` и переопределена в `MarusiaAdapter.isCorrectQuery`.
     *
     * @param query - Объект запроса от платформы
     * @param headers - HTTP-заголовки запроса
     * @returns `true` — запрос валиден / проверка не включена, `false` — подпись не сошлась или отсутствует.
     */
    isCorrectQuery(query: TQuery, headers?: Record<string, unknown>): boolean {
        const platformToken = this.appContext?.appConfig.tokens[this.platformName];
        if (platformToken?.token && this.signatureName) {
            if (!headers?.[this.signatureName]) {
                return false;
            }

            const token = platformToken.token as string;
            const payload = typeof query === 'string' ? query : JSON.stringify(query);
            return verifyHmacSha256(token, payload, headers[this.signatureName]);
        }
        return true;
    }

    /**
     * Проверка подписи включена, когда выполнены оба условия базовой HMAC-схемы:
     * задан секрет платформы и имя заголовка подписи. Платформы, переопределившие
     * `isCorrectQuery` (Telegram, VK, MAX), переопределяют и этот метод —
     * источник секрета у них другой (webhookSecret / secret_key).
     *
     * Используется ядром при старте для предупреждения о вебхуке без защиты.
     */
    isSignatureCheckEnabled(): boolean {
        return Boolean(
            this.appContext?.appConfig.tokens[this.platformName]?.token && this.signatureName,
        );
    }

    /**
     * Умеет ли платформа подписывать вебхук. По умолчанию — да, если задан
     * `signatureName` (подпись в заголовке) или переопределён `isSignatureCheckEnabled`
     * (подпись в теле, как у VK). По этому признаку `bot.start()` различает
     * отсутствие заявленной проверки источника и выключенную проверку подписи.
     *
     * @returns `true`, если у платформы есть механизм подписи вебхука
     *
     * @example
     * ```ts
     * class MyAdapter extends BasePlatform {
     *     // Платформа подписывает запрос полем в теле, заголовка нет
     *     isSignatureSupported(): boolean {
     *         return true;
     *     }
     * }
     * ```
     */
    isSignatureSupported(): boolean {
        return (
            Boolean(this.signatureName) ||
            this.isSignatureCheckEnabled !== BasePlatform.prototype.isSignatureCheckEnabled
        );
    }

    /**
     * Сколько платформа ждёт ответа на запрос, мс. По умолчанию `null` — срока нет
     * (мессенджеры). Голосовые адаптеры возвращают `MAX_TIME_REQUEST`: по нему ядро
     * ограничивает ожидание в очереди запросов пользователя.
     *
     * @returns Срок ответа в мс или `null`, если срока нет
     *
     * @example
     * ```ts
     * class MyVoiceAdapter extends BasePlatform {
     *     getResponseTimeout(): number | null {
     *         return this.MAX_TIME_REQUEST;
     *     }
     * }
     * ```
     */
    getResponseTimeout(): number | null {
        return null;
    }

    /**
     * Обрабатывает входящий запрос и заполняет контроллер данными.
     *
     * Обязательно установите:
     * - `controller.userCommand` и `controller.originalUserCommand` — текст сообщения пользователя
     * - `controller.userId` — уникальный ID пользователя
     * - `controller.appType` = this.platformName
     *
     * Опционально:
     * - `controller.userToken` — если платформа присылает токен авторизации
     * - `controller.userMeta` — если платформа присылает метаданные
     * - `controller.state` — если платформа поддерживает локальное хранилище
     * - `controller.nlu` — если платформа присылает NLU/интенты (через `controller.nlu.setNlu(...)`)
     *
     * @returns `false`, если запрос повреждён или не может быть обработан; иначе `true`
     * @param query Запрос от платформы
     * @param controller Контроллер приложения
     */
    abstract setQueryData(query: TQuery, controller: BotController): boolean | Promise<boolean>;

    /**
     * Формирует тело ответа для отправки пользователю.
     *
     * Возвращает платформо-специфичный ответ (например, JSON для Алисы).
     * Для платформ, которые отправляют ответ напрямую (например, Telegram через `sendMessage`),
     * метод может возвращать строку `'ok'` или объект.
     *
     * @param controller - контроллер с готовым ответом
     * @param stateData - данные для локального хранилища
     * @returns ответ в формате, понятном платформе
     */
    abstract getContent(
        controller: BotController,
        stateData?: Record<string, unknown> | null,
    ): TContent;

    /**
     * Формирует ответ на запрос оценки (по умолчанию — обычный ответ {@link getContent};
     * спец-формат — например, SmartApp).
     * @param controller - контроллер приложения
     */
    public getRatingContext(controller: BotController): TContent {
        return this.getContent(controller);
    }

    /**
     * Отправка текста пользователю
     * Для активных рассылок, когда навык или бот начинает диалог первым
     * (например, уведомление). Строку метод оборачивает в контроллер,
     * готовый контроллер отправляет как есть.
     *
     * Переопределяйте метод только при необходимости: если текущая реализация
     * по техническим причинам не подходит.
     *
     * Если платформа не умеет начинать диалог сама, верните `false`.
     * @param userId ID пользователя, которому нужно отправить сообщение
     * @param controllerOrText Контроллер приложения или текст. Для простого текста
     * можно передать строку; для картинки, звука или другого содержимого заполните контроллер.
     * @returns Результат getContent() — ответ в формате платформы (TContent); `false`, если платформа
     * не поддерживает рассылку или отклонила отправку (адаптер выставил `platformOptions.sendFailed`)
     *
     * @example
     * ```ts
     * // Отправка простого текста
     * adapter.send('user123', 'Привет!');
     *
     * // Отправка через контроллер (текст + кнопки/карточки)
     * const controller = new BaseBotController(appContext);
     * controller.text = 'Уведомление';
     * adapter.send('user123', controller);
     * ```
     */
    send(userId: string | number, controllerOrText: BotController | string): TContent | boolean {
        let controller: BotController;
        if (typeof controllerOrText === 'string') {
            controller = new BaseBotController(this.appContext);
            controller.text = controllerOrText;
        } else {
            controller = controllerOrText;
        }
        const delay = this.#reserveSendSlot();
        if (delay > 0) {
            // Таймер без unref(): отправку ждут (cron, рассылка), и процесс не должен
            // завершиться, пока сообщение стоит в очереди.
            return new Promise<void>((resolve) => setTimeout(resolve, delay)).then(() =>
                this.#sendNow(controller, userId),
            ) as TContent;
        }
        return this.#sendNow(controller, userId);
    }

    /**
     * Резервирует время отправки по лимиту {@link sendLimit}: сообщения идут не чаще лимита,
     * даже если `send()` вызывают параллельно.
     * @returns Сколько миллисекунд ждать до отправки (0 — сразу)
     */
    #reserveSendSlot(): number {
        const limit = this.#resolveSendLimit();
        if (limit <= 0) {
            return 0;
        }
        const now = Date.now();
        const sendAt = Math.max(now, this.#nextSendAt);
        this.#nextSendAt = sendAt + 1000 / limit;
        return sendAt - now;
    }

    /**
     * Разрешённый лимит отправок в секунду: опция адаптера `send_rate_limit`, иначе {@link sendLimit}.
     * Нечисловое значение трактуется как «без ограничения».
     * @returns Лимит (0 — без ограничения)
     */
    #resolveSendLimit(): number {
        const option = Number(this._platformOptions?.send_rate_limit);
        const limit = option > 0 ? option : (this.sendLimit ?? 0);
        return Number.isFinite(limit) && limit > 0 ? limit : 0;
    }

    /**
     * Учитывает дополнительные вызовы API платформы в лимите отправки ({@link sendLimit}),
     * не ожидая очереди.
     *
     * Один {@link send} — не всегда один вызов API: например, отправка карточки VK с
     * незакэшированной картинкой — это ещё и загрузка (photos.getMessagesUploadServer,
     * photos.saveMessagesPhoto), а методами платформы делится общий лимит запросов/с.
     * Вызывайте перед вспомогательными API-вызовами своей отправки (из `getContent`
     * адаптера или обработчика карточек) — очередь рассылки разредится, и платформа
     * не ответит ошибкой «Too many requests».
     *
     * @param count Сколько дополнительных вызовов API сейчас будет сделано
     *
     * @example
     * ```ts
     * // Адаптер с загрузкой медиа: две подготовки + сама отправка
     * // (отправку send() учтёт сам)
     * this.consumeSendLimit(2);
     * const upload = await myApi.uploadPhoto(controller, path);
     * ```
     */
    public consumeSendLimit(count: number): void {
        const limit = this.#resolveSendLimit();
        if (limit <= 0 || !Number.isFinite(count) || count <= 0) {
            return;
        }
        this.#nextSendAt = Math.max(Date.now(), this.#nextSendAt) + (count * 1000) / limit;
    }

    /**
     * Отправляет сообщение (часть {@link send}) и переводит ошибку отправки в `false`.
     *
     * Адресат — аргумент `send()`: один контроллер можно по очереди отправить разным людям.
     * После отправки `userId`, `chatId`, `threadId` и `isProactive` не меняются:
     * если передан контроллер текущего запроса, его ответ и `userData` не должны уйти другому
     * пользователю, а адрес чата/темы запроса не должен перехватить рассылку. Адрес sendTo()
     * живёт в `options.chatId`/`options.threadId` — его restore не трогает.
     * @param controller Контроллер сообщения
     * @param userId Адресат
     * @returns Результат getContent() или `false`
     */
    #sendNow(controller: BotController, userId: string | number): TContent | boolean {
        const options = controller.platformOptions;
        const previousUserId = controller.userId;
        const previousChatId = controller.chatId;
        const previousThreadId = controller.threadId;
        const wasProactive = options.isProactive === true;
        const restore = (): void => {
            controller.userId = previousUserId;
            controller.chatId = previousChatId;
            controller.threadId = previousThreadId;
            if (!wasProactive) {
                delete options.isProactive;
            }
        };
        controller.userId = userId;
        controller.chatId = null;
        // `send()` адресует личный диалог: тема входящего запроса осталась бы
        // чужой (например, тема форума Telegram) и увела бы сообщение не туда.
        // Явная тема — только через `sendTo()` (`options.threadId`).
        controller.threadId = options.threadId ?? null;
        options.isProactive = true;
        options.sendFailed = false;
        delete options.emptyResponse;
        delete options.responseSent;
        // Предыдущая отправка того же контроллера не должна отдавать свой id/адрес.
        delete options.sentMessageId;
        delete options.sentMessageRef;
        let content: TContent;
        try {
            content = this.getContent(controller);
        } catch (e) {
            restore();
            throw e;
        }
        if (isPromise(content)) {
            return content.then(
                (res) => {
                    restore();
                    return options.sendFailed ? false : res;
                },
                (e: unknown) => {
                    restore();
                    throw e;
                },
            ) as TContent;
        }
        restore();
        return options.sendFailed ? false : content;
    }

    /** Отмечает отсутствие содержимого отдельно от ошибки API.
     * @param controller Контроллер запроса. @returns Ничего.
     * @example `this.markEmptyResponse(controller);`
     */
    protected markEmptyResponse(controller: BotController): void {
        if (this.appContext?.diagnostics) {
            controller.platformOptions.emptyResponse = true;
        }
    }

    /**
     * Отмечает в контроллере, что платформа отклонила отправку: тогда {@link send} вернёт `false`.
     * Вызывается в `getContent` с результатом запроса отправки; тело ответа на вебхук не меняется.
     * @param controller Контроллер ответа
     * @param result Результат запроса к API (`null`/`false` — ошибка)
     *
     * @example
     * ```ts
     * this.checkSendResult(controller, await myApi.sendMessage(chatId, controller.text));
     * return 'ok';
     * ```
     */
    protected checkSendResult(controller: BotController, result: unknown): void {
        if (!result) {
            controller.platformOptions.sendFailed = true;
            return;
        }
        if (this.appContext?.diagnostics) {
            controller.platformOptions.responseSent = true;
        }
        // Ссылка для bot.sendTo(): идентификатор доставленного сообщения извлекает
        // сам адаптер — формат ответа API знает только он. Берём первую отправку
        // контроллера: у медиагрупп последующие вызовы checkSendResult не должны
        // перезаписывать уже захваченный id.
        if (controller.platformOptions.sentMessageId === undefined) {
            const id = this.#getSentMessageId(result);
            if (id !== null && id !== undefined) {
                controller.platformOptions.sentMessageId = id;
            }
        }
        // Адрес, который платформа фактически использовала: sendTo({userId})
        // может открыть DM с другим chatId. Уточняем только при проактивной
        // отправке — обычному ответу на вебхук ссылка не нужна.
        if (
            controller.platformOptions.isProactive === true &&
            controller.platformOptions.sentMessageRef === undefined
        ) {
            const sentRef = this.#getSentMessageRef(result, {
                platform: this.platformName,
                ...(controller.userId !== null ? { userId: controller.userId } : {}),
                ...(controller.platformOptions.chatId !== undefined
                    ? { chatId: controller.platformOptions.chatId }
                    : {}),
                ...(controller.threadId !== null ? { threadId: controller.threadId } : {}),
            });
            if (sentRef) {
                controller.platformOptions.sentMessageRef = sentRef;
            }
        }
    }

    /**
     * Тело подтверждения для необработанного запроса (turnConcurrency: 'drop'/'latest',
     * переполнение очереди 'serial'). Стандартные чат-платформы принимают любое 2xx-тело;
     * переопределите, если платформе нужен особый формат.
     * @returns Тело подтверждения платформы
     */
    public getBusyResponse(): string {
        return 'ok';
    }

    /**
     * Показывает индикатор «печатает» — контракт `IPlatformAdapter.sendTyping`
     * (`bot.typing()`, `bot.streaming()`). Базовая реализация отвечает
     * `false`: у платформы нет такого API. Переопределите, если платформа умеет
     * показывать набор текста, — тогда `Bot.streaming()` покажет «печатает»,
     * пока первое сообщение не отправлено.
     * @param _controller Контроллер с адресом чата (`chatId`/`userId`)
     * @returns `true`, если платформа показала индикатор
     */
    public sendTyping(_controller: BotController): boolean | Promise<boolean> {
        return false;
    }

    /**
     * Сбрасывает таймер начала обработки запроса (private).
     * Вызывается из {@link updateTimeStart}.
     */
    #initProcessingTime(controller: BotController): void {
        controller.platformOptions.timeStart = coarseTime();
    }

    /**
     * Публичная точка входа для сброса времени начала обработки запроса.
     * Вызывайте перед началом бизнес-логики, чтобы метрики
     * (см. {@link getProcessingTime}) считались отсюда.
     *
     * @remarks Метка берётся из общих грубых часов процесса (обновляются раз в
     * 10 мс, не держат event loop): точность — около 10 мс. Для собственных
     * микросекундных замеров берите `performance.now()` сами.
     */
    public updateTimeStart(controller: BotController): void {
        this.#initProcessingTime(controller);
    }

    /**
     * Получает время выполнения запроса в миллисекундах: от метки
     * {@link updateTimeStart} до текущего момента.
     *
     * @remarks Считается по тем же грубым часам, что и метка: точность около
     * 10 мс, длительность может быть завышена на величину отставания метки.
     * @returns {number} Время выполнения запроса, мс
     */
    public getProcessingTime(controller: BotController): number {
        return coarseTime() - (controller.platformOptions.timeStart as number);
    }

    /**
     * При превышении допустимого времени обработки запроса логирует информацию.
     * Вызывается вручную в конце `getContent()` голосовых адаптеров (Alisa, Marusia, SmartApp);
     * адаптеры чат-платформ его не вызывают.
     * - `>= WARNING_TIME_REQUEST` (по умолчанию 2500 мс) — warning в лог.
     * - `>= MAX_TIME_REQUEST` (по умолчанию 3900 мс) — текст ошибки пишется
     *   в controller.platformOptions.error (не в лог).
     *
     * Пороги вынесены в `protected` поля — при необходимости переопределите в потомке.
     */
    protected _timeLimitLog(controller: BotController): void {
        if (this.appContext?.diagnostics) {
            return;
        }
        const timeEnd: number = this.getProcessingTime(controller);
        if (timeEnd >= this.MAX_TIME_REQUEST) {
            controller.platformOptions.error = `${this.constructor.name}:getContent(): Превышено ограничение на отправку ответа. Время ответа составило: ${timeEnd / 1000} сек.`;
        } else if (timeEnd >= this.WARNING_TIME_REQUEST) {
            this.appContext?.logWarn(
                `${this.constructor.name}:getContent(): Время ответа составило: ${timeEnd / 1000} сек, рекомендуется проверить нагрузку на сервер, и корректность работы самого приложения.`,
            );
        }
    }

    /**
     * Дополнительная обработка для звуков.
     * В данном методе стоит реализовать логику, с помощью которой будут наложены дополнительные эффекты для озвучивания текста пользователю
     * @param _controller - Контроллер бота
     */
    soundProcessing(_controller: BotController): void | Promise<void> {
        // custom logic
    }

    /**
     * Инициализирует TTS (Text-to-Speech) в контроллере.
     * Обрабатывает звуки и стандартные звуковые эффекты
     * @param controller Контроллер приложения
     * @protected
     */
    protected _initTTS(controller: BotController): void | Promise<void> {
        const tts = controller.tts ?? controller.text;
        // Два includes не делаем для пустого/1-символьного текста: маркер звука
        // (#key#, <speaker) не короче 2 символов — проверка бессмысленна, а это
        // горячий путь на каждый запрос. Пустой tts останавливает и присвоение:
        // soundProcessing всё равно получил бы пустую строку.
        const sound =
            controller.isSoundInit() || (tts.length > 1 && (tts.includes('#') || tts.includes('<')))
                ? controller.sound
                : null;
        if (sound && (sound.sounds.length || sound.isUsedStandardSound)) {
            controller.tts = tts;
            return this.soundProcessing(controller);
        }
    }

    /**
     * Указывает, поддерживает ли платформа локальное хранилище.
     *
     * @param _controller - контроллер приложения
     * @returns `true`, если локальное хранилище доступно
     */
    isLocalStorage(_controller: BotController): boolean {
        return false;
    }

    /**
     * Получает данные из локального хранилища платформы.
     *
     * @param _controller - контроллер приложения
     * @returns данные, сохранённые ранее
     */
    getLocalStorage<TStorageResult = unknown>(
        _controller: BotController,
    ): TStorageResult | Promise<TStorageResult> {
        return null as TStorageResult;
    }

    /**
     * Сохраняет данные в локальное хранилище платформы.
     *
     * @param _data - данные для сохранения
     * @param _controller - контроллер приложения
     */
    setLocalStorage<TStorageData>(
        _data: TStorageData,
        _controller: BotController,
    ): void | Promise<void> {
        // Базовая реализация пуста — переопределяется в наследниках при необходимости
    }

    /**
     * Метод-флаг: указывает, что платформа голосовая (например, Алиса, Маруся).
     * @deprecated Совместимый legacy-шим для старого кода. Наборы botPlatforms/voicePlatforms
     * и ядро классифицируют адаптер по экземплярному полю {@link isVoice}; переопределяйте поле.
     */
    static isVoice(): boolean {
        return true;
    }
}
