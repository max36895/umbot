/**
 * Модуль для тестирования вашего приложения.
 * Предоставляет инструменты для отладки и тестирования функциональности итогового приложения
 */
import type { TAppType, THttpClient } from './interfaces/IAppContext';

import { BotController, IUserData, BaseBotController } from '../controller';
import { Bot, TBotControllerClass } from './Bot';
import type { TBotAuth, TBotContent, TRunResult } from './interfaces/IBot';
import type { IButtonType } from '../components/button/Button';
import { stdin } from '../utils/';
import { performance } from 'node:perf_hooks';
import { successfulTestResponse, withHttpCapture } from './utils/testHttp';

/**
 * Функция для получения конфигурации пользовательского приложения
 *
 * @remarks Сохранён для обратной совместимости (2.x): самим фреймворком не
 * используется — кастомные платформы подключаются через `BasePlatform`
 * (см. `getQueryExample`).
 *
 * @callback TUserBotConfigCb
 * @param query - Пользовательский запрос
 * @param userId - Идентификатор пользователя
 * @param count - Номер сообщения в диалоге
 * @returns Конфигурация для пользовательского приложения
 */
export type TUserBotConfigCb = (query: string, userId: string, count: number) => unknown;

/**
 * Детали ответа бота из `BotTest.simulate(..., { withDetails: true })`.
 *
 * `result` — то, что вернул `run()` для платформы (у голосовых это готовый
 * JSON-ответ), `text`/`tts` — поля контроллера после обработки, `buttons` —
 * добавленные кнопки в универсальном виде (до платформенной конвертации):
 * этого достаточно, чтобы ассертить ответ чат-платформы, который сам `run()`
 * не возвращает ('ok').
 */
export interface IBotTestDetails {
    /** Прямой результат `run()` платформы */
    result: TRunResult;
    /** Текст ответа контроллера */
    text: string;
    /** TTS-текст ответа контроллера */
    tts: string | null;
    /** Добавленные кнопки (до конвертации в формат платформы) */
    buttons: IButtonType[];
    /**
     * Исходящие HTTP-запросы, перехваченные при `captureOutgoing: true`.
     * В обычном `withDetails` поля нет.
     */
    outgoing?: IBotTestOutgoingRequest[];
}

/**
 * Перехваченный исходящий HTTP-запрос `BotTest.simulate({ captureOutgoing: true })`.
 *
 * Тело из `init` сохраняется как есть; тело `Request` читается из копии:
 * текст, `FormData` или бинарный `Buffer`. Запросы,
 * сделанные адаптером напрямую через глобальный `fetch` мимо
 * `appContext.httpClient`, не перехватываются.
 *
 * @example
 * ```ts
 * import { BotTest } from 'umbot/test';
 *
 * declare const bot: BotTest;
 *
 * const details = await bot.simulate('меню', { platform: 'telegram', captureOutgoing: true });
 * const body = JSON.parse(details.outgoing[0].body as string);
 * console.log(body.chat_id); // 'test_user'
 * ```
 */
export interface IBotTestOutgoingRequest {
    /** Адрес запроса */
    url: string;
    /** HTTP-метод (`GET`, `POST`, …) */
    method: string;
    /** Заголовки запроса (имена в нижнем регистре) */
    headers: Record<string, string>;
    /** Тело запроса: исходный `BodyInit`, декодированное тело `Request` или `null` */
    body: unknown;
}

/**
 * Детали `BotTest.simulate(..., { captureOutgoing: true })`: к обычным деталям
 * добавлен обязательный список перехваченных запросов.
 *
 * @example
 * ```ts
 * import { BotTest, type IBotTestOutgoingDetails } from 'umbot/test';
 *
 * declare const bot: BotTest;
 *
 * const details: IBotTestOutgoingDetails = await bot.simulate('меню', {
 *     platform: 'telegram',
 *     captureOutgoing: true,
 * });
 * details.outgoing; // IBotTestOutgoingRequest[]
 * ```
 */
export interface IBotTestOutgoingDetails extends IBotTestDetails {
    /** Перехваченные исходящие HTTP-запросы */
    outgoing: IBotTestOutgoingRequest[];
}

/**
 * Опции `BotTest.simulate`: платформа, пользователь, состояние запроса
 * и режим перехвата исходящих вызовов.
 *
 * @example
 * ```ts
 * import { BotTest, type ISimulateOptions } from 'umbot/test';
 *
 * declare const bot: BotTest;
 * const options: ISimulateOptions = { platform: 'telegram', userId: '42' };
 * await bot.simulate('привет', options);
 * ```
 */
export interface ISimulateOptions {
    /** Платформа запроса; без неё — `this.appType`, если задан, иначе первая зарегистрированная */
    platform?: TAppType;
    /** ID пользователя в примере запроса */
    userId?: string;
    /** Номер сообщения в сессии (у Алисы `0` — запуск навыка) */
    count?: number;
    /** Начальное состояние платформы (`state.session` у голосовых) */
    state?: Record<string, unknown> | string;
    /**
     * Вернуть детали ответа (`{ result, text, tts, buttons }`) вместо одного
     * результата `run()`. Меняет тип возвращаемого значения `simulate()`.
     */
    withDetails?: boolean;
    /** Не глушить отправку ответа: перехватывать HTTP-вызовы вместо реальной сети */
    captureOutgoing?: boolean;
    /** Ответы API при captureOutgoing: клиент-заглушка, который не обращается к сети */
    httpClient?: THttpClient;
}

/**
 * Параметры для тестирования приложения.
 * Определяют поведение и отображение результатов тестирования
 */
export interface IBotTestParams {
    /**
     * Отображать полный ответ навыка
     * @defaultValue false
     */
    isShowResult?: boolean;

    /**
     * Отображать данные из хранилища
     * @defaultValue false
     */
    isShowStorage?: boolean;

    /**
     * Отображать время выполнения запроса
     * @defaultValue true
     */
    isShowTime?: boolean;
}

interface IResponse {
    response: {
        text: string;
        tts: string;
    };
}

/**
 * Консольный тест навыка или бота без публикации: интерактивный режим и `run()`
 * по сохранённому payload. Платформу задаёт `appType`; если он не указан или
 * равен `auto`, `test()` берёт первую зарегистрированную платформу.
 *
 * Особенность `run()` без явного `appType`: он принудительно использует `alisa` (а не первую
 * зарегистрированную платформу) — поэтому при тестировании только чат-платформ передавайте
 * `appType` явно: `bot.run('telegram', ...)`. Интерактивный `test()` использует первую
 * зарегистрированную платформу, как описано выше.
 *
 * @extends Bot
 *
 * @example
 * ```ts
 * const botTest = new BotTest();
 * botTest.setPlatformParams({
 *   intents: [{
 *     name: 'greeting',
 *     slots: ['привет', 'здравствуйте']
 *   }]
 * });
 * botTest.initBotController(MyController);
 *
 * // Запуск тестирования
 * await botTest.test({
 *   isShowResult: true,
 *   isShowStorage: true
 * });
 * ```
 *
 * @group Основное
 */
export class BotTest extends Bot {
    protected _botController: BotController;
    // Состояние контроллера после run() читают консольный test() и simulate():
    // только на их время ядро не очищает контроллер. webhook-пути очищают его как у Bot.
    // Счётчик, а не флаг: вложенные вызовы не снимают защиту друг друга.
    #keepTurnState = 0;

    /**
     * Создает тестовое приложение. Контроллер опционален — если не передан,
     * используется BaseBotController.
     *
     * @param {TAppType} [type] - Тип платформы (по умолчанию автоопределение)
     * @param {TBotControllerClass} [botController] - Класс контроллера с логикой приложения
     * @returns Созданный экземпляр BotTest
     *
     * @example
     * ```ts
     * const botTest = new BotTest('alisa', MyController);
     * ```
     */
    constructor(type?: TAppType, botController?: TBotControllerClass) {
        super(type, botController);
        if (botController) {
            this._botController = new botController(this.getAppContext());
        } else {
            this._botController = new BaseBotController(this.getAppContext());
        }
        this._setBotController(this._botController);
    }

    /**
     * Переустанавливает класс контроллера и обновляет переиспользуемый тестовый экземпляр.
     *
     * @param {TBotControllerClass} fn - Новый класс контроллера
     * @returns {this} Текущий экземпляр для цепочки вызовов
     *
     * @example
     * ```ts
     * botTest.initBotController(MyController); // заменить контроллер между тестами
     * ```
     */
    initBotController(fn: TBotControllerClass): this {
        this._botController = new fn(this.getAppContext());
        this._setBotController(this._botController);
        return super.initBotController(fn);
    }

    #showInfo(
        { isShowResult = false, isShowStorage = false, isShowTime = true }: IBotTestParams,
        result: IResponse,
        timeStart: number,
    ): void {
        if (isShowResult) {
            console.log(`Ответ в формате платформы: > ${JSON.stringify(result)}`);
        }
        if (isShowStorage) {
            console.log(`Данные в базе > ${JSON.stringify(this._botController.userData)}`);
            console.log(`Данные в хранилище > ${JSON.stringify(this._botController.state)}`);
        }
        if (isShowTime) {
            const endTime: number = performance.now() - timeStart;
            console.log(`Время выполнения: ${endTime.toFixed(3)}мс`);
        }
    }

    /**
     * Запускает интерактивное тестирование приложения.
     * Позволяет вводить команды и получать ответы в консоли.
     * Также, если не задан `setAppMode` равный `strict_prod`, то режим автоматически выставится в `dev`
     *
     * @param {IBotTestParams} [params] - Параметры тестирования
     * @returns {Promise<void>}
     *
     * @example
     * ```ts
     * // Базовое тестирование
     * await botTest.test();
     *
     * // Расширенное тестирование с отображением всех данных
     * await botTest.test({
     *   isShowResult: true,
     *   isShowStorage: true,
     *   isShowTime: true
     * });
     * ```
     */
    public async test(params: IBotTestParams = {}): Promise<void> {
        let count: number = 0;
        let state: string | IUserData = {};
        let isEnd = false;
        if (this.getAppContext().appMode !== 'strict_prod') {
            this.setAppMode('dev');
        }
        do {
            let query;
            if (count === 0) {
                console.log("Для выхода введите 'exit'\n");
                query = 'Привет';
            } else {
                query = await stdin();
                if (
                    query === 'exit' ||
                    (!query && (process.stdin.readableEnded || process.stdin.destroyed))
                ) {
                    break;
                }
            }
            if (!this._content) {
                this.setContent(JSON.stringify(this.getSkillContent(query, count, state)));
            }
            const timeStart: number = performance.now();
            if (typeof this._content === 'string') {
                this.setContent(JSON.parse(this._content));
            }
            this._setBotController(this._botController);
            // Выставляем на каждой итерации: clearStoreData() сбрасывает флаг,
            // и адаптеры ушли бы в реальные API платформ из консольного теста.
            this._botController.skipAutoReply = true;

            this.#keepTurnState += 1;
            let result: IResponse;
            try {
                result = (await this.run(this.appType)) as IResponse;
            } finally {
                this.#keepTurnState -= 1;
            }
            const platformAdapter = this.getAppContext().platforms;

            let strRes;
            if (
                this._botController.appType &&
                platformAdapter?.[this._botController.appType]?.isVoice
            ) {
                if (result.response?.text) {
                    strRes = result.response.text;
                } else {
                    strRes = result.response?.tts || 'пусто';
                }
            } else {
                strRes = this._botController.text;
            }

            this.#showInfo(params, result, timeStart);
            console.log(`\nОтвет: > ${strRes}`);

            if (this._botController.isEnd) {
                isEnd = true;
            } else {
                console.log('Ваш запрос: > ');
                this.setContent(null);
                this._botController.text = this._botController.tts = '';
                state = this._botController.userData;
                count++;
                this._botController.clearStoreData();
            }
        } while (!isEnd);
    }

    protected _clearState(botController: BotController): void {
        if (this.#keepTurnState > 0) {
            return;
        }
        super._clearState(botController);
    }

    /**
     * Формирует конфигурацию для тестирования конкретной платформы.
     * Создает структуру данных, соответствующую формату выбранной платформы
     *
     * @param query - Пользовательский запрос
     * @param count - Номер сообщения в диалоге
     * @param state - Данные из хранилища
     * @returns Конфигурация для выбранной платформы
     *
     * @protected
     */
    protected getSkillContent(
        query: string,
        count: number,
        state: Record<string, unknown> | string,
    ): unknown {
        /**
         * Все переменные используются внутри шаблонов
         */
        const userId: string = 'user_local_test';
        let appType = this.appType;
        if (appType === 'auto') {
            // Если платформы не зарегистрированы, откатываемся на документированный
            // дефолт 'alisa' (как в run()) вместо падения на undefined.
            appType = Object.keys(this.getAppContext().platforms)[0] || 'alisa';
            this.appType = appType;
        }
        const platformAdapter = appType ? this.getAppContext().platforms[appType] : undefined;
        if (platformAdapter && !platformAdapter.isVoice) {
            this._botController.skipAutoReply = false;
        }
        if (platformAdapter) {
            return platformAdapter.getQueryExample(query, userId, count, state);
        }
        return null;
    }

    /**
     * Запускает обработку запроса
     * Не рекомендуется вызывать самостоятельно, ответственность за вызов метода лежит на классе.
     * @param {TAppType | null} [appType] - Тип платформы. Если не передан, принудительно используется `alisa` (автоопределение в BotTest не выполняется)
     * @param {TBotContent} [content] - Содержимое запроса: JSON-строка, объект или null
     * @param {TBotAuth} [auth] - Авторизационный токен пользователя
     * @param {string} [clientIp] - IP-адрес клиента для middleware (например, `ipFilter`)
     * @returns {Promise<TRunResult>} Результат обработки запроса
     *
     * @example
     * ```ts
     * const result = await botTest.run('alisa', JSON.stringify(query));
     * const fromObject = await botTest.run('telegram', { message: { text: 'привет' } });
     * ```
     */
    public run(
        appType?: TAppType | null,
        content?: TBotContent,
        auth?: TBotAuth,
        clientIp?: string,
    ): Promise<TRunResult> {
        this.appType = appType || 'alisa';
        this._botController.appType = appType || 'alisa';
        return super.run(appType, content, auth, clientIp);
    }

    /**
     * Упрощённый способ вызвать `bot.run(...)` с автоматической подготовкой query.
     *
     * Если запрашиваемая платформа зарегистрирована в `platforms` — используется её
     * `getQueryExample` для генерации валидного payload. Иначе метод выбрасывает
     * исключение (throw new Error).
     *
     * @remarks
     * На время симуляции включается `skipAutoReply`, поэтому чат-платформы
     * (Telegram, VK, Viber, Max) НЕ отправляют сообщение в реальное API —
     * их `getContent()` возвращает `'ok'`. Текст ответа в этом случае остаётся
     * в `text` контроллера. Для голосовых платформ результатом будет готовый
     * JSON-ответ платформы (например, `res.response.text`).
     *
     * `captureOutgoing: true` снимает `skipAutoReply` и подменяет
     * `appContext.httpClient` на перехватчик: реальные запросы не уходят,
     * а в деталях появляется `outgoing` — адрес, метод, заголовки и тело.
     * Перехватываются только вызовы через `appContext.httpClient`;
     * адаптер, который ходит глобальным `fetch` напрямую, не покрывается.
     * Загрузка вложений по URL идёт отдельным транспортом: чтобы `getAttachments(...).download()`
     * не ходил в сеть, задайте `bot.getAppContext().attachmentHttpClient`.
     * Для зависимых от API сценариев передайте `httpClient` с тестовыми ответами.
     * По умолчанию возвращается успешный ответ. Для одиночной отправки VK используется тестовый ID 1.
     * URL и заголовки сохраняются без маскирования: используйте тестовые токены.
     *
     * @example
     * ```ts
     * const tester = new BotTest();
     * tester.use(new AlisaAdapter());
     * tester.addCommand('start', ['привет'], (_, ctx) => { ctx.text = 'Привет!'; });
     *
     * // Голосовая платформа: ответ приходит в формате платформы
     * const res = await tester.simulate('привет', { platform: 'alisa' }) as {
     *   response: { text: string };
     * };
     * console.log(res.response.text); // 'Привет!'
     *
     * // Чат-платформа: отправка в API пропускается, результат — 'ok',
     * // а текст ответа доступен через контроллер
     * tester.use(new TelegramAdapter('token'));
     * await tester.simulate('привет', { platform: 'telegram' }); // 'ok'
     *
     * // Ассерт ответа чат-платформы без доступа к контроллеру:
     * const details = await tester.simulate('привет', {
     *     platform: 'telegram',
     *     withDetails: true,
     * });
     * console.log(details.text); // 'Привет!'
     * console.log(details.buttons.map((b) => b.title)); // заголовки кнопок
     *
     * // Проверка реального исходящего запроса без сети:
     * const sent = await tester.simulate('привет', {
     *     platform: 'telegram',
     *     captureOutgoing: true,
     * });
     * const body = JSON.parse(sent.outgoing[0].body as string);
     * console.log(body.text); // 'Привет!'
     * ```
     *
     * @param query Текст пользователя (например, "привет")
     * @param options Параметры симуляции: platform, userId, count, state,
     *   withDetails, captureOutgoing, httpClient (ответы API при перехвате)
     * @returns Ответ платформы (результат `run()`), либо с `withDetails: true` —
     *   детали ответа ({@link IBotTestDetails}: результат, текст, TTS и кнопки);
     *   с `captureOutgoing: true` — детали с обязательным `outgoing`
     *   ({@link IBotTestOutgoingDetails})
     */
    public simulate(
        query: string,
        options: ISimulateOptions & { captureOutgoing: true; withDetails?: boolean },
    ): Promise<IBotTestOutgoingDetails>;
    public simulate(
        query: string,
        options: ISimulateOptions & { withDetails: true; captureOutgoing?: false },
    ): Promise<IBotTestDetails>;
    public simulate(
        query: string,
        options?: ISimulateOptions & { withDetails?: false; captureOutgoing?: false },
    ): Promise<TRunResult>;
    public simulate(
        query: string,
        options: ISimulateOptions & { withDetails?: boolean; captureOutgoing?: boolean },
    ): Promise<TRunResult | IBotTestDetails | IBotTestOutgoingDetails>;
    public async simulate(
        query: string,
        options: ISimulateOptions & { withDetails?: boolean; captureOutgoing?: boolean } = {},
    ): Promise<TRunResult | IBotTestDetails | IBotTestOutgoingDetails> {
        const {
            platform = this.appType !== 'auto' ? (this.appType as TAppType) : undefined,
            userId = 'test_user',
            count = 0,
            state = {},
            captureOutgoing = false,
        } = options;
        // appType по умолчанию — 'auto', поэтому при отсутствии явной платформы
        // берём первую зарегистрированную (как в getSkillContent).
        const targetPlatform =
            platform ?? (Object.keys(this.getAppContext().platforms)[0] as TAppType | undefined);
        const targetAdapter = targetPlatform
            ? this.getAppContext().platforms[targetPlatform]
            : undefined;
        if (!targetPlatform || !targetAdapter) {
            throw new Error(
                `BotTest.simulate: платформа "${platform ?? 'auto'}" не зарегистрирована. ` +
                    `Сначала вызовите bot.use(new <Platform>Adapter()).`,
            );
        }
        const content = targetAdapter.getQueryExample(query, userId, count, state);
        // Без этого флага адаптеры чат-платформ внутри getContent() реально
        // отправляли бы сообщение в API платформы прямо из локального теста
        // (по аналогии с флагом в test(), который выставляется на каждом ходе).
        // captureOutgoing снимает флаг, но подменяет HTTP-клиент: сеть не нужна.
        const appContext = this.getAppContext();
        const outgoing: IBotTestOutgoingRequest[] = [];
        const simulate = (): Promise<TRunResult | IBotTestDetails> =>
            this.#simulateContent(targetPlatform, content, options, outgoing);
        return captureOutgoing
            ? withHttpCapture(
                  appContext,
                  outgoing,
                  options.httpClient ?? successfulTestResponse,
                  simulate,
              )
            : simulate();
    }

    /** Выполняет один запрос на переиспользуемом контроллере локального теста. */
    async #simulateContent(
        platform: TAppType,
        content: unknown,
        options: ISimulateOptions & { withDetails?: boolean },
        outgoing: IBotTestOutgoingRequest[],
    ): Promise<TRunResult | IBotTestDetails> {
        const captureOutgoing = options.captureOutgoing === true;
        const oldSkipAutoReply = this._botController.skipAutoReply;
        this._botController.clearStoreData();
        this._botController.skipAutoReply = !captureOutgoing;
        if (this.getAppContext().diagnostics) {
            this._botController.platformOptions.simulated = true;
        }
        this.#keepTurnState += 1;
        try {
            const result = await this.run(
                platform,
                typeof content === 'string' ? content : JSON.stringify(content),
            );
            if (!options.withDetails && !captureOutgoing) {
                return result;
            }
            return {
                result,
                text: this._botController.text,
                tts: this._botController.tts,
                buttons: this._botController.buttons.buttons,
                ...(captureOutgoing ? { outgoing } : {}),
            };
        } finally {
            this.#keepTurnState -= 1;
            this._botController.skipAutoReply = oldSkipAutoReply;
        }
    }
}
