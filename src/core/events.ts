/**
 * Универсальный событийный слой фреймворка.
 *
 * Адаптеры платформ приводят свои типы апдейтов к единому перечню `TEventType`
 * и записывают его в `controller.eventType`. Обработчики, зарегистрированные через
 * `bot.addEvent(...)`, вызываются до поиска шагов и команд — декларативный
 * роутинг по типу события без привязки к одной платформе.
 *
 * Ядро НЕ знает, какие события поддерживает конкретная платформа: адаптер
 * объявляет их сам через `supportedEvents` (см. `BasePlatformAdapter`), поэтому
 * кастомные платформы, подключённые через `BasePlatformAdapter`,
 * автоматически участвуют в валидации и работают со событийным слоем наравне
 * со встроенными.
 *
 * Перечень событий ОТКРЫТ для расширения: сторонний пакет адаптера добавляет
 * свои события декларацией модуля, не трогая ядро, — после этого `bot.addEvent`,
 * `controller.eventType` и `supportedEvents` типизируются и ими. Стандартный
 * переносимый перечень (`TStandardEventType`) остаётся фиксированным: код с
 * исчерпывающими проверками стандартных событий не ломается при расширении `TEventType`.
 *
 * Событие «message» — обычный текстовый ввод — является значением по умолчанию:
 * если адаптер не выставил `eventType`, контроллер получает `'message'`.
 * Обработчик на `'message'` вызывается для всех текстовых запросов на любой
 * платформе: фильтрации обработчиков по `supportedEvents` при обработке запроса
 * нет — `supportedEvents` используется только для предупреждения при
 * регистрации обработчика в `bot.addEvent(...)`.
 */

/**
 * Стандартный переносимый перечень событий: общий знаменатель для встроенных
 * платформ. Адаптер выставляет только те значения, которые физически возможны
 * на его платформе (см. `supportedEvents`). Кастомная платформа может
 * использовать любое значение отсюда при наследовании `BasePlatformAdapter`.
 *
 * Коду, которому нужна исчерпывающая проверка (switch без default, never-assert),
 * следует сверяться именно с этим типом: `TEventType` расширяется сторонними
 * пакетами и шире стандартного перечня.
 */
export type TStandardEventType =
    /**
     * Текстовое сообщение пользователя (в том числе голосовой ввод, распознанный платформой).
     */
    | 'message'
    /**
     * Сообщение с фотографией.
     */
    | 'photo'
    /**
     * Сообщение с аудио/голосовым сообщением.
     */
    | 'voice'
    /**
     * Сообщение с видео.
     */
    | 'video'
    /**
     * Сообщение с файлом/документом.
     */
    | 'document'
    /**
     * Сообщение с геолокацией.
     */
    | 'location'
    /**
     * Сообщение с контактом.
     */
    | 'contact'
    /**
     * Сообщение со стикером.
     */
    | 'sticker'
    /**
     * Нажатие inline/callback-кнопки (payload кнопки).
     */
    | 'callback'
    /**
     * Inline-запрос (пользователь печатает «@бот …» в поле ввода).
     */
    | 'inline'
    /**
     * Отредактированное сообщение пользователя.
     */
    | 'message_edited'
    /**
     * Сообщение/пост в канале.
     */
    | 'channel_post'
    /**
     * Начало работы с ботом/навыком. Что считается началом, решает адаптер:
     * первый вход, запуск приложения или переход по ссылке. Параметр запуска,
     * если платформа его передаёт, — в `controller.payload`.
     */
    | 'start'
    /**
     * Подписка пользователя на бота.
     */
    | 'subscribed'
    /**
     * Отписка пользователя от бота.
     */
    | 'unsubscribed'
    /**
     * Завершение привязки аккаунта (Яндекс.Диалоги account_linking).
     */
    | 'auth'
    /**
     * Результат оценки приложения.
     */
    | 'rating';

/**
 * Реестр универсальных событий: источник типа `TEventType`. Открыт для
 * расширения через декларацию модуля — сторонний пакет адаптера добавляет
 * свои события без правки ядра, и они становятся полноценными участниками
 * событийного слоя (`bot.addEvent`, `controller.eventType`, `supportedEvents`):
 *
 * ```ts
 * // В пакете адаптера (например, umbot-wechat-adapter):
 * import type { IEventTypeRegistry } from 'umbot';
 *
 * declare module 'umbot' {
 *     interface IEventTypeRegistry {
 *         // Пользователь отреагировал на сообщение (emoji-реакция)
 *         'wechat.reaction': { emoji: string };
 *     }
 * }
 * ```
 *
 * Реестр задаёт имена событий; значение — тип payload. У стандартных событий
 * payload равен `unknown`: его формат зависит от платформы, а данные обработчик
 * читает из полей контроллера. Смысл стандартных имён описан в
 * {@link TStandardEventType} — отдельные комментарии здесь дублировали бы его.
 */
export interface IEventTypeRegistry {
    message: unknown;
    photo: unknown;
    voice: unknown;
    video: unknown;
    document: unknown;
    location: unknown;
    contact: unknown;
    sticker: unknown;
    callback: unknown;
    inline: unknown;
    message_edited: unknown;
    channel_post: unknown;
    start: unknown;
    subscribed: unknown;
    unsubscribed: unknown;
    auth: unknown;
    rating: unknown;
}

/**
 * Универсальные типы событий: стандартный переносимый перечень
 * (`TStandardEventType`) плюс события, добавленные сторонними пакетами
 * адаптеров через {@link IEventTypeRegistry}.
 */
export type TEventType = keyof IEventTypeRegistry & string;

/** Проверяет при сборке, что реестр содержит все стандартные события. */
const STANDARD_EVENTS_IN_REGISTRY: TStandardEventType extends TEventType ? true : never = true;
void STANDARD_EVENTS_IN_REGISTRY;

/**
 * Все допустимые стандартные события (для валидации имён).
 */
export const ALL_EVENT_TYPES: readonly TStandardEventType[] = [
    'message',
    'photo',
    'voice',
    'video',
    'document',
    'location',
    'contact',
    'sticker',
    'callback',
    'inline',
    'message_edited',
    'channel_post',
    'start',
    'subscribed',
    'unsubscribed',
    'auth',
    'rating',
];

/**
 * Проверяет, что строка — стандартное переносимое событие. События сторонних
 * адаптеров ядро по имени не знает — для них валидация живёт в
 * `supportedEvents` подключённых адаптеров (см. `Bot.addEvent`).
 * @param event Проверяемое значение
 * @returns true, если имя события известно фреймворку
 */
export function isEventType(event: string): event is TStandardEventType {
    return (ALL_EVENT_TYPES as readonly string[]).includes(event);
}
