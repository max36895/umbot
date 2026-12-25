import { IModelRes, IModelRules } from './interface';

import { IModelState, Model } from './db/Model';
import { IDbResult, AppContext } from '../core';
import { TKey } from './db';

const RULES: IModelRules[] = [
    {
        name: ['userId'],
        type: 'string',
        max: 250,
    },
    {
        name: ['meta', 'data'],
        type: 'text',
    },
    {
        name: ['platform'],
        type: 'string',
    },
];

const ATTRS_LABEL = {
    userId: 'ID',
    meta: 'User meta data',
    data: 'User Data',
    platform: 'Platform Name',
};

/**
 * Тип для метаданных
 */
export type TMetaType = Record<string, unknown> | string | null | undefined;
/**
 * Тип для возвращаемых данных
 */
export type TDataType = string | Record<string, unknown> | null | undefined;

/**
 * Интерфейс для внутреннего состояния модели пользовательских данных.
 * Определяет структуру данных для хранения информации о пользователях в базе данных.
 */
export interface IUserDataModelState extends IModelState {
    /**
     * Ключ хранения `userData` в таблице.
     * В личном диалоге совпадает с `userId`; в группе или треде — ключ разговорной
     * сессии `userId_chatId[_threadId]` (см. `Bot.#getSessionKey`). Поле называется
     * `userId`, хотя хранит ключ разговора.
     * @example "123456789" для личного диалога Telegram, "123456789_2" для группы
     */
    userId: string | number | null;
    /**
     * Метаданные пользователя в JSON.
     * Содержит дополнительную информацию о пользователе, такую как статистика использования,
     * настройки, временные метки и т.д.
     * @example { "lastVisit": "2024-03-20T12:00:00Z", "usageCount": 42 }
     */
    meta: TMetaType;
    /**
     * Пользовательские данные в JSON.
     * Содержит основное состояние пользователя, например, прогресс в игре,
     * сохраненные настройки, историю действий и т.д.
     * @example { "progress": 75, "settings": { "notifications": true } }
     */
    data: TDataType;
    /**
     * Тип платформы.
     * Определяет, на какой платформе зарегистрирован пользователь.
     */
    platform: string;
}

/**
 * Модель для работы с данными пользователя: один интерфейс для всех платформ.
 *
 * В личном диалоге запись соответствует пользователю; в группе или треде — разговору
 * (`userId_chatId[_threadId]`), поэтому один пользователь может иметь несколько записей.
 *
 * - Сохранение состояния пользователя между сессиями
 * - Хранение метаданных (например, статистика использования)
 * - Поддержка как файлового хранилища, так и БД
 * - Автоматическая сериализация/десериализация данных
 *
 * @example
 * Сохранение прогресса пользователя (через addCommand — колбэк фреймворк ожидает):
 * ```ts
 * import { Bot, UsersData } from 'umbot';
 *
 * const bot = new Bot();
 * interface IGameProgress {
 *     progress?: number;
 * }
 *
 * bot.addCommand('progress', ['прогресс'], async (_text, ctx) => {
 *     // Загрузка данных пользователя
 *     const userData = new UsersData(ctx.appContext);
 *     // Это запись уровня пользователя (профиль, общий прогресс).
 *     // Данные разговора ядро хранит отдельно — в ctx.userData по conversationKey.
 *     userData.userId = ctx.userId;
 *
 *     if (await userData.getOne()) {
 *         // data может быть string | Record<string,unknown> | null — сужаем тип
 *         const data = userData.data as IGameProgress | null;
 *         const progress = data?.progress ?? 0;
 *         ctx.text = `Ваш текущий прогресс: ${progress}%`;
 *     } else {
 *         userData.data = { progress: 0 };
 *         userData.meta = { firstVisit: new Date().toISOString() };
 *         await userData.save();
 *         ctx.text = 'Добро пожаловать в игру!';
 *     }
 * });
 * ```
 *
 * @example
 * Работа с разными платформами:
 * ```ts
 * import { UsersData, type AppContext } from 'umbot';
 * import { T_ALISA, T_TELEGRAM } from 'umbot/plugins';
 *
 * declare const appContext: AppContext;
 * const userData = new UsersData(appContext);
 *
 * // Для Алисы
 * userData.platform = T_ALISA;
 *
 * // Для Telegram
 * userData.platform = T_TELEGRAM;
 * ```
 *
 * @group Хранение данных
 */
export class UsersData extends Model<IUserDataModelState> {
    /**
     * Название таблицы для хранения данных пользователей.
     * @readonly
     */
    public static readonly TABLE_NAME = 'UsersData';

    #turnMeta: Record<string, unknown> | undefined;

    /**
     * Создает экземпляр модели пользовательских данных.
     * Предоставляет унифицированный интерфейс для хранения данных пользователя.
     *
     * @param {AppContext} appContext - Контекст приложения
     *
     * @example
     * ```ts
     * const userData = new UsersData(appContext);
     * userData.userId = 'user123';
     * userData.platform = 'telegram';
     * ```
     */
    public constructor(appContext: AppContext) {
        super(appContext);
        this.state = {
            userId: null,
            meta: null,
            data: null,
            platform: 'unknown',
        };
    }

    /**
     * Первичный ключ таблицы — userId.
     */
    protected getId(): TKey {
        return 'userId';
    }

    /**
     * userId уникален только в пределах платформы: пользователь Telegram 42
     * и пользователь VK 42 — разные люди, поэтому платформа входит в ключ записи.
     * @returns Поле платформы как часть ключа записи
     */
    protected getUniqueKeys(): string[] {
        return ['platform'];
    }

    /**
     * Уникальный идентификатор пользователя.
     * Может быть строкой или числом в зависимости от платформы.
     * @example "123456789" для Telegram (строка), 123456789 для VK (число)
     */
    get userId(): string | number | null | undefined {
        return this.state.userId;
    }

    /**
     * Устанавливает уникальный идентификатор пользователя.
     * @param {string | number | null} userId - Идентификатор пользователя
     */
    set userId(userId: string | number | null) {
        this.state.userId = userId;
    }

    /**
     * Метаданные пользователя.
     * Может содержать любые дополнительные данные о пользователе, такие как:
     * - Статистика использования
     * - Временные метки
     * - Настройки пользователя
     * - Дополнительная информация
     * @remarks При сохранении в БД автоматически преобразуется в JSON строку
     */
    get meta(): TMetaType {
        return this.state.meta;
    }

    /**
     * Устанавливает метаданные пользователя.
     * @param {TMetaType} meta - Метаданные пользователя
     */
    set meta(meta: TMetaType) {
        this.state.meta = meta;
    }

    /**
     * Основные данные пользователя.
     * Содержит основное состояние пользователя, например:
     * - Прогресс в игре
     * - Сохраненные настройки
     * - История действий
     * - Другие пользовательские данные
     * @remarks При сохранении в БД автоматически преобразуется в JSON строку
     */
    get data(): TDataType {
        return this.state.data;
    }

    /**
     * Устанавливает основные данные пользователя.
     * @param {TDataType} data - Основные данные пользователя
     */
    set data(data: TDataType) {
        this.state.data = data;
    }

    /**
     * Тип платформы пользователя.
     * Определяет платформу, с которой работает пользователь.
     */
    set platform(platform: string) {
        this.state.platform = platform;
    }

    /**
     * Тип платформы пользователя.
     * Определяет платформу, с которой работает пользователь.
     */
    get platform(): string {
        return this.state.platform as string;
    }

    /**
     * Возвращает название таблицы/файла для хранения данных.
     *
     * @returns {string} Название таблицы для хранения данных пользователей
     */
    public tableName(): string {
        return UsersData.TABLE_NAME;
    }

    /**
     * Определяет правила валидации полей модели.
     *
     * @returns {IModelRules[]} Массив правил валидации
     */
    public rules(): IModelRules[] {
        return RULES;
    }

    /**
     * Возвращает описания атрибутов модели.
     * Используется для отображения понятных названий полей.
     *
     * @returns {IUserDataModelState} Описания атрибутов
     */
    public attributeLabels(): IUserDataModelState {
        return ATTRS_LABEL;
    }

    /**
     * Ищет одну запись по составному ключу `userId + platform`: `platform`
     * входит в уникальные ключи модели, `meta` в поиске не участвует.
     * Задайте `platform` до вызова — иначе используется значение `'unknown'`.
     *
     * @returns {Promise<boolean>} true, если запись найдена
     *
     * @example
     * ```ts
     * import { UsersData, type AppContext } from 'umbot';
     * import { T_TELEGRAM } from 'umbot/plugins';
     *
     * declare const appContext: AppContext;
     * const userData = new UsersData(appContext);
     * userData.userId = 'user123';
     * userData.platform = T_TELEGRAM;
     * if (await userData.getOne()) {
     *   // data может быть string | Record<string,unknown> | null | undefined:
     *   // сужаем тип перед чтением полей
     *   const progress = (userData.data as Record<string, unknown>)?.progress;
     *   console.log('Пользователь найден, прогресс:', progress);
     * } else {
     *   console.log('Пользователь не найден');
     * }
     * ```
     */
    public async getOne(): Promise<boolean> {
        const query: IModelRes = await this.selectOne();
        if (query && query.status && this._appContext.database.adapter) {
            this.init(this._appContext.database.adapter.getValue(query));
            return true;
        }
        return false;
    }

    #stringifyState(obj: Record<string, unknown>): string {
        const path: object[] = [];
        const json = JSON.stringify(obj, function (this: object, _key: string, value: unknown) {
            if (typeof value === 'bigint') {
                return `${value}n`;
            }
            if (typeof value === 'object' && value !== null) {
                while (path.length && path[path.length - 1] !== this) {
                    path.pop();
                }
                if (path.includes(value)) {
                    return '[Circular]';
                }
                path.push(value);
            }
            return value;
        });
        if (json === undefined) {
            throw new TypeError('Не удалось сериализовать состояние пользователя в JSON.');
        }
        return json;
    }

    /**
     * Валидирует значения перед сохранением.
     * Преобразует объекты meta и data в JSON при сохранении в БД.
     *
     * Циклические ссылки заменяются на '[Circular]', значения bigint — на строки с суффиксом `n`.
     * @throws Ошибка сериализации прерывает запись, сохраняя прежние данные в БД.
     *
     * @example
     * ```ts
     * userData.meta = { lastVisit: new Date() };
     * userData.data = { progress: 75 };
     * userData.validate(); // meta и data будут преобразованы в JSON
     * ```
     */
    public validate(): void {
        const meta = this.meta;
        const data = this.data;
        if (meta && typeof meta !== 'string') {
            // Только закрытая модель запроса хранит результат JSON.parse без доступа из приложения.
            const plain =
                meta === this.#turnMeta &&
                !('toJSON' in Object.prototype) &&
                !('toJSON' in Array.prototype);
            this.meta = plain ? JSON.stringify(meta) : this.#stringifyState(meta);
            this.#turnMeta = undefined;
        }
        this.data = data && typeof data !== 'string' ? this.#stringifyState(data) : data;
        super.validate();
    }

    /**
     * Инициализирует модель данными.
     * Преобразует JSON строки meta и data в объекты при загрузке из БД.
     *
     * @param data - Данные для инициализации
     * @remarks
     * - При парсинге data, ошибки игнорируются для обеспечения обратной совместимости
     * - meta парсится только если это JSON-строка, начинающаяся с "{" или "[";
     *   data парсируется всегда, когда это строка (без проверки первого символа)
     *
     * @example
     * ```ts
     * const userData = new UsersData(appContext);
     * userData.init({
     *   userId: 'user123',
     *   meta: '{"lastVisit":"2024-03-20T12:00:00Z"}',
     *   data: '{"progress":75}',
     *   platform: T_TELEGRAM
     * });
     * // init() распарсила JSON-строки meta и data в объекты
     * console.log((userData.meta as { lastVisit?: string }).lastVisit); // строка '2024-03-20T12:00:00Z' (JSON.parse не создаёт Date)
     * console.log((userData.data as { progress?: number }).progress); // 75
     * ```
     */
    public init(data: IDbResult[] | IDbResult | null): void {
        this.#init(data, false);
    }

    /** @internal В запросе Bot наружу передаётся только data. Сохранённое meta остаётся в модели. */
    initForTurn(data: IDbResult | null): void {
        this.#init(data, true);
    }

    #init(data: IDbResult[] | IDbResult | null, forTurn: boolean): void {
        super.init(data);
        this.#turnMeta = undefined;
        if (typeof this.meta === 'string') {
            const rawMeta = this.meta;
            if (rawMeta.startsWith('{') || rawMeta.startsWith('[')) {
                try {
                    const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
                    this.meta = parsed;
                    if (forTurn) {
                        this.#turnMeta = parsed;
                    }
                } catch {
                    this._appContext?.logError(
                        `UserData:init() Ошибка при парсинге meta. Возможно данные повреждены.`,
                        {
                            // Сырые meta/data не попадают в лог: там могут быть
                            // персональные данные и произвольно большой объём.
                            metaLength: rawMeta.length,
                        },
                    );
                }
            }
        }
        if (typeof this.data === 'string') {
            const rawData = this.data;
            try {
                this.data = JSON.parse(rawData);
            } catch {
                this._appContext?.logError(
                    `UserData:init() Произошла ошибка при обработке данных. Скорей всего данные повреждены.`,
                    {
                        dataLength: rawData.length,
                    },
                );
            }
        }
    }
}
