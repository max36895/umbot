import { TRACE_HOST } from '../core/utils/diagnostics/context';
import type { TraceHost } from '../core/utils/diagnostics/Diagnostics';
import type { IRequestDiagnostics } from '../core/utils/diagnostics/types';
import { Buttons, Card, Sound, Nlu, INluThisUser } from '../components';
import { Text } from '../utils/standard/Text';
import type { IAppIntent, ICommandParam, IStepParam, TAppType } from '../core';
import { AppContext } from '../core/AppContext';
import { EMetric } from '../core/interfaces/IAppContext';
import {
    FALLBACK_COMMAND,
    HELP_INTENT_NAME,
    HELP_INTENT_SLOTS,
    WELCOME_INTENT_NAME,
    WELCOME_INTENT_SLOTS,
} from '../core/constants';
import { isPromise } from '../utils/isPromise';
import { recordTurnHandlerError } from '../core/utils/TurnHooks';
import {
    IGroupData,
    IGroupMember,
    type IGroupPrefixIndex,
    getGroupRegExpCompiled,
    IEventParam,
    ISearchPlan,
} from '../core/utils/CommandReg';
import type { TEventType } from '../core/events';
import type { IAckEarly, IMessageRef } from '../core/interfaces/IBot';
import type { TOutgoingDocument } from '../core/interfaces/IOutgoingDocument';
import { __$usedRe2, type TPatternRegExp } from '../utils/standard/RegExp';

/*
 * Оптимизация производительности:
 * Если напрямую использовать переменные из другого модуля (например FALLBACK_COMMAND), то производительность может проседать.
 * За счет данного хака мы решаем эту проблему, добавляя локальную глобальную переменную, благодаря чему v8 не нужно делать доп расчеты.
 */
const DEFAULT_FALLBACK_COMMAND = FALLBACK_COMMAND;
const DEFAULT_HELP_INTENT_NAME = HELP_INTENT_NAME;
const DEFAULT_WELCOME_INTENT_NAME = WELCOME_INTENT_NAME;

/** Снимок стандартных слотов: изменение экспортируемых массивов не должно ломать быстрый путь. */
const DEFAULT_WELCOME_SLOTS = [...WELCOME_INTENT_SLOTS];
const DEFAULT_HELP_SLOTS = [...HELP_INTENT_SLOTS];

/**
 * Минимальная длина текста для быстрого пути: короче самого короткого
 * стандартного слота совпадение невозможно, и проверка длины уже отсекает текст.
 */
const DEFAULT_INTENT_FAST_PATH_MIN_LENGTH = Math.min(
    ...DEFAULT_WELCOME_SLOTS.map((slot) => slot.length),
    ...DEFAULT_HELP_SLOTS.map((slot) => slot.length),
);

/**
 * Собирает regex для проверки наличия любой из строковых подстрок за один проход.
 * Флаги не заданы: как и `Text.isSayText` для строк, поиск регистрозависимый.
 * @param slots Строковые слоты интента
 * @returns Regex проверки подстрок
 */
function compileSlotSubstrings(slots: readonly string[]): RegExp | null {
    if (slots.length === 0) {
        return null;
    }
    return new RegExp(slots.map((slot) => slot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
}

const DEFAULT_WELCOME_SLOTS_RE = compileSlotSubstrings(DEFAULT_WELCOME_SLOTS);
const DEFAULT_HELP_SLOTS_RE = compileSlotSubstrings(DEFAULT_HELP_SLOTS);

/**
 * Совпадает ли массив слотов со стандартными литеральными слотами интента.
 * @param slots Слоты проверяемого интента
 * @param defaultSlots Стандартные слоты
 * @returns true, если слоты совпадают поэлементно
 */
function matchesDefaultSlots(
    slots: readonly (string | RegExp)[],
    defaultSlots: readonly string[],
): boolean {
    if (slots.length !== defaultSlots.length) {
        return false;
    }
    for (let i = 0; i < defaultSlots.length; i++) {
        if (slots[i] !== defaultSlots[i]) {
            return false;
        }
    }
    return true;
}

/**
 * Возвращает однопроходную regex-проверку для стандартного интента, если
 * его слоты совпадают со стандартными; для остальных интентов — `null`.
 * @param intent Проверяемый интент
 * @returns Regex или `null` для обычного `Text.isSayText`
 */
function getDefaultIntentPattern(intent: IAppIntent): RegExp | null {
    if (intent.is_pattern || !Array.isArray(intent.slots)) {
        return null;
    }
    if (
        intent.name === DEFAULT_WELCOME_INTENT_NAME &&
        DEFAULT_WELCOME_SLOTS_RE !== null &&
        matchesDefaultSlots(intent.slots, DEFAULT_WELCOME_SLOTS)
    ) {
        return DEFAULT_WELCOME_SLOTS_RE;
    }
    if (
        intent.name === DEFAULT_HELP_INTENT_NAME &&
        DEFAULT_HELP_SLOTS_RE !== null &&
        matchesDefaultSlots(intent.slots, DEFAULT_HELP_SLOTS)
    ) {
        return DEFAULT_HELP_SLOTS_RE;
    }
    return null;
}

/** Найденное в группе совпадение до применения приоритета регистрации. */
interface IGroupMatchCandidate {
    readonly commandName: string;
    readonly command: ICommandParam;
    readonly position: number;
    readonly directRegExp: boolean;
}

/**
 * Тип статуса операции
 * Определяет результат выполнения операции
 *
 * @remarks
 * Возможные значения:
 * - true: операция выполнена успешно
 * - false: операция завершилась с ошибкой
 * - null: операция не выполнялась
 *
 * @example
 * ```ts
 * const okStatus: TStatus = true; // операция успешна
 * const errStatus: TStatus = false; // операция с ошибкой
 * const skipStatus: TStatus = null; // операция не выполнялась
 * ```
 */
export type TStatus = true | false | null;

/**
 * Интерфейс событий пользователя
 * Содержит информацию о различных действиях пользователя в приложении
 *
 * @remarks
 * События включают:
 * - Авторизацию пользователя
 * - Оценку приложения
 *
 * @example
 * ```ts
 * const userEvent: IUserEvent = {
 *   auth: { // Событие авторизации
 *     status: true // пользователь успешно авторизовался
 *   },
 *   rating: { // Событие с оценкой
 *     status: true,
 *     value: 5 // пользователь поставил оценку 5
 *   }
 * };
 * ```
 */
export interface IUserEvent {
    /**
     * Информация об авторизации пользователя.
     * Содержит статус авторизации и дополнительные данные
     */
    auth?: {
        /**
         * Статус авторизации
         * @remarks
         * - true: авторизация успешна
         * - false: авторизация не удалась
         * - null: авторизация не выполнялась
         */
        status: TStatus;
    };
    /**
     * Информация об оценке приложения пользователем.
     * Содержит статус оценки и её значение
     */
    rating?: {
        /**
         * Статус выставления оценки
         * @remarks
         * - true: оценка выставлена
         * - false: пользователь отказался от оценки
         * - null: оценка не запрашивалась
         */
        status: TStatus;
        /**
         * Числовое значение выставленной оценки
         * @remarks
         * Обычно от 1 до 5
         */
        value?: number;
    };
}

/**
 * Интерфейс для пользовательских данных
 * Расширяемый интерфейс для любых дополнительных данных, которые будут сохранены в БД/Локальное хранилище
 *
 * @remarks
 * Базовое поле:
 * - oldIntentName: название предыдущего интента. Актуально для случаев, когда в приложении есть какая-то последовательность действий.
 * Также данное значение можно использовать при регистрации обработчика на шаг (bot.addStep('...', ()=>{...})).
 *
 * Дополнительные поля могут быть добавлены через:
 * 1. Расширение интерфейса (extends)
 * 2. Индексную сигнатуру [key: string]: unknown. Не рекомендуется: известные поля
 *    перестают проверяться типами, а IDE теряет автодополнение.
 *
 * @example
 * ```ts
 * // Способ 1: Расширение интерфейса
 * interface MyUserData extends IUserData {
 *   name: string;
 *   preferences: {
 *     language: string;
 *     theme: string;
 *   };
 * }
 *
 * // Способ 2: Использование индексной сигнатуры
 * interface DynamicUserData extends IUserData {
 *   [key: string]: unknown;
 * }
 *
 * const userData: MyUserData = {
 *   oldIntentName: 'greeting',
 *   name: 'John',
 *   preferences: {
 *     language: 'ru',
 *     theme: 'dark'
 *   }
 * };
 *
 * const dynamicData: DynamicUserData = {
 *   oldIntentName: 'greeting',
 *   customField1: 'value1',
 *   customField2: 42,
 *   customObject: {
 *     nested: true
 *   }
 * };
 * ```
 */
export interface IUserData {
    /**
     * Название предыдущего интента.
     * Используется для отслеживания контекста диалога, и реализации механизма для последовательного прохождения сценария приложения.
     *
     * @example
     * ```ts
     * this.userData.oldIntentName = 'greeting';
     * ```
     */
    oldIntentName?: string | null;

    /**
     * Дополнительные пользовательские данные.
     * Может содержать любые поля, специфичные для приложения.
     *
     * Особенность платформ с локальным state (Алиса, Маруся): отсутствие поля
     * платформа игнорирует, поэтому удаление поля выполняется значением `null`
     * (`this.userData.field = null`). На остальных хранилищах `null` остаётся
     * обычным значением — для удаления используйте `delete`/`undefined`.
     */
    [key: string]: unknown;
}

/**
 * Интерфейс для пользовательских данных, хранящихся в локальном хранилище
 * Расширяемый интерфейс для любых дополнительных данных, которые будут сохранены в Локальное хранилище
 */
export interface IPlatformData {
    /**
     * Название предыдущего интента.
     * Специальное служебное поле: позволяет Bot восстановить шаг диалога
     * после сериализации state в локальное хранилище платформы.
     *
     * @internal — заполняется фреймворком, не предназначено для прямой записи в пользовательском коде.
     */
    oldIntentName?: string | null;
    /**
     * Дополнительные данные.
     * Может содержать любые поля, специфичные для приложения
     */
    [key: string]: unknown;
}

/**
 * Дополнительные опции для платформ
 */
export interface IPlatformOptions {
    /**
     * Сообщение об ошибке текущего запроса. Адаптер пишет сюда причину, если
     * не смог разобрать запрос: `Bot.run()` логирует её и отвечает платформе 400.
     * Голосовые адаптеры также пишут сюда превышение времени ответа — оно только
     * логируется, ответ уже сформирован.
     */
    error?: string;
    /**
     * Текст ошибки бизнес-логики текущего запроса (`action()`, команда, обработчик
     * события). Ядро заполняет поле при исключении; адаптеры могут показать его
     * пользователю вместо обычного ответа (VK — snackbar на callback-кнопке).
     * В лог ошибка пишется контроллером; ядро поле не логирует.
     */
    handlerError?: string;
    /**
     * Ответ на текущий запрос должен быть виден только его автору
     * (Slack-style ephemeral). Флаг — контракт для адаптеров, которые умеют
     * скрывать сообщение: они читают его в `getContent` и формируют скрытый
     * ответ. Адаптер без capability `sendEphemeral` флаг не умеет: ядро
     * предупреждает, а ответ уйдёт публично — деградация видимости не
     * выполняется молча. Проактивная отправка скрытого сообщения —
     * `Bot.ephemeral()`.
     */
    ephemeral?: boolean;
    /**
     * Время начала обработки запроса в шкале `Date.now()`.
     *
     * @remarks Ставится адаптером в `updateTimeStart`. Прошедшее время читайте
     * через `getProcessingTime`.
     */
    timeStart?: number;
    /**
     * Готовый shortcut-ответ платформы (строка или объект), который run() возвращает
     * без обработки запроса. Заполняется адаптером в особых случаях (health-check
     * «ping» у Алисы/Маруси, токен подтверждения webhook у VK); в формировании
     * обычного ответа не участвует, если shortcut не нужен — остаётся null.
     */
    sendInInit?: string | object | null;

    /**
     * Служебное событие передаётся только обработчикам `addEvent`.
     *
     * Адаптер выставляет флаг в `setQueryData` для событий, которые не должны
     * запускать шаги, команды и fallback (`message_edited`, реакции, отписка).
     * Если обработчиков события нет, `bot.run()` отвечает `'ok'` до middleware
     * и очереди; если есть — `controller.run()` останавливается после них.
     *
     * От `skipAutoReply` отличается: тот подавляет только отправку ответа,
     * не отменяя конвейер команд.
     */
    eventHandlersOnly?: boolean;

    /**
     * Разрешение на раннее HTTP-подтверждение: адаптер разрешает ядру ответить
     * платформе до завершения обработки конкретного запроса. Заполняется адаптером
     * в `setQueryData` для протоколов с жёстким дедлайном и долгих handler'ов:
     * подтверждение уходит сразу или к
     * дедлайну, а turn продолжается и отвечает native-способом.
     *
     * Отличие от `sendInInit`: тот пропускает обработку целиком, `ackEarly` —
     * только подтверждает приём. Если ответ пользователю требуется в теле вебхука,
     * адаптер не заполняет поле:
     * ранний ack без разрешения адаптера запрещён. Дедлайн задаёт
     * `getAckDeadline()` адаптера и `webhookAckTimeout` конфигурации.
     */
    ackEarly?: IAckEarly;

    /**
     * Нейтральные технические данные обработчика запроса.
     *
     * Адаптеры используют собственный ключ верхнего уровня, поэтому общий
     * контроллер не содержит сведений о форматах и идентификаторах платформ.
     */
    requestData?: Record<string, Record<string, unknown>>;

    /**
     * Имя поля ответа платформы, в которое адаптер кладёт состояние диалога:
     * `user_state_update` / `application_state` / `session_state` у Алисы и Маруси.
     * Адаптер получает `stateData` вторым аргументом `getContent`.
     */
    stateName?: string;
    /**
     * Служебный флаг адаптера Алисы: `true`, если пользователь авторизован через
     * account linking (в запросе есть `session.user.user_id`), иначе `false`.
     * Ядро поле не читает.
     */
    isState?: boolean;
    /**
     * Заполняет ядро перед обработкой: `true`, если локальное хранилище платформы
     * участвует в этом запросе и сохраняет `userData`. Только для чтения.
     */
    usedLocalStorage?: boolean;
    /**
     * Информация о сессии пользователя
     */
    session?: object;

    /**
     * Идентификатор приложения
     */
    appId?: string;
    /**
     * ID callback-запроса
     */
    callbackQueryId?: string;

    /**
     * ID отправленного платформой сообщения, извлечённый адаптером
     * (`getSentMessageId`) из ответа API последней отправки. Из него ядро
     * собирает {@link IMessageRef} для `bot.sendTo()`; значение перезаписывается
     * каждой отправкой. `bot.send()`/`bot.sendTo()` на контроллере текущего
     * запроса возвращают прежнее значение: ответ turn'а захватывает свой id,
     * а не id проактивного сообщения.
     */
    sentMessageId?: string | number;

    /**
     * Адрес доставленного сообщения, уточнённый адаптером при отправке
     * (`getSentMessageRef`): например, фактический DM-канал после `sendTo({userId})`.
     * `checkSendResult` заполняет поле при проактивной отправке, `bot.sendTo()`
     * сливает его с адресом назначения. Временное поле запроса.
     */
    sentMessageRef?: Partial<IMessageRef>;

    /** Пространство ID входящего сообщения; без значения — platform. */
    messageIdScope?: 'platform' | 'conversation';

    /**
     * ID сообщения, на которое нужно ответить (`bot.replyTo`): адаптеры платформ
     * с поддержкой reply (Telegram `reply_parameters`)
     * используют его при отправке ответа.
     */
    replyToMessageId?: string | number;

    /**
     * Пространство ID сообщения, на которое отвечает ответ (`bot.replyTo`):
     * `conversation` — ID внутри переписки, `platform` (или не задано) — глобальный.
     */
    replyToMessageIdScope?: 'platform' | 'conversation';

    /**
     * Явно заданный текст всплывающего уведомления для callback-запроса.
     * Если поле не задано, адаптер только подтверждает callback без показа текста.
     */
    callbackNotificationText?: string;

    /**
     * ID callback-события (для callback-кнопок)
     */
    eventId?: string;
    /**
     * Версия api с которой работает платформа. Для случаев, когда сама платформа говорит какая версия api должна быть
     */
    apiVersion?: string | number;
    /**
     * Адресат проактивной отправки в чат (`send()`/`sendTo()`): в этот чат уйдёт
     * сообщение вместо `userId`-адресата. Заполняется ядром из адреса `sendTo()`
     * и вручную — для отправки в чат, отличный от чата текущего запроса; адрес
     * текущего запроса адаптеры пишут в `controller.chatId`.
     */
    chatId?: number | string;
    /**
     * Тред проактивной отправки (`sendTo`): в отличие от `controller.threadId`
     * (адрес текущего запроса), задаёт тему явно. `BasePlatform.send()` сохраняет
     * это значение, а тему входящего запроса без него сбрасывает — `bot.send()`
     * адресует личный диалог и не должен отвечать в чужую тему.
     */
    threadId?: string | number;
    /**
     * IP-адрес клиента, с которого пришёл webhook-запрос.
     * Заполняется фреймворком автоматически в `webhookHandle` (из сокета
     * HTTP-запроса) или в `webhookEvent`/`run()` при передаче параметром.
     * Используется middleware `ipFilter`.
     */
    clientIp?: string;
    /**
     * Ответ отправляется методом `bot.send()`, а не в ответ на входящий запрос.
     * Выставляет `BasePlatform.send()`: адаптер не должен отвечать телом вебхука —
     * вебхука нет и тело никто не отправит.
     */
    isProactive?: boolean;
    /**
     * Платформа отклонила отправку (ошибка API, сеть, тайм-аут). Выставляет адаптер,
     * когда запрос отправки вернул ошибку; `BasePlatform.send()` тогда возвращает `false`.
     */
    sendFailed?: boolean;
    /** @internal Адаптеру нечего отправлять: отличается от отказа API. */
    emptyResponse?: boolean;
    /** @internal Симуляция BotTest: отсутствие автоотправки не считается намеренным молчанием. */
    simulated?: boolean;
    /** @internal Хотя бы один ответ успешно отправлен. */
    responseSent?: boolean;
}

/**
 * Универсальные параметры для методов отправки медиа через {@link IControllerApi}.
 */
export interface IApiMediaParams {
    /**
     * Подпись к медиа (там, где платформа поддерживает подписи).
     */
    caption?: string;
}

/**
 * Методы API-фасада, которые можно проверять через {@link IControllerApi.can}.
 *
 * Единый источник контракта фасада: и `IControllerApi` здесь, и реализация
 * в `src/plugins/platforms/Base/apiFacade.ts` (алиас `TApiFacade`) используют
 * именно это имя.
 */
export type TApiMethod =
    'sendPhoto' | 'sendDocument' | 'sendAudio' | 'sendVideo' | 'answerCallback';

/**
 * Универсальный API-фасад активной платформы (`controller.api`).
 *
 * Даёт бизнес-логике доступ к возможностям платформы — отправить медиа, ответить
 * на callback-кнопку — без ручного конструирования платформенных Request-классов.
 * Реализация подбирается адаптером по `controller.appType`; интерфейс объявлен
 * здесь, чтобы контроллер не зависел от модулей платформ.
 */
export interface IControllerApi {
    /**
     * Отправляет документ пользователю текущего запроса. Это метод фасада:
     * хелпер `sendDocument(ctx, file)` из `umbot/plugins` вызывает его, если
     * адаптер реализовал отправку.
     * @param file Источник, имя и подпись файла
     * @returns `true` при успешной отправке, `false` при отказе
     * @example
     * ```ts
     * await ctx.api?.sendOutgoingDocument?.({ path: './report.pdf' });
     * ```
     */
    sendOutgoingDocument?(file: TOutgoingDocument): Promise<boolean>;
    /**
     * Отправляет фотографию пользователю текущего запроса.
     * @returns Ответ API платформы или `null` — отправка отклонена, у запроса
     *   нет адреса чата либо способ отправки не поддержан (причина в логе).
     */
    sendPhoto(image: string, params?: IApiMediaParams): Promise<Record<string, unknown> | null>;
    /**
     * Отправляет документ/файл пользователю текущего запроса.
     * @returns Ответ API платформы или `null` — см. `sendPhoto`.
     */
    sendDocument(file: string, params?: IApiMediaParams): Promise<Record<string, unknown> | null>;
    /**
     * Отправляет аудио пользователю текущего запроса.
     * @returns Ответ API платформы или `null` — см. `sendPhoto`.
     */
    sendAudio(file: string, params?: IApiMediaParams): Promise<Record<string, unknown> | null>;
    /**
     * Отправляет видео пользователю текущего запроса.
     * @returns Ответ API платформы или `null` — см. `sendPhoto`.
     */
    sendVideo(file: string, params?: IApiMediaParams): Promise<Record<string, unknown> | null>;
    /**
     * Отвечает на нажатие callback-кнопки: показывает уведомление/snackbar
     * (Telegram `answerCallbackQuery`, VK `show_snackbar`, MAX `/answers`).
     * Вне callback-запроса — предупреждение в лог и `null`.
     *
     * @param text Текст уведомления
     * @param showAlert Показать как модальное окно вместо всплывающего уведомления.
     *   Поддерживает только Telegram; VK (snackbar) и MAX игнорируют параметр.
     */
    answerCallback(text: string, showAlert?: boolean): Promise<Record<string, unknown> | null>;
    /**
     * Проверяет, поддерживает ли активная платформа указанный метод фасада
     * (например, Viber возвращает `false` для всех — его Bot API требует
     * URL + size, которые фасад не собирает).
     */
    can(method: TApiMethod): boolean;
}

/**
 * Контроллер приложения: единая бизнес-логика для всех платформ.
 *
 * Наследник переопределяет {@link action} и получает доступ к кнопкам,
 * карточкам, состоянию диалога, `userData`, NLU и ответу. Адаптеры платформ
 * (например, `AlisaAdapter`) сами заполняют контроллер данными запроса,
 * поэтому бизнес-логика не зависит от API конкретной платформы.
 *
 * @remarks
 * Команды, шаги и события маршрутизирует ядро: в `action` приходят `intentName`,
 * `isCommand` и `isStep`. UI, `userData` и состояние диалога доступны через поля
 * контроллера.
 *
 * @example
 * ```ts
 * import { BotController, IUserData, WELCOME_INTENT_NAME, HELP_INTENT_NAME } from 'umbot';
 * // Определение пользовательских данных
 * interface MyUserData extends IUserData {
 *   score: number;
 *   level: number;
 *   preferences: {
 *     language: string;
 *     theme: string;
 *   };
 * }
 *
 * class MyController extends BotController<MyUserData> {
 *   public action(intentName: string | null): void {
 *     try {
 *       // Обработка приветствия
 *       if (intentName === WELCOME_INTENT_NAME) {
 *         // Текстовый ответ
 *         this.text = 'Привет! Чем могу помочь?';
 *
 *         // Добавление кнопок
 *         this.buttons
 *           .addBtn('Помощь')
 *           .addBtn('Выход');
 *
 *         // Добавление карточки
 *         this.card
 *           .addImage('xxx', 'Добро пожаловать!', 'Выберите действие:')
 *           .addButton('Начать игру')
 *
 *         // Установка пользовательских данных.
 *         // Важно: мутируйте поля, а не переприсваивайте this.userData целиком —
 *         // фреймворк хранит ссылку на объект
 *         this.userData.score = 0;
 *         this.userData.level = 1;
 *         this.userData.preferences = {
 *           language: 'ru',
 *           theme: 'light'
 *         };
 *         return;
 *       }
 *
 *       // Обработка команды помощи
 *       if (intentName === HELP_INTENT_NAME) {
 *         this.text = 'Я могу помочь вам с...';
 *         this.buttons.addBtn('Назад');
 *         return;
 *       }
 *
 *       // Обработка пользовательских событий
 *       if (this.userEvents?.auth?.status) {
 *         this.text = 'Вы успешно авторизовались!';
 *       }
 *
 *       // Обработка оценки
 *       if (this.userEvents?.rating?.status) {
 *         const rating = this.userEvents.rating.value;
 *         this.text = `Спасибо за оценку ${rating}!`;
 *       }
 *
 *     } catch (error) {
 *       // Обработка ошибки
 *       this.text = 'Произошла ошибка. Попробуйте позже.';
 *     }
 *   }
 * }
 * ```
 * @see {@link action} – переопределите этот метод, чтобы добавить свою логику.
 * @see см. класс Bot в umbot — основной класс приложения, управляющий адаптерами и контроллерами.
 *
 * @group Основное
 */
export abstract class BotController<
    TUserData extends IUserData = IUserData,
    TPlatformState extends IPlatformData = IPlatformData,
> {
    #buttons: Buttons | undefined;
    #card: Card | undefined;
    #nlu: Nlu | undefined;
    #sound: Sound | undefined;

    /**
     * Текст, который будет отображен пользователю.
     * Основной способ коммуникации с пользователем, так как именно этот текст пользователь увидит в интерфейсе.
     *
     * @example
     * ```ts
     * this.text = 'Привет! Чем могу помочь?';
     * ```
     */
    public text: string = '';

    /**
     * Текст для озвучивания.
     *
     * На голосовых платформах его произносит сама платформа. На чат-платформах
     * поведение зависит от адаптера: при наличии `speech_kit_token` некоторые
     * синтезируют аудио и отправляют файл.
     *
     * @example
     * ```ts
     * this.tts = 'Привет! Я голосовой ассистент.';
     * ```
     */
    public tts: string | null = null;

    /**
     * Уникальный идентификатор пользователя.
     *
     * @example
     * ```ts
     * this.userId = 'user_123';    // Telegram (string)
     * this.userId = 123456789;     // VK (number)
     * this.userId = null;          // не удалось получить информацию
     * ```
     */
    public userId: string | number | null = null;

    /**
     * Пользовательский токен авторизации.
     * Заполняется адаптером Алисы (access_token из account linking после
     * авторизации пользователя). Читайте его для запросов к внешним API,
     * требующим авторизации пользователя.
     *
     * @example
     * ```ts
     * this.userToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...';
     * ```
     */
    public userToken: string | null = null;

    /**
     * Метаданные запроса от платформы: Алиса и Маруся кладут сюда `meta`
     * (timezone, locale, interfaces), SmartApp — `payload.meta`.
     *
     * @example
     * ```ts
     * const tz = (this.userMeta as { timezone?: string } | null)?.timezone;
     * ```
     */
    public userMeta: unknown = null;

    /**
     * ID сообщения.
     * На голосовых платформах (Алиса, Маруся) `messageId === 0` означает начало
     * нового диалога — по этому признаку срабатывает welcome-интент. На чат-платформах
     * это ID сообщения или `null`. Служебные события начала диалога, например
     * `bot_started` у MAX, также используют `0` для приветствия.
     *
     * @example
     * ```ts
     * this.messageId = 12345;
     * ```
     */
    public messageId: number | string | null = null;

    /**
     * ID чата или группы, в котором пришло сообщение.
     *
     * Заполняется адаптером из запроса платформы: Telegram `chat.id`, VK `peer_id`,
     * MAX `chat_id`, Viber `chat.id`. В личном диалоге совпадает с `userId`
     * (Telegram, VK, MAX) или остаётся `null` (Viber). Ключ разговорной сессии
     * фреймворк строит из пары «пользователь + чат»: один и тот же человек в разных
     * группах получает независимые шаги, формы и состояние `userData`.
     *
     * Для проактивной отправки в конкретный чат используйте {@link Bot.sendTo}.
     *
     * @example
     * ```ts
     * // Ответ только для групповых чатов
     * if (this.chatId !== null && this.chatId !== this.userId) {
     *   this.text = 'Команды работают в личном диалоге с ботом';
     * }
     * ```
     */
    public chatId: string | number | null = null;

    /**
     * ID треда (ветки обсуждения) внутри чата.
     *
     * Заполняется только там, где платформа поддерживает треды: Telegram forum
     * topics (`message_thread_id` в чате с `is_forum`). В остальных чатах — `null`.
     * Входит в ключ разговорной сессии: темы одного форума живут независимо.
     *
     * @example
     * ```ts
     * if (this.threadId !== null) {
     *   this.text = 'Отвечаю в теме обсуждения';
     * }
     * ```
     */
    public threadId: string | number | null = null;

    /**
     * Ссылка на сообщение, вызвавшее текущий запрос: платформа, чат и
     * `messageId`. Готовый адрес для {@link Bot.editMessage} и
     * {@link Bot.deleteMessage} — типичный сценарий: перерисовать сообщение
     * с кнопками после нажатия callback-кнопки.
     *
     * `null`, если запрос не привязан к сообщению (голосовые платформы,
     * события без сообщения).
     *
     * @example
     * ```ts
     * bot.addEvent('callback', async (ctx) => {
     *   if (ctx.messageRef) {
     *     await bot.editMessage(ctx.messageRef, { text: `Вы нажали: ${String(ctx.payload)}` });
     *   }
     * });
     * ```
     */
    public get messageRef(): IMessageRef | null {
        // Без платформы адрес неполон: ref доступен только внутри обработки запроса.
        if (this.appType === null || this.messageId == null) {
            return null;
        }
        if (this.appContext.platforms[this.appType]?.isVoice) {
            return null;
        }
        const ref: IMessageRef = {
            platform: this.appType,
            messageId: this.messageId,
        };
        if (this.platformOptions.messageIdScope !== undefined) {
            ref.messageIdScope = this.platformOptions.messageIdScope;
        }
        if (this.chatId != null) {
            ref.chatId = this.chatId;
        }
        if (this.threadId != null) {
            ref.threadId = this.threadId;
        }
        if (this.userId != null) {
            ref.userId = this.userId;
        }
        return ref;
    }

    /**
     * Запрос пользователя в нижнем регистре.
     *
     * @example
     * ```ts
     * this.userCommand = 'привет мир';
     * ```
     */
    public userCommand: string | null = null;

    /**
     * Оригинальный запрос пользователя.
     * Текст запроса без изменений, включая регистр и знаки препинания.
     *
     * @example
     * ```ts
     * this.originalUserCommand = 'Привет, мир!';
     * ```
     */
    public originalUserCommand: string | null = null;

    /**
     * Payload нажатой кнопки или команды: объект из `callback.data`/`payload`
     * (Telegram, VK, MAX) либо строка платформы. Для кнопок `defineAction`
     * здесь лежит `{ action, ...data }`.
     *
     * @example
     * ```ts
     * bot.addAction('buy', (_, ctx) => {
     *   const id = typeof ctx.payload === 'object' ? ctx.payload?.id : null;
     * });
     * ```
     */
    public payload: Record<string, unknown> | string | null | undefined = null;

    /**
     * Универсальный тип события, вызвавшего запрос (`'message'`, `'photo'`, `'callback'`, …).
     *
     * Заполняется адаптером платформы. Позволяет различать не-текстовые апдейты
     * (фото, голосовые, нажатия кнопок) без ручного разбора `requestObject`.
     * Если платформа не проставила событие, значение — `'message'`.
     *
     * @example
     * ```ts
     * // В action() или обработчике команды:
     * if (this.eventType === 'photo') {
     *   this.text = 'Отличное фото!';
     * }
     * ```
     */
    public eventType: TEventType = 'message';

    /**
     * Результат совпадения команды с регулярным выражением.
     *
     * Заполняется лениво при первом обращении: фреймворк запоминает регулярку
     * сработавшей команды (RegExp-слот, isPattern-паттерн или группу регулярок)
     * и прогоняет её по тексту только если обработчик реально читает `match`.
     * Содержит `RegExpExecArray` совпавшей регулярки — группы доступны как
     * `this.match[1]`, `this.match.groups`. Для строковых команд и событий — `null`.
     *
     * @example
     * ```ts
     * bot.addCommand('order', [/(?:заказ|купить)\s+(\d+)/], (_, ctx) => {
     *   ctx.text = `Оформляю заказ №${ctx.match?.[1]}`;
     * });
     * ```
     */
    public get match(): RegExpExecArray | null {
        if (this.#matchSlots !== null) {
            const slots = this.#matchSlots;
            const userCommand = this.#matchUserCommand;
            const isPattern = this.#matchIsPattern;
            const directRegExp = this.#matchDirectRegExp;
            // «Рецепт» расходуется первым же чтением: повторные обращения
            // получают готовое значение без повторного разбора слотов.
            this.#matchSlots = null;
            this.#matchReg = null;
            this.#matchValue = this.#resolveSlotMatch(slots, userCommand, isPattern, directRegExp);
            return this.#matchValue;
        }
        const reg = this.#matchReg;
        if (reg === null) {
            return this.#matchValue;
        }
        // «Рецепт» расходуется первым же чтением: повторные обращения
        // получают готовое значение без второго прогона.
        this.#matchReg = null;
        if (reg.lastIndex !== 0) {
            reg.lastIndex = 0;
        }
        const m = reg.exec(this.#matchUserCommand);
        if (m) {
            this.#matchValue = m;
            return m;
        }
        this.#matchValue = null;
        return null;
    }

    /**
     * Ищет совпадение среди слотов сработавшей команды. Для обычной команды
     * используется порядок проверки `Text.isSayText`: первый подходящий слот;
     * строковый литерал групп не даёт (null). Для pattern-команды выбирается
     * совпадение с минимальным `index` (как у склейки альтернатив), при равном
     * `index` — более ранний слот.
     * @param slots Слоты команды
     * @param userCommand Текст запроса
     * @param isPattern Строковые слоты — регулярные выражения
     * @param directRegExp Использовать RegExp напрямую без кэша
     * @returns Результат совпадения или null
     */
    #resolveSlotMatch(
        slots: TPatternRegExp[],
        userCommand: string,
        isPattern: boolean,
        directRegExp: boolean,
    ): RegExpExecArray | null {
        if (!userCommand) {
            return null;
        }
        let best: RegExpExecArray | null = null;
        for (const slot of slots) {
            if (!slot) {
                continue;
            }
            if (typeof slot === 'string' && !isPattern) {
                if (
                    userCommand.length >= slot.length &&
                    (userCommand === slot || userCommand.includes(slot))
                ) {
                    return null;
                }
                continue;
            }
            const reg = Text.getMatchRegExp(slot, directRegExp, this.#getCustomRegExp);
            if (!reg) {
                continue;
            }
            if (reg.lastIndex !== 0) {
                reg.lastIndex = 0;
            }
            const match = reg.exec(userCommand);
            if (!match) {
                continue;
            }
            if (!isPattern) {
                return match;
            }
            if (!best || match.index < best.index) {
                best = match;
            }
        }
        return best;
    }

    /**
     * Прямая запись match — сохраняет значение без ленивого вычисления.
     * @internal используется тестами и расширенными сценариями
     */
    public set match(value: RegExpExecArray | null) {
        this.#matchReg = null;
        this.#matchSlots = null;
        this.#matchUserCommand = '';
        this.#matchValue = value;
    }

    /**
     * Ленивый «рецепт» match: регулярка сработавшей команды. Хранится плоскими
     * полями (без объекта-рецепта): schedule в горячем пути не аллоцирует вовсе.
     * null — рецепта нет (match уже вычислен или строковая команда).
     */
    #matchReg: RegExp | null = null;

    /**
     * Ленивый «рецепт» для смешанных слотов и grouped-команд без общего RegExp:
     * какие слоты разобрать при первом чтении `match`.
     */
    #matchSlots: TPatternRegExp[] | null = null;

    /** Нужно ли трактовать строковые слоты `#matchSlots` как паттерны. */
    #matchIsPattern: boolean = false;

    /** Разрешено ли прямое использование RegExp-слотов при разборе `#matchSlots`. */
    #matchDirectRegExp: boolean = false;

    /**
     * Текст запроса для ленивого прогона регулярки ({@link match}).
     */
    #matchUserCommand: string = '';

    /**
     * Кэшированное значение match после ленивого вычисления (или прямого set).
     */
    #matchValue: RegExpExecArray | null = null;

    /**
     * Запоминает регулярку сработавшей команды для ленивого {@link match}.
     * Вызывается из конвейера поиска после совпадения команды: сам прогон
     * не выполняется — горячий путь не платит за match, который никто не читает.
     */
    #scheduleMatch(reg: RegExp, userCommand: string): void {
        this.#matchReg = reg;
        this.#matchSlots = null;
        this.#matchUserCommand = userCommand;
    }

    /**
     * Пользовательские данные, которые были сохранены.
     *
     * Мутируйте отдельные поля (`this.userData.name = ...`), а не
     * переприсваивайте объект целиком (`this.userData = {...}`) — фреймворк
     * хранит ссылку на исходный объект, и переприсваивание разрывает её.
     *
     * @example
     * ```ts
     * // Тип контроллера с дженериком:
     * // class MyController extends BotController<MyUserData> { ... }
     * this.userData.name = 'John';
     * this.userData.score += 1;
     * this.userData.preferences = { language: 'ru' };
     * ```
     */
    public userData: TUserData = {} as TUserData;

    /**
     * Требуется авторизация пользователя.
     * На Алисе `true` без `userToken` добавляет в ответ директиву
     * `start_account_linking`; на платформах без account linking поле
     * ни на что не влияет.
     *
     * @example
     * ```ts
     * this.isAuth = true; // попросить пользователя авторизоваться
     * ```
     */
    public isAuth: boolean = false;

    /**
     * Пользовательские события.
     * Содержит информацию об авторизации или оценке.
     *
     * @see IUserEvent
     * @example
     * ```ts
     * this.userEvents = {
     *   auth: { status: true },
     *   rating: { status: true, value: 5 }
     * };
     * ```
     */
    public userEvents: IUserEvent | null = null;

    /**
     * Состояние диалога, присланное платформой (её локальное хранилище).
     * Используется для временного хранения данных, специфичных для текущего
     * диалога. Поле заполняет адаптер; `isLocalStorage: true` решает, где живёт
     * `userData` (в хранилище платформы или в БД), а не доступен ли `state`:
     * без флага платформа всё равно получает его обратно в ответе.
     *
     * **Правила синхронизации с базой данных (если подключена):**
     * - Если заполнены и `userData`, и `state`: `userData` сохраняется в БД,
     *   а `state` — в локальное хранилище платформы.
     * - Если заполнен только `userData` (а `state` пуст или совпадает с ним):
     *   при использовании локального хранилища данные уходят только в него
     *   (в БД не сохраняются), без локального хранилища — только в БД.
     * - Если заполнен только `state` (userData пуст): перед формированием
     *   ответа userData подменяется на `state`, поэтому `state` уходит
     *   в локальное хранилище платформы, а без него — в БД.
     *
     * **При загрузке данных:**
     * 1. Если используется локальное хранилище платформы, его запись сразу
     *    записывается и в `userData`, и в `state` (у Алисы и Маруси это
     *    один и тот же объект); данные из БД при этом не читаются.
     * 2. Без локального хранилища данные пользователя читаются из БД в `userData`;
     *    `state` остаётся тем, что прислала платформа (у чат-платформ — null).
     *
     * @see {@link userData} — для постоянного хранения данных пользователя.
     *
     * @example
     * ```ts
     * this.state = {
     *   lastIntent: 'greeting',
     *   step: 1
     * };
     * ```
     */
    public state: TPlatformState | null = null;

    /**
     * `true`, если у устройства пользователя есть экран.
     * Заполняют Алиса и Маруся (по `meta.interfaces.screen`) и SmartApp
     * (capability `screen.available`); на остальных платформах остаётся `false`.
     *
     * @example
     * ```ts
     * if (this.isScreen) {
     *   this.card.addImage('cover.jpg', 'Обложка', 'Описание');
     * }
     * ```
     */
    public isScreen: boolean = false;

    /**
     * Флаг, определяющий необходимость завершения диалога. Актуально когда необходимо принудительно завершить диалог с пользователем.
     * Поддержка работы флага зависит от платформы.
     *
     * @example
     * ```ts
     * this.isEnd = true; // завершить диалог
     * ```
     */
    public isEnd: boolean = false;

    /**
     * Не отправлять автоматический ответ: приложение уже ответило через API.
     *
     * Нужно чат-платформам, где ответ уходит запросом к API (например, Telegram),
     * а не телом webhook. При `true` ядро не отправляет `text` и кнопки повторно.
     *
     * @example
     * ```ts
     * this.skipAutoReply = true; // запросы уже отправлены
     * ```
     */
    public skipAutoReply: boolean = false;

    /**
     * Полученный запрос от платформы.
     * Содержит оригинальный объект запроса в формате платформы; форма зависит
     * от события даже у одной платформы, поэтому тип — `unknown`: проверьте
     * структуру и приведите к своему интерфейсу перед чтением полей.
     *
     * @example
     * ```ts
     * const request = this.requestObject as { command?: string } | null;
     * const command = request?.command;
     * ```
     */
    public requestObject: unknown = null;

    /**
     * Название текущего интента.
     * Определяет следующий шаг диалога.
     *
     * @example
     * ```ts
     * this.thisIntentName = 'help';
     * ```
     */
    public thisIntentName: string | null = null;

    /**
     * Эмоция голосового ответа.
     * Использует SmartApp: идентификатор эмоции Сбера (`'radost'`, `'pechal'`, …);
     * на остальных платформах поле не читается.
     *
     * @example
     * ```ts
     * this.emotion = 'radost';
     * ```
     */
    public emotion: string | null = null;

    /**
     * Стиль обращения к пользователю.
     * Определяет формальность общения, используется для платформ, которые поддерживают данное поведение.
     *
     * @remarks
     * Возможные значения:
     * - 'official': официальное обращение
     * - 'no_official': неофициальное обращение
     * - null: стиль не определен
     *
     * @example
     * ```ts
     * this.appeal = 'official'; // официальное обращение
     * ```
     */
    public appeal: 'official' | 'no_official' | null = null;

    /**
     * Запросить у пользователя оценку ответа.
     * `true` заменяет обычный ответ платформы (`getContent`) на
     * `getRatingContext`; использует SmartApp, остальные платформы флаг
     * не читают.
     *
     * @example
     * ```ts
     * this.isSendRating = true; // запросить оценку
     * ```
     */
    public isSendRating: boolean = false;

    /**
     * Название предыдущего интента/команды. При загрузке берётся из
     * `userData.oldIntentName`, а если там значения нет — из
     * `state.oldIntentName` (Алиса и Маруся).
     * Используется для отслеживания контекста диалога.
     *
     * @remarks
     * **Как это работает:**
     * 1. В конце обработки каждого запроса `this.thisIntentName` сохраняется:
     *    если `state` заполнен и `userData` пуст — в `state.oldIntentName`,
     *    иначе — в `userData.oldIntentName`
     * 2. При следующем запросе это значение копируется в `this.oldIntentName`
     * 3. Используется для определения, с какого шага продолжить диалог
     *
     * **Где пригодится:**
     * - Возврат к предыдущему шагу
     * - Многошаговые формы ("вернуться назад")
     * - Диалоги с контекстом
     * - Использование в шагах `bot.addStep()`
     *
     * @example
     * ```ts
     * // Пример: Многошаговая регистрация
     * class RegistrationBot extends BotController {
     *   public action(intentName: string | null): void {
     *     // Определяем на каком шаге находимся
     *     const previousStep = this.oldIntentName;
     *
     *     if (previousStep === 'enter_name') {
     *       // Пользователь только что ввел имя, спрашиваем email
     *       this.userData.name = this.userCommand;
     *       this.text = 'Отлично! Теперь введите ваш email:';
     *       this.thisIntentName = 'enter_email'; // Сохранится для следующего шага
     *     } else if (previousStep === 'enter_email') {
     *       // Пользователь ввел email, завершаем регистрацию
     *       this.userData.email = this.userCommand;
     *       this.text = 'Регистрация завершена!';
     *     }
     *   }
     * }
     *
     * // Пример: Кнопка "Назад"
     * if (intentName === 'back') {
     *   // Возвращаемся к предыдущему шагу
     *   switch(this.oldIntentName) {
     *     case 'product_list':
     *       this.text = 'Выберите категорию:';
     *       break;
     *     case 'category_list':
     *       this.text = 'Добро пожаловать!';
     *       break;
     *   }
     * }
     * ```
     */
    public oldIntentName: string | null = null;

    /**
     * Контекст приложения.
     */
    public appContext: AppContext;

    /**
     * Платформа, от которой был получен запрос.
     */
    public appType: TAppType | null = null;

    /**
     * Служебные данные запроса: их заполняют адаптер платформы, ядро и middleware.
     * Из пользовательского кода их читают (`clientIp`, `requestId`, `rateLimitOverflow`);
     * записывать стоит только в своём адаптере или middleware — остальные поля адаптер
     * использует при формировании ответа.
     *
     * @example
     * ```ts
     * bot.use((ctx, next) => {
     *     ctx.appContext.log('IP клиента:', ctx.platformOptions.clientIp);
     *     return next();
     * });
     * ```
     */
    public platformOptions: IPlatformOptions = {};

    #getCustomRegExp: RegExpConstructor | undefined;

    /**
     * Создаёт новый экземпляр контроллера.
     * UI-компоненты (кнопки, карточки, звуки, NLU) инициализируются лениво —
     * при первом обращении через соответствующие геттеры.
     *
     * @param {AppContext} [appContext] - Контекст приложения. Если не передан, будет создан новый AppContext
     */
    constructor(appContext?: AppContext) {
        // Для корректности выставляем контекст по умолчанию.
        this.appContext = appContext || new AppContext();
        this.#getCustomRegExp = this.appContext.command.getCustomRegExp();
    }

    /**
     * Кнопки ответа: текст, ссылка или действие.
     *
     * @remarks
     * ## 🎯 Где пригодится
     * - Навигация по меню
     * - Быстрые ответы (Да/Нет)
     * - Выбор из вариантов
     * - Запуск команды или действия по кнопке
     *
     * @see Buttons
     * @example
     * ```ts
     * this.buttons
     *   .addBtn('Помощь')
     *   .addBtn('Выход');
     * ```
     */
    get buttons(): Buttons {
        if (!this.#buttons) {
            this.#buttons = new Buttons(this.appContext);
        }
        return this.#buttons;
    }

    /**
     * Флаг: были ли инициализированы кнопки.
     * @returns {boolean} true, если кнопки уже созданы
     */
    isButtonsInit(): boolean {
        return !!this.#buttons;
    }

    /**
     * Карточки с изображениями и текстом; несколько изображений автоматически
     * собираются в карточку.
     *
     * @remarks
     * ## 🎯 Когда использовать
     * - Каталог товаров/услуг
     * - Галерея изображений
     * - Карточки статей/новостей
     * - Навигация
     *
     * @see Card
     * @example
     * ```ts
     * // Каталог товаров
     * this.text = 'Популярные товары:';
     * this.card
     *   .addImage(
     *     'http://localhost/iphone.jpg',
     *     'iPhone 15 Pro',
     *     '99 990 ₽\nЭкран 6.1", процессор A17 Pro'
     *   )
     *   .addButton('Купить')
     *
     *   .addImage(
     *     'http://localhost/macbook.jpg',
     *     'MacBook Air M2',
     *     '124 990 ₽\n13.6", 8ГБ RAM, 256ГБ SSD'
     *   )
     *   .addButton('Купить');
     *
     * // Галерея фотографий:
     * this.text = 'Наши работы:';
     * this.card
     *   .addImage('photo1.jpg', 'Свадьба', 'Иван и Мария')
     *   .addImage('photo2.jpg', 'Выпускной', 'Школа №123')
     *   .addImage('photo3.jpg', 'Корпоратив', 'Компания "Рога и копыта"');
     *
     * // Карточки новостей:
     * this.card
     *   .addImage(
     *     'news1.jpg',
     *     'Новое обновление',
     *     'Добавлена оплата картой и доставка',
     *     {
     *         title: 'Перейти',
     *         url: 'http://localhost/news/1'
     *     }
     *   )
     * ```
     */
    get card(): Card {
        if (!this.#card) {
            this.#card = new Card(this.appContext);
        }
        return this.#card;
    }

    /**
     * Флаг: были ли инициализированы карточки.
     * @returns {boolean} true, если карточки уже созданы
     */
    isCardInit(): boolean {
        return !!this.#card;
    }

    /**
     * Звуки ответа: эффекты и музыка; используются вместе с `tts`.
     *
     * @see Sound
     */
    get sound(): Sound {
        if (!this.#sound) {
            this.#sound = new Sound();
        }
        return this.#sound;
    }

    /**
     * Флаг: были ли инициализированы звуки.
     * @returns {boolean} true, если звуки уже созданы
     */
    isSoundInit(): boolean {
        return !!this.#sound;
    }

    /**
     * Результаты NLU текущего запроса. Обычно их заполняет платформа.
     *
     * @see Nlu
     */
    get nlu(): Nlu {
        if (!this.#nlu) {
            this.#nlu = new Nlu();
            // Чат-платформы записывают данные отправителя через setThisUser()
            // ещё до обращения бизнес-логики к NLU. Буфер держится отдельно от
            // объекта Nlu: если логика ни разу не прочитает thisUser/getFio/etc,
            // сам объект Nlu (+кэш) не аллоцируется вовсе.
            if (this.#thisUserBuffer) {
                this.#nlu.setNlu({ thisUser: this.#thisUserBuffer });
                this.#thisUserBuffer = undefined;
            }
        }
        return this.#nlu;
    }

    /**
     * Буфер данных отправителя для чат-платформ.
     *
     * Заполняется при разборе запроса адаптером — через {@link setThisUser}
     * (хелпер setThisUserToNlu из pUtils) — и «досыпается» в Nlu при первом
     * обращении к геттеру {@link nlu}. Пока логика приложения NLU не читает,
     * объект Nlu не создаётся — это экономит аллокацию на каждом запросе
     * чат-платформ.
     */
    #thisUserBuffer: INluThisUser | undefined;

    /**
     * Ленивый API-фасад активной платформы ({@link api}).
     *
     * Создаётся фабрикой при первом обращении к `ctx.api`; на запросах, где
     * API-методы не используются, объект не аллоцируется вовсе.
     */
    #api: IControllerApi | null | undefined;

    /** Контекст текущего запроса; освобождается ядром после выполнения. */
    #diagnosticHost: TraceHost | undefined;

    /** @internal Доступен только по внутреннему символу ядра. */
    get [TRACE_HOST](): TraceHost | undefined {
        return this.#diagnosticHost;
    }

    /** @internal Контекст не переиспользуется между запросами. */
    set [TRACE_HOST](host: TraceHost | undefined) {
        this.#diagnosticHost = host;
    }

    /**
     * Безопасный снимок текущей операции: позволяет обработчику записать событие
     * в общий отчёт диагностики. `null`, если диагностика выключена.
     * @returns Снимок контекста или `null`
     * @example
     * ```ts
     * ctx.diagnostics?.reportError('action', error);
     * ```
     */
    get diagnostics(): IRequestDiagnostics | null {
        const diagnostics = this.appContext?.diagnostics;
        const host = diagnostics?.sync(this);
        return diagnostics && host ? diagnostics.snapshot(host) : null;
    }

    /**
     * Идентификатор причинной цепочки, создаваемый при первом обращении.
     * @returns Идентификатор или `null`, если диагностика выключена
     * @example
     * ```ts
     * const id = ctx.traceId;
     * ```
     */
    get traceId(): string | null {
        const diagnostics = this.appContext?.diagnostics;
        const host = diagnostics?.sync(this);
        return diagnostics && host ? diagnostics.traceId(host) : null;
    }

    /**
     * Фабрика API-фасада: устанавливается ядром при запуске, чтобы контроллер
     * не зависел от модулей платформ (архитектурное правило core/controller
     * ← plugins). null для голосовых платформ — там фасад недоступен.
     */
    #apiFactory: ((controller: BotController) => IControllerApi | null) | undefined;

    /**
     * API активной платформы: отправка медиа и ответов на callback-кнопки
     * без ручного конструирования платформенных Request-классов.
     *
     * Доступно там, где адаптер реализовал `createApi`: Telegram, VK, MAX и
     * Viber (Viber принимает только документы по URL, `can()` для остальных
     * методов отвечает `false`). У Алисы, Маруси и SmartApp фасада нет: их ответ
     * формируется телом webhook, используйте `card`/`sound`.
     *
     * @example
     * ```ts
     * bot.addEvent('photo', async (ctx) => {
     *     await ctx.api?.sendPhoto('answer.jpg', { caption: 'Вот ваш отчёт' });
     *     ctx.skipAutoReply = true; // ответ уже отправлен вручную
     * });
     * ```
     */
    get api(): IControllerApi | null {
        if (this.#api === undefined) {
            this.#api = this.#apiFactory ? this.#apiFactory(this) : null;
            if (this.#api && this.appContext.diagnostics) {
                this.#api = this.appContext.diagnostics.wrapApi(this, this.#api);
            }
        }
        return this.#api;
    }

    /**
     * Устанавливает фабрику API-фасада платформы.
     *
     * @internal вызывается ядром (Bot) при обработке запроса; публично — чтобы
     * остаться доступным для расширенных сценариев интеграции.
     * @param factory Фабрика фасада (сброс не предусмотрен сигнатурой — фабрика всегда заменяется целиком)
     * @returns Текущий экземпляр для цепочки вызовов
     */
    public setApiFactory(factory: (controller: BotController) => IControllerApi | null): this {
        this.#apiFactory = factory;
        this.#api = undefined;
        return this;
    }

    /**
     * Метод: возвращает true, только если объект Nlu уже создан (было обращение
     * к геттеру {@link nlu}). Вызов {@link setThisUser} сам по себе объекта
     * не создаёт: при неинициализированном Nlu данные буферизуются в
     * `#thisUserBuffer` и применятся при первом же обращении к геттеру.
     * @returns {boolean} true если объект NLU был инициализирован
     */
    isNluInit(): boolean {
        return !!this.#nlu;
    }

    /**
     * Записывает данные отправителя сообщения (username/имя/фамилия) в NLU.
     *
     * Используется адаптерами чат-платформ (через хелпер `setThisUserToNlu`
     * из pUtils). Значение сначала держится в приватном буфере: если логика
     * приложения ни разу не обратится к {@link nlu}, объект Nlu и его кэш
     * не создаются вовсе. При первом обращении буфер переносится в Nlu
     * (`nlu.getUserName()` возвращает переданные данные).
     *
     * @param {INluThisUser} thisUser Данные отправителя; пустые поля
     * интерпретируются как отсутствие данных
     * @returns {this} Текущий экземпляр для цепочки вызовов
     *
     * @example
     * ```ts
     * // Внутри адаптера платформы:
     * controller.setThisUser({ username: 'ivan', first_name: 'Иван', last_name: null });
     * // ...позже в бизнес-логике:
     * const name = this.nlu.getUserName()?.first_name;
     * ```
     */
    public setThisUser(thisUser: INluThisUser): this {
        if (thisUser.username || thisUser.first_name || thisUser.last_name) {
            if (this.#nlu) {
                this.#nlu.setNlu({ thisUser });
            } else {
                this.#thisUserBuffer = thisUser;
            }
        }
        return this;
    }

    /**
     * Устанавливает контекст приложения (обновляет контекст в уже созданных
     * компонентах `buttons` и `card`).
     * @param {AppContext} appContext - Контекст приложения
     * @returns {this} Текущий экземпляр для цепочки вызовов
     */
    public setAppContext(appContext: AppContext): this {
        if (appContext) {
            this.appContext = appContext;
            this.#getCustomRegExp = this.appContext.command.getCustomRegExp();
            if (this.#buttons) {
                this.#buttons.setAppContext(appContext);
            }
            if (this.#card) {
                this.#card.setAppContext(appContext);
            }
        }
        return this;
    }

    /**
     * Сбрасывает состояние текущего запроса: текст ответа, пользовательские
     * данные, состояние диалога и внутренние флаги. `appType` и `appContext`
     * сохраняются.
     *
     * @example
     * ```ts
     * // Вызывается ядром автоматически после обработки запроса;
     * // вручную — чтобы переиспользовать контроллер в тестах:
     * controller.clearStoreData();
     * console.log(controller.text); // ''
     * ```
     */
    public clearStoreData(): void {
        if (this.#buttons) {
            this.buttons.clear();
        }
        if (this.#card) {
            this.card.clear();
        }
        // Звуки принадлежат ответу этого turn'а: лениво созданный экземпляр
        // сбрасывается целиком, чтобы не протекать в следующий запрос.
        this.#sound = undefined;
        if (this.isNluInit()) {
            // Второй аргумент обязателен: без него в Nlu остаётся кэш разобранных
            // сущностей предыдущего запроса и getFio()/getGeo() вернут чужие данные.
            this.nlu.setNlu({}, true);
        } else {
            // Nlu не создавался, но буфер thisUser от адаптера обязан умереть
            // вместе с запросом.
            this.#thisUserBuffer = undefined;
        }
        this.text = '';
        this.tts = null;
        this.userId = null;
        this.chatId = null;
        this.threadId = null;
        this.userToken = null;
        this.userMeta = null;
        this.messageId = null;
        this.userCommand = null;
        this.originalUserCommand = null;
        this.payload = null;
        this.eventType = 'message';
        this.match = null;
        // API-фасад умирает вместе с запросом; фабрику заменяет Bot при каждом
        // запросе (для платформы без createApi — на null-фабрику).
        this.#api = undefined;
        this.userData = {} as TUserData;
        this.isAuth = false;
        this.userEvents = null;
        this.state = null;
        this.isScreen = false;
        this.isEnd = false;
        this.skipAutoReply = false;
        this.requestObject = null;
        this.oldIntentName = null;
        this.thisIntentName = null;
        this.emotion = null;
        this.appeal = null;
        this.isSendRating = false;
        // platformOptions — технические данные конкретного запроса (requestData адаптеров,
        // sendInInit, session, stateName, error). Без сброса они утекают в следующий
        // запрос: например, VK-подтверждение возвращалось бы в ответ на любое сообщение.
        this.platformOptions = {};
    }

    /**
     * Замороженный пустой список интентов.
     *
     * Литерал `[]` в `_intents()` аллоцировался на каждый запрос без
     * зарегистрированных интентов — константа отдаётся по ссылке.
     */
    static readonly #EMPTY_INTENTS: IAppIntent[] = [];

    /**
     * Возвращает список всех зарегистрированных интентов.
     *
     * @returns {IAppIntent[]} Массив интентов
     */
    protected _intents(): IAppIntent[] {
        return this.appContext?.platformParams.intents || BotController.#EMPTY_INTENTS;
    }

    /**
     * Находит нужный интент по тексту запроса.
     *
     * @param {string | null} text - Текст запроса
     * @returns {string | null} Название интента или null
     */
    protected _getIntent(text: string | null): string | null {
        if (!text) {
            return null;
        }
        const start = this.#getStartMetric();
        const intents: IAppIntent[] = this._intents();
        const fastCheck = text.length >= DEFAULT_INTENT_FAST_PATH_MIN_LENGTH;
        for (let i = 0; i < intents.length; i++) {
            const intent = intents[i];
            if (!intent) {
                continue;
            }
            const slots = intent.slots;
            const fastPattern = fastCheck ? getDefaultIntentPattern(intent) : null;
            const matched = fastPattern
                ? fastPattern.test(text)
                : Text.isSayText(
                      slots || [],
                      text,
                      intent.is_pattern,
                      false,
                      this.#getCustomRegExp,
                  );
            if (matched) {
                if (this.appContext.usedMetric) {
                    this.appContext.logMetric(EMetric.GET_INTENT, performance.now() - start, {
                        intent: intent.name,
                        status: true,
                    });
                }
                this.appContext.diagnostics?.search(this, 'intent', start);
                return intent.name;
            }
        }
        if (this.appContext.usedMetric) {
            this.appContext.logMetric(EMetric.GET_INTENT, performance.now() - start, {
                status: false,
            });
        }
        this.appContext.diagnostics?.search(this, 'intent', start);
        return null;
    }

    /**
     * Запуск кастомной обработки команд.
     * @param startTimer — Время начала обработки (для замера метрик)
     * @private
     */
    #sendCustomCommandResolver(startTimer: number): void | null | Promise<void | null> {
        if (this.appContext.command.customCommandResolver) {
            // Ошибка пользовательского резолвера (sync-исключение или reject)
            // не должна превращаться в 500 для платформы: считаем, что команда
            // не найдена, и продолжаем цепочку intent → fallback.
            const onResolverError = (error: unknown): null => {
                this.appContext.logError(
                    `BotController: Произошла ошибка в customCommandResolver. Текст ошибки: "${error}"`,
                    { error },
                );
                return null;
            };
            let res: string | null | Promise<string | null>;
            try {
                res = this.appContext.command.customCommandResolver(
                    this.userCommand as string,
                    this.appContext.commands,
                );
            } catch (error) {
                return onResolverError(error);
            }
            const cb = (result: string | null): void | null | Promise<void> => {
                const command = result ? this.appContext.commands.get(result) : null;
                if (result && command) {
                    const res = this.#commandExecute(result, command);
                    if (res === false) {
                        return;
                    }
                    if (res) {
                        return res
                            .then((allowed) => {
                                if (allowed === false) {
                                    return;
                                }
                                if (this.appContext?.usedMetric) {
                                    this.appContext.logMetric(
                                        EMetric.GET_COMMAND,
                                        performance.now() - startTimer,
                                        {
                                            result,
                                            status: true,
                                        },
                                    );
                                }
                                return this._actionMetric(result, true);
                            })
                            .catch((error) => {
                                this.appContext.logError(
                                    `BotController: Произошла ошибка во время обработки команды "${result}". Текст ошибки: "${error}"`,
                                    {
                                        error,
                                    },
                                );
                            });
                    }
                    if (this.appContext?.usedMetric) {
                        this.appContext.logMetric(
                            EMetric.GET_COMMAND,
                            performance.now() - startTimer,
                            {
                                result,
                                status: true,
                            },
                        );
                    }
                    return this._actionMetric(result, true);
                } else if (this.appContext?.usedMetric) {
                    this.appContext.logMetric(EMetric.GET_COMMAND, performance.now() - startTimer, {
                        status: false,
                    });
                }
                // null или неизвестное имя означают, что custom resolver не нашёл команду.
                // Явный null нужен run(), чтобы продолжить цепочку intent → fallback → welcome.
                if (!result || !command) {
                    return null;
                }
            };
            if (isPromise(res)) {
                return res.then(cb, onResolverError);
            }
            return cb(res);
        }
        return null;
    }

    #commandCb(commandName: string, command: ICommandParam, start: number): void | Promise<void> {
        this.appContext.diagnostics?.search(this, 'command', start);
        this.appContext.diagnostics?.select(this, commandName, 'command');
        if (!command) {
            return;
        }
        const ex = this.#commandExecute(commandName, command);
        if (ex === false) {
            return;
        }
        if (ex) {
            return ex
                .then((allowed) => {
                    if (allowed === false) {
                        return;
                    }
                    if (this.appContext?.usedMetric) {
                        this.appContext.logMetric(EMetric.GET_COMMAND, performance.now() - start, {
                            commandName,
                            status: true,
                        });
                    }
                    return this._actionMetric(commandName, true);
                })
                .catch((err) => {
                    this.appContext.diagnostics?.error(
                        this.appContext.diagnostics.host(this),
                        'command',
                        err,
                        undefined,
                        true,
                    );
                    this.appContext.logError(
                        `BotController: Произошла ошибка во время обработки команды "${commandName}". Текст ошибки: "${err}"`,
                        {
                            err,
                        },
                    );
                });
        }
        if (this.appContext?.usedMetric) {
            this.appContext.logMetric(EMetric.GET_COMMAND, performance.now() - start, {
                commandName,
                status: true,
            });
        }
        return this._actionMetric(commandName, true);
    }

    #getStartMetric(): number {
        return this.appContext.usedMetric || this.appContext.diagnostics?.searchEnabled
            ? performance.now()
            : 0;
    }

    #getExactCommand(start: number): void | null | Promise<void> {
        const tCommandName = this.appContext.command.getExactMatchCommand(
            this.userCommand as string,
        );
        if (tCommandName) {
            const command = this.appContext.commands.get(tCommandName);
            if (command) {
                return this.#commandCb(tCommandName, command, start);
            }
        }
        return null;
    }

    /**
     * Извлекает нужную команду из запроса.
     *
     * Порядок: кастомный резолвер → точное совпадение (хэш-таблица) → план
     * поиска (индекс подстрок и префильтр регулярок, см. `CommandReg.getSearchPlan()`).
     * Точное совпадение строкового слота проверяется раньше подстрок и регулярок;
     * среди кандидатов одного этапа побеждает команда, зарегистрированная раньше.
     *
     * @returns {void | null | Promise<void | null>} результат выполнения обработчика
     * найденной команды или null, если подходящая команда не найдена
     */
    protected _getCommand(): void | null | Promise<void | null> {
        if (!this.userCommand || !this.appContext.commands) {
            return null;
        }
        const start = this.#getStartMetric();
        const commandReg = this.appContext.command;
        if (commandReg.customCommandResolver) {
            return this.#sendCustomCommandResolver(start);
        }
        const exactCommand = this.#getExactCommand(start);
        if (exactCommand !== null) {
            return exactCommand;
        }
        const plan = commandReg.getSearchPlan();
        const literalPos = plan.literal === null ? -1 : plan.literal.firstMatch(this.userCommand);
        return this.#getCommandByPlan(plan, literalPos, start);
    }

    /**
     * Можно ли проверять команду в плане поиска (не fallback и есть слоты).
     * @param commandName Имя команды
     * @param command Параметры команды
     * @returns true, если команда участвует в поиске по слотам
     */
    #isPlanRunnableCommand(
        commandName: string,
        command: ICommandParam | undefined,
    ): command is ICommandParam {
        if (commandName === DEFAULT_FALLBACK_COMMAND || !command) {
            return false;
        }
        return Boolean(command.slots && command.slots.length > 0);
    }

    /**
     * Ищет кандидата группы и решает, запускать ли его сразу или отложить до позиции регистрации.
     * @param plan План поиска
     * @param index Позиция команды в списке
     * @param command Параметры команды
     * @param commandList Снимок команд
     * @param userCommand Текст пользователя
     * @param literalPos Позиция литеральной команды
     * @param useDirectRegExp Разрешить прямое использование RegExp
     * @param getCustomRegExp Кастомный движок RegExp
     * @returns Немедленный/отложенный кандидат либо null, если группа не совпала
     */
    #resolveGroupCandidate(
        plan: ISearchPlan,
        index: number,
        command: ICommandParam,
        commandList: [string, ICommandParam][],
        userCommand: string,
        literalPos: number,
        useDirectRegExp: boolean,
        getCustomRegExp: RegExpConstructor | undefined,
    ): { run?: IGroupMatchCandidate; pending?: IGroupMatchCandidate } | null {
        if (!command.isPattern) {
            return null;
        }
        const group = plan.groups[index];
        const members = plan.groupMembers[index];
        if (!group || !members) {
            return null;
        }
        const prefixes = getCustomRegExp === undefined ? plan.groupPrefixes?.get(index) : undefined;
        const candidate = prefixes
            ? this.#findPrefixedGroupMatch(
                  prefixes,
                  commandList,
                  userCommand,
                  useDirectRegExp,
                  getCustomRegExp,
              )
            : this.#findGroupMatch(
                  group,
                  members,
                  commandList,
                  userCommand,
                  useDirectRegExp,
                  getCustomRegExp,
              );
        if (!this.#isGroupCandidateEligible(candidate, literalPos)) {
            return null;
        }
        return candidate.position <= index ? { run: candidate } : { pending: candidate };
    }

    /**
     * Пора ли выполнить отложенного кандидата группы до текущей позиции.
     * @param pending Отложенный кандидат
     * @param index Текущая позиция в списке команд
     * @returns true, если кандидат готов к запуску
     */
    #isPendingGroupReady(pending: IGroupMatchCandidate | null, index: number): boolean {
        return pending !== null && pending.position < index;
    }

    /**
     * Остановлен ли обход из-за найденной литеральной команды раньше текущей позиции.
     * @param index Текущая позиция
     * @param literalPos Позиция литеральной команды (-1 — нет)
     * @returns true, если дальше проверять не нужно
     */
    #isPastLiteral(index: number, literalPos: number): boolean {
        return literalPos !== -1 && index > literalPos;
    }

    /**
     * Относится ли проверяемая команда к группе регулярок.
     * @param command Параметры команды
     * @param plan План поиска
     * @param index Позиция команды
     * @returns true, если у позиции есть группа
     */
    #hasPlanGroup(command: ICommandParam, plan: ISearchPlan, index: number): boolean {
        return Boolean(command.isPattern && plan.groups[index]);
    }

    /**
     * Нужно ли заменить отложенного кандидата группы более ранним.
     * @param current Текущий отложенный кандидат
     * @param candidate Новый кандидат
     * @returns true, если новый кандидат раньше по регистрации
     */
    #shouldReplacePending(
        current: IGroupMatchCandidate | null,
        candidate: IGroupMatchCandidate | undefined,
    ): boolean {
        return Boolean(candidate) && (current === null || candidate!.position < current.position);
    }

    /**
     * Допустим ли кандидат группы с учётом точной литеральной позиции.
     * @param candidate Кандидат группы
     * @param literalPos Позиция литеральной команды (-1 — такой нет)
     * @returns true, если кандидат может победить
     */
    #isGroupCandidateEligible(
        candidate: IGroupMatchCandidate | null,
        literalPos: number,
    ): candidate is IGroupMatchCandidate {
        return candidate !== null && (literalPos === -1 || candidate.position <= literalPos);
    }

    /**
     * Поиск по плану. Литеральные команды проверяет индекс подстрок (`literalPos`),
     * остальные — по порядку регистрации; с префильтром — только те, чья
     * обязательная подстрока есть в тексте. Команда с меньшей позицией
     * побеждает, как и в линейном переборе.
     *
     * @param plan План поиска текущего набора команд
     * @param literalPos Позиция первой литеральной команды, чей слот есть в тексте (-1 — нет)
     * @param start Время начала поиска (для метрики)
     * @returns Результат обработчика найденной команды или null
     */
    #getCommandByPlan(
        plan: ISearchPlan,
        literalPos: number,
        start: number,
    ): void | null | Promise<void> {
        const commandReg = this.appContext.command;
        const commandList = commandReg.commandsList;
        const userCommand = this.userCommand as string;
        // С re2 RegExp-слоты не используются напрямую: Text пересоберёт их через
        // re2 (с кэшем), иначе нативный движок обходил бы защиту от ReDoS.
        const useDirectRegExp =
            !__$usedRe2 && (commandReg.commands as Map<string, ICommandParam>).size < 500;
        const getCustomRegExp = this.#getCustomRegExp;
        const order = plan.prefilter === null ? plan.visit : plan.scratch;
        const count =
            plan.prefilter === null ? order.length : this.#collectCandidates(plan, userCommand);
        let prev = -1;
        let pending: IGroupMatchCandidate | null = null;
        for (let k = 0; k < count; k++) {
            const i = order[k] as number;
            // Одна команда может попасть в кандидаты по нескольким подстрокам.
            if (i === prev) {
                continue;
            }
            prev = i;
            if (this.#isPastLiteral(i, literalPos)) {
                break;
            }
            // Найденное в группе совпадение может быть зарегистрировано позже
            // текущей проверяемой команды: до его позиции идут обычные проверки.
            if (this.#isPendingGroupReady(pending, i)) {
                return this.#runGroupCandidate(pending as IGroupMatchCandidate, userCommand, start);
            }
            const commandTuple = commandList[i];
            if (commandTuple === undefined) {
                continue;
            }
            const commandName = commandTuple[0];
            const command = commandTuple[1];
            if (!this.#isPlanRunnableCommand(commandName, command)) {
                continue;
            }
            if (this.#hasPlanGroup(command, plan, i)) {
                const groupResult = this.#resolveGroupCandidate(
                    plan,
                    i,
                    command,
                    commandList,
                    userCommand,
                    literalPos,
                    useDirectRegExp,
                    getCustomRegExp,
                );
                if (groupResult?.run) {
                    return this.#runGroupCandidate(groupResult.run, userCommand, start);
                }
                if (this.#shouldReplacePending(pending, groupResult?.pending)) {
                    pending = groupResult!.pending as IGroupMatchCandidate;
                }
                continue;
            }
            if (this.#isCommandMatch(command, userCommand, useDirectRegExp, getCustomRegExp)) {
                return this.#commandCb(commandName, command, start);
            }
        }
        if (pending !== null) {
            return this.#runGroupCandidate(pending, userCommand, start);
        }
        if (literalPos !== -1) {
            const tuple = commandList[literalPos] as [string, ICommandParam];
            return this.#commandCb(tuple[0], tuple[1], start);
        }
        if (this.appContext.usedMetric) {
            this.appContext.logMetric(EMetric.GET_COMMAND, performance.now() - start, {
                status: false,
            });
        }
        this.appContext.diagnostics?.search(this, 'command', start);
        return null;
    }

    /**
     * Собирает кандидатов префильтра в буфер плана `plan.scratch` по возрастанию
     * позиции: команды без обязательной подстроки и те, чья подстрока нашлась
     * в тексте. Буфер переиспользуется — поиск синхронный.
     * @param plan План поиска (с префильтром)
     * @param userCommand Текст запроса
     * @returns Число кандидатов в буфере (возможны повторы одной позиции)
     */
    #collectCandidates(plan: ISearchPlan, userCommand: string): number {
        const prefilter = plan.prefilter as NonNullable<ISearchPlan['prefilter']>;
        prefilter.scan(userCommand);
        const scratch = plan.scratch;
        const always = plan.always;
        let count = 0;
        for (let k = 0; k < always.length; k++) {
            scratch[count++] = always[k] as number;
        }
        const matched = prefilter.matched;
        for (let m = 0; m < prefilter.matchedCount; m++) {
            const positions = plan.idPositions[matched[m] as number] as Int32Array;
            for (let k = 0; k < positions.length; k++) {
                scratch[count++] = positions[k] as number;
            }
        }
        if (count > always.length) {
            scratch.subarray(0, count).sort();
        }
        return count;
    }

    /**
     * Проверяет совпадение одной команды с текстом пользователя.
     * Вынесено из цикла {@link _getCommand} для читаемости: hot-путь —
     * прямой `.exec` для одиночного stateless-RegExp (без обёртки isSayText),
     * остальные типы слотов идут через Text.isSayText.
     *
     * Побочный эффект: найденное совпадение записывается в {@link match} —
     * обработчик команды получает группы регулярки без повторного прогона.
     *
     * @param command Параметры проверяемой команды
     * @param userCommand Текст пользователя (нижний регистр)
     * @param useDirectRegExp Разрешить ли прямое использование RegExp без кэша
     * @param getCustomRegExp Кастомный движок RegExp (если подключён)
     * @returns true, если команда сработала
     */
    #isCommandMatch(
        command: ICommandParam,
        userCommand: string,
        useDirectRegExp: boolean,
        getCustomRegExp: RegExpConstructor | undefined,
    ): boolean {
        if (!this.#commandMatches(command, userCommand, useDirectRegExp, getCustomRegExp)) {
            return false;
        }
        this.#scheduleMatchedCommand(command, userCommand, useDirectRegExp);
        return true;
    }

    /**
     * Проверяет совпадение команды без побочных эффектов (не трогает `match`).
     * @param command Параметры команды
     * @param userCommand Текст пользователя
     * @param useDirectRegExp Разрешить прямое использование RegExp
     * @param getCustomRegExp Кастомный движок RegExp
     * @returns true, если слоты команды совпали
     */
    #commandMatches(
        command: ICommandParam,
        userCommand: string,
        useDirectRegExp: boolean,
        getCustomRegExp: RegExpConstructor | undefined,
    ): boolean {
        // Быстрый путь: один stateless-RegExp — .test напрямую, без обёртки
        // isSayText (сброс lastIndex сохранён для побитовой совместимости).
        const fastReg = command.__$singleStatelessRegExp;
        if (fastReg) {
            if (fastReg.lastIndex !== 0) {
                fastReg.lastIndex = 0;
            }
            return fastReg.test(userCommand);
        }
        // Слот-массив не пуст: проверено выше по command.slots.length в цикле,
        // но тип допускает undefined — сужаем с явным fallback.
        const slots = command.regExp || command.__$patternSlots || command.slots;
        if (!slots) {
            return false;
        }
        const directRegExp = command.isRegExpString || useDirectRegExp;
        return Text.isSayText(slots, userCommand, command.isPattern, directRegExp, getCustomRegExp);
    }

    /**
     * Запоминает совпадение команды для ленивого `controller.match`.
     * @param command Команда
     * @param userCommand Текст пользователя
     * @param useDirectRegExp Разрешить прямое использование RegExp
     */
    #scheduleMatchedCommand(
        command: ICommandParam,
        userCommand: string,
        useDirectRegExp: boolean,
    ): void {
        const fastReg = command.__$singleStatelessRegExp;
        if (fastReg) {
            // match ленивый: только запоминаем регулярку — exec произойдёт
            // при первом чтении controller.match.
            this.#scheduleMatch(fastReg, userCommand);
            return;
        }
        this.#scheduleCommandMatch(command, userCommand, command.isRegExpString || useDirectRegExp);
    }

    /** По общему префиксу может совпасть только один участник; его слот проверяем штатно. */
    #findPrefixedGroupMatch(
        prefixes: IGroupPrefixIndex,
        commandList: [string, ICommandParam][],
        userCommand: string,
        useDirectRegExp: boolean,
        getCustomRegExp: RegExpConstructor | undefined,
    ): IGroupMatchCandidate | null {
        const member = prefixes.members.get(userCommand.slice(0, prefixes.length));
        if (!member) {
            return null;
        }
        const candidate = this.#groupMemberCandidate(member, commandList, useDirectRegExp);
        return candidate &&
            this.#commandMatches(candidate.command, userCommand, useDirectRegExp, getCustomRegExp)
            ? candidate
            : null;
    }

    /**
     * В общем выражении захват есть только у каждой команды целиком.
     * @param match Результат проверки общего выражения
     * @returns Индекс участника или -1
     */
    #matchedGroupIndex(match: RegExpExecArray): number {
        for (let i = 1; i < match.length; i++) {
            if (match[i] !== undefined) {
                return i - 1;
            }
        }
        return -1;
    }

    /**
     * Кандидат на запуск для участника группы.
     * @param member Участник группы
     * @param commandList Снимок команд
     * @param useDirectRegExp Разрешить прямое использование RegExp
     * @returns Кандидат или null, если команда не подходит
     */
    #groupMemberCandidate(
        member: IGroupMember,
        commandList: [string, ICommandParam][],
        useDirectRegExp: boolean,
    ): IGroupMatchCandidate | null {
        const entry = commandList[member.position];
        if (!entry || entry[0] !== member.name) {
            return null;
        }
        const command = entry[1];
        if (!command || command.isExact || !command.slots?.length) {
            return null;
        }
        return {
            commandName: member.name,
            command,
            position: member.position,
            directRegExp: command.isRegExpString || useDirectRegExp,
        };
    }

    /**
     * Находит в группе самую раннюю по регистрации совпавшую команду.
     *
     * Объединённая регулярка находит leftmost-совпадение, но приоритет задаёт
     * порядок регистрации: поэтому после успешного exec проверяются участники
     * с позицией раньше совпавшего. Возвращает кандидата без запуска handler'а:
     * его позиция может оказаться позже ещё не проверенной команды.
     * @param group Данные группы
     * @param members Участники группы в порядке регистрации
     * @param commandList Снимок команд
     * @param userCommand Текст пользователя
     * @param useDirectRegExp Разрешить прямое использование RegExp
     * @param getCustomRegExp Кастомный движок RegExp
     * @returns Кандидат или null
     */
    #findGroupMatch(
        group: IGroupData,
        members: readonly IGroupMember[],
        commandList: [string, ICommandParam][],
        userCommand: string,
        useDirectRegExp: boolean,
        getCustomRegExp: RegExpConstructor | undefined,
    ): IGroupMatchCandidate | null {
        // Компиляция с кэшем: строковые паттерны групп больше не пересобираются
        // на каждый запрос (горячий путь поиска команд).
        const reg = getGroupRegExpCompiled(group, this.#getCustomRegExp);
        if (!reg) {
            return null;
        }
        const match = reg.exec(userCommand);
        if (!match) {
            return null;
        }
        const matchedIndex = this.#matchedGroupIndex(match);
        const matchedName = group.commands[matchedIndex];
        if (matchedIndex < 0 || !matchedName) {
            return null;
        }
        const candidateOf = (member: IGroupMember): IGroupMatchCandidate | null =>
            this.#groupMemberCandidate(member, commandList, useDirectRegExp);
        let matchedMember: IGroupMember | undefined;
        for (const member of members) {
            if (member.name === matchedName) {
                matchedMember = member;
                break;
            }
        }
        if (matchedMember) {
            if (matchedMember.position > 0) {
                for (const member of members) {
                    if (member.position >= matchedMember.position) {
                        break;
                    }
                    const candidate = candidateOf(member);
                    if (
                        candidate &&
                        this.#commandMatches(
                            candidate.command,
                            userCommand,
                            useDirectRegExp,
                            getCustomRegExp,
                        )
                    ) {
                        return candidate;
                    }
                }
            }
            const matched = candidateOf(matchedMember);
            if (matched) {
                return matched;
            }
        }
        // Согласованность плана нарушена (участник удалён/перерегистрирован) —
        // проверяем оставшихся участников по порядку.
        for (const member of members) {
            const candidate = candidateOf(member);
            if (
                candidate &&
                this.#commandMatches(
                    candidate.command,
                    userCommand,
                    useDirectRegExp,
                    getCustomRegExp,
                )
            ) {
                return candidate;
            }
        }
        return null;
    }

    /**
     * Запускает найденного группового кандидата: запоминает match и вызывает handler.
     * @param candidate Кандидат из группы
     * @param userCommand Текст пользователя
     * @param startTimer Время начала поиска
     * @returns Результат обработчика
     */
    #runGroupCandidate(
        candidate: IGroupMatchCandidate,
        userCommand: string,
        startTimer: number,
    ): void | null | Promise<void> {
        this.#scheduleMatchedCommand(candidate.command, userCommand, candidate.directRegExp);
        return this.#commandCb(candidate.commandName, candidate.command, startTimer);
    }

    /**
     * Запоминает регулярку сработавшей команды для ленивого {@link match}.
     * Приоритет: скомпилированная `command.regExp` (isPattern), затем первый
     * RegExp-слот. Строковые команды recipe не получают — match остаётся null.
     */
    #scheduleCommandMatch(
        command: ICommandParam,
        userCommand: string,
        directRegExp: boolean,
    ): void {
        if (command.regExp) {
            this.#scheduleMatch(command.regExp, userCommand);
            return;
        }
        const slotsList = (command.__$patternSlots ?? command.slots) as
            TPatternRegExp[] | undefined;
        if (!slotsList || slotsList.length === 0) {
            return;
        }
        if (!command.isPattern && !command.isRegExpString) {
            // Обычная команда только со строковыми слотами групп не даёт —
            // рецепт не нужен, match остаётся null без аллокаций.
            let hasRegexp = false;
            for (const slot of slotsList) {
                if (typeof slot !== 'string') {
                    hasRegexp = true;
                    break;
                }
            }
            if (!hasRegexp) {
                return;
            }
        }
        this.#matchSlots = slotsList;
        this.#matchIsPattern = command.isPattern === true;
        this.#matchDirectRegExp = directRegExp;
        this.#matchUserCommand = userCommand;
        this.#matchReg = null;
    }

    /**
     * Основной метод, в котором вы реализуете логику вашего голосового навыка или бота.
     *
     * Этот метод вызывается фреймворком после того, как запрос распознан как событие,
     * команда, интент или шаг. `intentName` — имя команды (для события — его тип),
     * флаги `isCommand` и `isStep` различают источник вызова.
     *
     * Используйте `action()` для сквозной логики: логирования, общих проверок,
     * обработки того, что не покрыто командами. Складывать сюда все команды
     * не рекомендуется — метод быстро становится большим.
     *
     * Метод необходимо обязательно реализовать в дочерних классах.
     *
     * Метод может быть асинхронным: если он вернёт Promise, фреймворк дождётся его
     * перед формированием ответа. Ошибка (синхронная или в промисе) логируется,
     * а пользователь получает текст «Не удалось выполнить команду. Попробуйте ещё раз.»,
     * если `text` ещё не заполнен.
     *
     * @param {string | null} intentName - Название интента или команды
     * @param {boolean} [isCommand=false] - Флаг, указывающий что это команда
     * @param {boolean} [isStep=false] - Флаг, указывающий что это шаг
     *
     * @example
     * ```ts
     * // Пример с обработкой интентов
     * class MyController extends BotController {
     *   public action(intentName: string | null): void {
     *     if (intentName === 'greeting') {
     *       this.text = 'Привет!';
     *     } else if (intentName === 'help') {
     *       this.text = 'Помощь:';
     *       this.buttons.addBtn('Назад');
     *     }
     *   }
     * }
     *
     * // Пример с логированием
     * class MyController extends BotController {
     *   public action(intentName: string | null, isCommand?: boolean, isStep?: boolean): void {
     *     console.log(`Прошли по ${isCommand ? 'команде' : isStep ? 'шагу' : 'интенту'} с именем: ${intentName}`);
     *   }
     * }
     *
     * // Асинхронный action: фреймворк дождётся промиса
     * class MyController extends BotController {
     *   public async action(intentName: string | null): Promise<void> {
     *     if (intentName === 'balance') {
     *       const balance = await loadBalance(this.userId);
     *       this.text = `Ваш баланс: ${balance}`;
     *     }
     *   }
     * }
     * ```
     */
    abstract action(
        intentName: string | null,
        isCommand?: boolean,
        isStep?: boolean,
    ): void | Promise<void>;

    /**
     * Выполнение команды.
     * @param commandName — Имя команды для выполнения
     * @param command — Параметры зарегистрированной команды
     * @param authorized Проверки уже завершились в асинхронном продолжении
     * @returns `false` при отказе; иначе результат выполнения callback
     */
    #commandExecute(
        commandName: string,
        command?: ICommandParam,
        authorized = false,
    ): void | false | Promise<void | false> {
        const guards = this.appContext.commandGuards;
        if (guards && !authorized) {
            const allowed = guards.run(this, commandName);
            if (isPromise(allowed)) {
                return allowed.then((ok) =>
                    ok ? this.#commandExecute(commandName, command, true) : false,
                );
            }
            if (!allowed) {
                return false;
            }
        }
        // Замыкание обработчика ошибок создаётся лениво — только когда ошибка
        // действительно произошла: в счастливом пути оно не аллоцируется вовсе.
        let errorCb: ((e: Error | Record<string, unknown>) => void) | undefined;
        const getErrorCb = (): ((e: Error | Record<string, unknown>) => void) => {
            if (!errorCb) {
                errorCb = (e: Error | Record<string, unknown>): void => {
                    this.#recordHandlerError(e);
                    this.appContext.logError(
                        `BotController: Произошла ошибка во время обработки команды "${commandName}". Текст ошибки: "${e}"`,
                        {
                            e,
                        },
                    );
                    this.text = 'Не удалось выполнить команду. Попробуйте ещё раз.';
                };
            }
            return errorCb;
        };
        try {
            if (command) {
                const res = command?.cb?.(this.userCommand as string, this);
                if (isPromise(res)) {
                    return res
                        .then((result) => {
                            if (typeof result === 'string' && result.length > 0) {
                                this.text = result;
                            }
                        })
                        .catch((e) => getErrorCb()(e as Error | Record<string, unknown>));
                }
                if (typeof res === 'string' && res.length > 0) {
                    this.text = res;
                }
            }
        } catch (e) {
            getErrorCb()(e as Error | Record<string, unknown>);
        }
    }

    /**
     * Запуск пользовательского action() с учетом метрик.
     *
     * Если action() асинхронный, возвращает промис, который фреймворк дожидается
     * до формирования ответа. Синхронный путь промис не создаёт.
     *
     * @param {string | null} commandName - Имя команды
     * @param {boolean} isCommand - Является ли обработка командой (а не шагом)
     * @param {boolean} isStep - Является ли обработка шагом диалога
     * @returns Промис, если action() асинхронный, иначе void
     */
    protected _actionMetric(
        commandName: string | null,
        isCommand: boolean = false,
        isStep: boolean = false,
    ): void | Promise<void> {
        this.appContext?.diagnostics?.select(
            this,
            commandName,
            isStep ? 'step' : 'action',
            !isCommand && !isStep,
        );
        const start = this.appContext?.usedMetric ? performance.now() : 0;
        let res: void | Promise<void>;
        try {
            res = this.action(commandName, isCommand, isStep);
        } catch (error) {
            // Синхронное исключение не должно дойти до webhook-обработчика как 500
            // (Telegram повторяет апдейт, VK отключает сервер).
            this.#onActionError(commandName, error);
            res = undefined;
        }
        if (isPromise(res)) {
            // Ответ формируется только после завершения асинхронного action().
            return res.then(
                () => this.#logActionMetric(start, commandName, isCommand),
                (error: unknown) => {
                    this.#onActionError(commandName, error);
                    this.#logActionMetric(start, commandName, isCommand);
                },
            );
        }
        this.#logActionMetric(start, commandName, isCommand);
    }

    /**
     * Логирует ошибку action() и подставляет текст ответа, если он не задан.
     * @param commandName Имя команды
     * @param error Ошибка
     */
    #onActionError(commandName: string | null, error: unknown): void {
        this.#recordHandlerError(error);
        const diagnostics = this.appContext?.diagnostics;
        const host = diagnostics?.host(this);
        diagnostics?.error(
            host,
            host?.stage === 'step' ? 'step' : 'action',
            error,
            undefined,
            true,
        );
        const text = `BotController: Произошла ошибка внутри action() для "${commandName}". Текст ошибки: "${error}"`;
        if (diagnostics) {
            diagnostics.legacyError(host, text, { error });
        } else {
            this.appContext?.logError(text, { error });
        }
        if (!this.text) {
            this.text = 'Не удалось выполнить команду. Попробуйте ещё раз.';
        }
    }

    /**
     * Запоминает текст ошибки бизнес-логики для адаптеров, показывающих её
     * пользователю (VK — snackbar вместо сообщения на callback-кнопке).
     * @param error Исключение обработчика
     */
    #recordHandlerError(error: unknown): void {
        recordTurnHandlerError(this, error);
        const message =
            error instanceof Error ? error.message : typeof error === 'string' ? error : '';
        this.platformOptions.handlerError =
            message.trim() || 'Не удалось выполнить запрос. Попробуйте ещё раз.';
    }

    /**
     * Пишет метрику времени выполнения action().
     * @param start Время начала (0, если метрики выключены)
     * @param commandName Имя команды
     * @param isCommand Обработка командой
     */
    #logActionMetric(start: number, commandName: string | null, isCommand: boolean): void {
        if (this.appContext?.usedMetric) {
            this.appContext.logMetric(EMetric.ACTION, performance.now() - start, {
                commandName,
                platform: this.appType,
                isCommand,
            });
        }
    }

    /** Сообщает об ошибке шага или формы до стандартного fallback. */
    #reportStepError(error: unknown): void {
        recordTurnHandlerError(this, error);
        const diagnostics = this.appContext.diagnostics;
        const host = diagnostics?.host(this);
        diagnostics?.error(
            host,
            host?.handlerStage === 'form' ? 'form' : 'step',
            error,
            undefined,
            true,
        );
    }

    /**
     * Обработка зарегистрированных шагов.
     * @private
     */
    #stepResolver(): void | null | Promise<void> {
        if (this.appContext.steps.size) {
            const intents = this.nlu.getIntents();
            let step = this.oldIntentName ? this.appContext.steps.get(this.oldIntentName) : null;
            if (!step && intents) {
                for (const intent in intents) {
                    const candidate = this.appContext.steps.get(intent);
                    if (candidate) {
                        step = candidate;
                        break;
                    }
                }
            }
            if (step) {
                return this.#runStep(step);
            }
        }
        return null;
    }

    /**
     * Запускает выбранный шаг с обработкой синхронных и асинхронных ошибок.
     * @param step Зарегистрированный шаг
     * @returns Результат шага; `null` — синхронный отказ, чтобы конвейер пошёл к командам
     * @private
     */
    #runStep(step: IStepParam): void | null | Promise<void> {
        this.appContext.diagnostics?.select(
            this,
            step.stepName,
            step.stepName.startsWith('__form_') ? 'form' : 'step',
        );
        let res: void | false | string | Promise<void | false | string>;
        try {
            res = step.cb(this);
        } catch (error) {
            this.#reportStepError(error);
            this.appContext.logError(
                `BotController: Произошла ошибка во время обработки шага "${step.stepName}". Текст ошибки: "${error}"`,
                {
                    error,
                },
            );
            this.text = 'Не удалось выполнить шаг диалога. Попробуйте ещё раз.';
            return;
        }
        // Строка — текст ответа, как у обработчика addCommand.
        if (typeof res === 'string') {
            this.text = res;
            return this._actionMetric(step.stepName, false, true);
        }
        if (isPromise(res)) {
            // Двухаргументный then: ошибка самого шага гасится здесь,
            // а продолжение конвейера (async-отказ шага) обрабатывает
            // ошибки своими цепочками, как и синхронный путь.
            return res.then(
                (result) => {
                    if (result === false) {
                        // Асинхронный шаг отказался — как и при синхронном
                        // false, продолжаем обычный конвейер (команды → интенты).
                        return this.#runCommandOrIntent();
                    }
                    if (typeof result === 'string') {
                        this.text = result;
                    }
                    return this._actionMetric(step.stepName, false, true);
                },
                (error) => {
                    this.#reportStepError(error);
                    this.appContext.logError(
                        `BotController: Произошла ошибка во время обработки шага "${step.stepName}". Текст ошибки: "${error}"`,
                        {
                            error,
                        },
                    );
                    // Без fallback-текста платформа получила бы пустой ответ.
                    // Не затираем текст, если обработчик успел его задать до ошибки.
                    if (!this.text) {
                        this.text = 'Не удалось выполнить шаг диалога. Попробуйте ещё раз.';
                    }
                },
            );
        } else if (res === false) {
            // Если передали false, значит хотят чтобы шаг не выполнялся, и дальше пошла логика с обработкой команд.
            // Как правило, нужно в случаях, когда был записан какой-то шаг, и диалог открыли заново. В таком случае сам шаг отрабатывать не нужно.
            return null;
        }
        return this._actionMetric(step.stepName, false, true);
    }

    /**
     * Обрабатывает интенты и fallback-команду.
     * Вызывается из {@link run}, когда не сработал ни активный шаг, ни одна из команд.
     * Fallback-команда ("*") выполняется, если ни один интент не совпал и она
     * зарегистрирована. Принудительный welcome подставляется только при
     * `messageId === 0`, когда интент не найден и fallback не зарегистрирован;
     * welcome/help, совпавшие по слотам, обрабатываются как обычные интенты
     * раньше fallback.
     *
     * @returns {void | Promise<void>} Может быть асинхронным
     */
    #runIntentOrFallback(): void | Promise<void> {
        let intent: string | null = this._getIntent(this.userCommand);
        const fallbackCommand = this.appContext?.commands.get(DEFAULT_FALLBACK_COMMAND);
        if (!intent && fallbackCommand) {
            const res = this.#commandExecute(DEFAULT_FALLBACK_COMMAND, fallbackCommand);
            if (res === false) {
                return;
            }
            if (isPromise(res)) {
                return res.then((allowed) => {
                    if (allowed !== false) {
                        return this._actionMetric(DEFAULT_FALLBACK_COMMAND, true);
                    }
                });
            }
            return this._actionMetric(DEFAULT_FALLBACK_COMMAND, true);
        }
        if (intent === null && this.messageId === 0) {
            intent = DEFAULT_WELCOME_INTENT_NAME;
        }
        let command: ICommandParam | undefined;
        /*
         * Для стандартных действий параметры заполняются автоматически.
         * Есть возможность переопределить их в action() по названию действия
         */
        switch (intent) {
            case DEFAULT_WELCOME_INTENT_NAME:
                command = this.appContext.commands.get(DEFAULT_WELCOME_INTENT_NAME);
                if (command) {
                    return this.#commandCb(
                        DEFAULT_WELCOME_INTENT_NAME,
                        command,
                        this.#getStartMetric(),
                    );
                }
                this.text = Text.getText(this.appContext.platformParams.welcome_text);
                break;

            case DEFAULT_HELP_INTENT_NAME:
                command = this.appContext.commands.get(DEFAULT_HELP_INTENT_NAME);
                if (command) {
                    return this.#commandCb(
                        DEFAULT_HELP_INTENT_NAME,
                        command,
                        this.#getStartMetric(),
                    );
                }
                this.text = Text.getText(this.appContext.platformParams.help_text);
                break;
        }

        return this._actionMetric(intent);
    }

    /**
     * Основной метод обработки запроса, вызываемый автоматически фреймворком.
     *
     * @remarks
     * Как это работает:
     * 1. Пользователь отправляет сообщение → платформа → Bot.run()
     * 2. `run()` определяет тип запроса (команда/интент/шаг)
     * 3. Вызывается ваш метод `action()` с результатом
     * 4. Вы заполняете поля ответа (`text`, `buttons`, `card`)
     * 5. Bot отправляет ответ пользователю
     *
     * Не вызывайте `run()` вручную и не переопределяйте его —
     * для своей логики переопределяйте только `action()`.
     *
     * Порядок обработки внутри run():
     * ```
     * run()
     *   ├── Шаг 0: Вызывает событийные обработчики (bot.addEvent) по controller.eventType
     *   │     → Обработчик не вернул false → обработка завершена (action(eventType))
     *   ├── Шаг 1: Проверяет есть ли активный шаг
     *   │     → Если есть → вызывает action(stepName, false, true)
     *   ├── Шаг 2: Ищет команду
     *   │     → Если нашел → вызывает action(commandName, true, false)
     *   ├── Шаг 3: Ищет интент (включая welcome/help)
     *   │     → Если нашел → вызывает action(intentName, false, false);
     *   │       если welcome/help зарегистрирован командой (addCommand) —
     *   │       action(name, true, false)
     *   │     → welcome-интент: messageId === 0 (начало диалога) и fallback-команда
     *   │       не зарегистрирована
     *   └── Шаг 4: Если интент не найден → fallback-команда ("*"), если зарегистрирована.
     *         Fallback проверяется раньше welcome и имеет над ним приоритет —
     *         welcome при messageId === 0 срабатывает, только если fallback не зарегистрирован
     * ```
     *
     * @example
     * ```ts
     * // ВАШ КОД (контроллер):
     * class MyController extends BotController {
     *   public action(intentName: string | null): void {
     *     // Ваша логика здесь
     *     this.text = "Ответ пользователю";
     *   }
     * }
     *
     * // КОД ФРЕЙМВОРКА (не ваш):
     * // Когда приходит запрос от пользователя:
     * const controller = new MyController();
     * {...}; // Наполняет контроллер данными. Как правило, этим занимается адаптер платформы
     * await controller.run(); // Автоматически вызывает ваш action()
     * const response = ...; // Адаптер формирует ответ в зависимости от состояния контроллера
     * ```
     *
     * @returns {void | Promise<void>} Может быть асинхронным
     */
    public run(): void | Promise<void> {
        const eventResult = this.#eventResolver();
        if (eventResult !== null) {
            return eventResult;
        }
        return this.#continueAfterEvents();
    }

    /**
     * Продолжение обработки после исчерпания событийных обработчиков.
     *
     * Для служебного события адаптер может разрешить только обработчики
     * `addEvent`, чтобы событие без реплики не запускало шаги и команды.
     *
     * @returns Результат обработки либо `undefined` — событие завершено
     *   без конвейера
     */
    #continueAfterEvents(): void | Promise<void> {
        if (this.platformOptions.eventHandlersOnly) {
            return undefined;
        }
        return this.#runPipeline();
    }

    /**
     * Обычный конвейер обработки: шаг → команда → интент/fallback.
     *
     * Единственная реализация последовательности — вызывается из {@link run},
     * и из `#runEventHandlers`, когда событийный обработчик отказался от
     * события (`false`).
     *
     * @returns Промис, если какая-то из веток асинхронная, иначе void
     */
    #runPipeline(): void | Promise<void> {
        const stepResult = this.#stepResolver();
        if (stepResult !== null) {
            return stepResult;
        }
        return this.#runCommandOrIntent();
    }

    /**
     * Часть конвейера после шагов: команда → интент/fallback.
     *
     * Вызывается из {@link #runPipeline} и из `#stepResolver`, когда
     * асинхронный шаг вернул `false` (шаг не применим).
     *
     * @returns Промис, если какая-то из веток асинхронная, иначе void
     */
    #runCommandOrIntent(): void | Promise<void> {
        const commandResult = this._getCommand();
        if (isPromise(commandResult)) {
            return commandResult.then((result) => {
                if (result === null) {
                    return this.#runOldIntentCommandOrFallback();
                }
            });
        }
        if (commandResult !== null) {
            return commandResult;
        }
        return this.#runOldIntentCommandOrFallback();
    }

    /**
     * Переход по `thisIntentName` на команду (так генератор flow связывает
     * блоки с command-узлами) или обычная обработка интентов и fallback.
     *
     * Команда по `oldIntentName` выполняется, только если текущая реплика не
     * совпала ни с одной командой по слотам: явный ввод пользователя важнее
     * сохранённой цели перехода и не ломает приложения, хранившие в
     * `thisIntentName` имена команд как обычные метки.
     * @returns Результат обработки команды/интента/fallback
     */
    #runOldIntentCommandOrFallback(): void | Promise<void> {
        const oldIntentName = this.oldIntentName;
        if (
            oldIntentName &&
            oldIntentName !== DEFAULT_FALLBACK_COMMAND &&
            !this.appContext.steps.has(oldIntentName)
        ) {
            const command = this.appContext.commands.get(oldIntentName);
            if (command) {
                return this.#commandCb(oldIntentName, command, this.#getStartMetric());
            }
        }
        return this.#runIntentOrFallback();
    }

    /**
     * Выполняет событийные обработчики, зарегистрированные через `bot.addEvent`.
     *
     * Вызывается первым в {@link run} — до шагов и команд: событие «фото»
     * не должно проходить через матчинг текстовых слотов. Обработчик может:
     * - заполнить ответ (`ctx.text = ...`) — обработка на этом завершается;
     * - вернуть `false` — «событие не моё», перебор продолжится следующим
     *   обработчиком, а после исчерпания — обычный конвейер
     *   (шаг → команда → интент → fallback).
     *
     * Обработчики одного события выполняются по порядку до первого, который
     * не отказался (`false`); отказавшийся синхронно или асинхронно обработчик
     * передаёт право следующему — поведение одинаково для обоих.
     *
     * @returns `null`, если событие не перехвачено (конвейер продолжается),
     *   иначе — промис/результат завершённой обработки
     */
    #eventResolver(): void | null | Promise<void> {
        const command = this.appContext.command;
        // Быстрый выход по предвычисленному флагу: у приложений без addEvent
        // событийный слой стоит ровно одно чтение булева поля.
        if (!command.hasEvents) {
            return null;
        }
        const events = command.events;
        const handlers = events.get(this.eventType);
        if (!handlers || handlers.length === 0) {
            return null;
        }
        return this.#runEventHandlers([...handlers], 0);
    }

    /**
     * Рекурсивно прогоняет цепочку обработчиков события начиная с индекса `from`.
     *
     * Каждый обработчик: `false` — переход к следующему; строка/void — событие
     * перехвачено, обработка завершается (`action(eventType)`). Ошибка любого
     * обработчика превращается в текст ошибки и тоже завершает обработку.
     *
     * @param handlers Обработчики события (по порядку регистрации)
     * @param from Индекс обработчика, с которого продолжаем (для async-отказа)
     * @returns `null`, если все обработчики отказались; иначе результат обработки
     */
    #runEventHandlers(handlers: IEventParam['cb'][], from: number): void | null | Promise<void> {
        for (let i = from; i < handlers.length; i++) {
            const handler = handlers[i];
            if (!handler) {
                continue;
            }
            let res: void | false | string | Promise<void | false | string>;
            try {
                res = handler(this);
            } catch (error) {
                this.#recordHandlerError(error);
                this.appContext.logError(
                    `BotController: Произошла ошибка во время обработки события "${this.eventType}". Текст ошибки: "${error}"`,
                    {
                        error,
                    },
                );
                this.text = 'Не удалось обработать запрос. Попробуйте ещё раз.';
                return;
            }
            if (isPromise(res)) {
                return res.then(
                    (result: void | string | false) => {
                        if (result === false) {
                            // Асинхронный обработчик отказался от события —
                            // продолжаем перебор со следующего обработчика.
                            // Все отказались — конвейер продолжится штатно
                            // (это значение читает #eventResolver → run()).
                            const rest = this.#runEventHandlers(handlers, i + 1);
                            if (rest === null) {
                                return this.#continueAfterEvents();
                            }
                            return rest;
                        }
                        if (typeof result === 'string') {
                            this.text = result;
                        }
                        return this._actionMetric(this.eventType, false, false);
                    },
                    (error: unknown) => {
                        this.#recordHandlerError(error);
                        this.appContext.logError(
                            `BotController: Произошла ошибка во время обработки события "${this.eventType}". Текст ошибки: "${error}"`,
                            {
                                error,
                            },
                        );
                        this.text = 'Не удалось обработать запрос. Попробуйте ещё раз.';
                    },
                );
            }
            if (res === false) {
                // Обработчик отказался от события — пробуем следующие.
                continue;
            }
            if (typeof res === 'string') {
                this.text = res;
            }
            return this._actionMetric(this.eventType, false, false);
        }
        // Все обработчики отказались — событие не перехвачено.
        return null;
    }
}
