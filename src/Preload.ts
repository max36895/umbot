/**
 * Модуль для предварительной загрузки медиаресурсов (изображений, звуков) на серверы платформ.
 *
 * Позволяет заранее получить и закэшировать токены медиафайлов, чтобы при ответе пользователю
 * не тратить время на загрузку. Особенно полезно для платформ с жёсткими тайм-аутами
 * (Алиса, Маруся, Сбер SmartApp), где платформы ждут ответ 4,5–7 секунд, а внутренний порог ошибки umbot — 3,9 секунды (предупреждение — после 2,5 с обработки).
 *
 * **Важно:** Для Telegram токен можно получить только отправив файл конкретному пользователю.
 * Используйте опцию `telegramUseId` в методах `loadImages` / `loadSounds`.
 *
 * @packageDocumentation
 * @module preload
 */
import { ImageTokens, SoundTokens } from './models';
import { AppContext, ITokenPlatform, TAppType } from './core';
import {
    MarusiaRequest,
    YandexImageRequest,
    YandexSoundRequest,
    T_ALISA,
    T_MARUSIA,
    T_VK,
    T_MAX_APP,
    T_TELEGRAM,
    T_VIBER,
    AlisaCard,
    MarusiaCard,
    VkCard,
    TelegramCard,
    MaxCard,
    AlisaSound,
    MarusiaSound,
    TelegramSound,
    VkSound,
} from './plugins';
import { BaseBotController, BotController } from './controller';

interface IImageMap {
    [T_ALISA]: typeof AlisaCard;
    [T_MARUSIA]: typeof MarusiaCard;
    [T_VK]: typeof VkCard;
    [T_MAX_APP]: typeof MaxCard;
    [T_TELEGRAM]: typeof TelegramCard;
}

const IMAGE_MAP: IImageMap = {
    [T_ALISA]: AlisaCard,
    [T_MARUSIA]: MarusiaCard,
    [T_VK]: VkCard,
    [T_MAX_APP]: MaxCard,
    [T_TELEGRAM]: TelegramCard,
};

interface ISoundMap {
    [T_ALISA]: typeof AlisaSound;
    [T_MARUSIA]: typeof MarusiaSound;
    [T_VK]: typeof VkSound;
    [T_TELEGRAM]: typeof TelegramSound;
}

const SOUND_MAP: ISoundMap = {
    [T_ALISA]: AlisaSound,
    [T_MARUSIA]: MarusiaSound,
    [T_VK]: VkSound,
    [T_TELEGRAM]: TelegramSound,
};

interface IPlatformMap {
    [T_ALISA]: 'alisa';
    [T_MARUSIA]: 'marusia';
    [T_VK]: 'vk';
    [T_TELEGRAM]: 'telegram';
    [T_VIBER]: 'viber';
    [T_MAX_APP]: 'max_app';
}

const PLATFORMS: IPlatformMap = {
    [T_ALISA]: 'alisa',
    [T_MARUSIA]: 'marusia',
    [T_VK]: 'vk',
    [T_TELEGRAM]: 'telegram',
    [T_VIBER]: 'viber',
    [T_MAX_APP]: 'max_app',
};

/**
 * Дополнительные опции для предзагрузчика
 */
export interface IOptions {
    /**
     * Пользователь Telegram, которому будет отправлен медиафайл для получения токена
     */
    telegramUseId?: string | number;
    /**
     * Идентификатор навыка Алисы (skill_id из консоли Яндекс.Диалогов).
     *
     * API загрузки и удаления ресурсов Алисы адресуется по навыку. Во время
     * обработки запроса skill_id приходит в payload, а вне запроса (предзагрузка
     * при старте) взять его неоткуда — без этой опции Алиса пропускается
     * с предупреждением.
     *
     * @example
     * ```ts
     * preload.loadImages(['./img.png'], [T_ALISA], { alisaSkillId: 'xxxx-xxxx' });
     * ```
     */
    alisaSkillId?: string;
}

/**
 * Класс для предварительной загрузки медиаресурсов (изображений, звуков) платформ.
 *
 * Загружает файлы на серверы платформ и кэширует их токены *до* обработки пользовательских запросов,
 * сокращая время ответа при первичной отправке медиафайлов.
 *
 * @example
 * // В точке входа приложения (например, index.ts)
 * import { Preload } from 'umbot/preload';
 * import { T_ALISA, T_VK, T_MARUSIA } from 'umbot/plugins';
 *
 * // Предположим, appContext уже инициализирован
 * const preload = new Preload(appContext);
 *
 * // Загрузить изображения для Алисы и ВК
 * // Для Алисы нужен skill_id навыка — API ресурсов адресуется по навыку
 * const imagePromises = preload.loadImages(['/path/to/img1.jpg', '/path/to/img2.png'], [T_ALISA, T_VK], {
 *     alisaSkillId: 'ваш-skill-id',
 * });
 * // Загрузить звуки только для Маруси
 * const soundPromises = preload.loadSounds(['/path/to/sound1.mp3'], [T_MARUSIA]);
 *
 * // Дождаться завершения (все операции уже запущены и выполняются параллельно)
 * try {
 *   await Promise.all(imagePromises);
 *   console.log('Изображения предзагружены');
 *   await Promise.all(soundPromises);
 *   console.log('Звуки предзагружены');
 * } catch (error) {
 *   console.error('Ошибка при предзагрузке:', error);
 * }
 *
 * // Теперь приложение готово к работе, и первые вызовы с медиа будут быстрыми
 * // (запуск бота выполняется вашим кодом, например bot.start('localhost', 3000))
 */
export class Preload {
    private _appContext: AppContext | undefined;

    /**
     * Создает экземпляр класса Preload.
     *
     * @param {AppContext} [appContext] - Контекст приложения, необходимый для доступа к БД и конфигурации.
     *                                   Может быть установлен позже через `setAppContext`.
     */
    constructor(appContext?: AppContext) {
        this.setAppContext(appContext);
    }

    /**
     * Устанавливает контекст приложения.
     *
     * @param {AppContext} [appContext] - Контекст приложения.
     */
    public setAppContext(appContext?: AppContext): void {
        this._appContext = appContext;
    }

    /**
     * Возвращает список платформ, для которых в конфигурации `AppContext` указаны токены.
     * Если передан массив `platforms`, результат фильтруется по этому списку.
     *
     * @param {TAppType[]} [platforms] - Массив типов платформ для фильтрации.
     * @returns {TAppType[]} Массив доступных платформ.
     */
    protected _getPlatforms(platforms?: TAppType[]): TAppType[] {
        const result: TAppType[] = [];
        if (this._appContext) {
            const platformParams = this._appContext.appConfig.tokens;
            // Проверяем наличие токенов для каждой платформы
            Object.keys(PLATFORMS).forEach((key) => {
                if (
                    platformParams[PLATFORMS[key as keyof IPlatformMap] as keyof ITokenPlatform]
                        ?.token
                ) {
                    if (!platforms || platforms.includes(key)) {
                        result.push(key);
                    }
                }
            });
        }
        return result;
    }

    /**
     * Возвращает внутренний тип изображения, используемый в `ImageTokens`, для указанной платформы.
     *
     * @param {TAppType} platform - Тип платформы.
     * @returns {string | undefined} Тип изображения для `ImageTokens` или `undefined` для Viber/SmartApp
     *                              (не требуют предзагрузки); для Telegram предзагрузка требует
     *                              отправки файла пользователю (см. `telegramUseId`).
     */
    protected _getImageType(platform: TAppType): string | undefined {
        switch (platform) {
            case T_ALISA:
                return T_ALISA;
            case T_MARUSIA:
                return T_MARUSIA;
            case T_VK:
                return T_VK;
            case T_MAX_APP:
                return T_MAX_APP;
            case T_TELEGRAM:
                return T_TELEGRAM;
        }
        return undefined;
    }

    /**
     * Возвращает внутренний тип звука, используемый в `SoundTokens`, для указанной платформы.
     *
     * @param {TAppType} platform - Тип платформы.
     * @returns {string | undefined} Тип звука для `SoundTokens` или `undefined`, если платформа не поддерживается.
     *                               Для Telegram предзагрузка требует отправки файла пользователю (см. `telegramUseId`).
     */
    protected _getSoundType(platform: TAppType): string | undefined {
        switch (platform) {
            case T_ALISA:
                return T_ALISA;
            case T_MARUSIA:
                return T_MARUSIA;
            case T_VK:
                return T_VK;
            case T_TELEGRAM:
                return T_TELEGRAM;
        }
        return undefined;
    }

    /**
     * Создаёт отдельный контроллер на операцию загрузки.
     * Общий экземпляр перетирал бы userId/appId при параллельных загрузках
     * разных платформ (например, Telegram userId попадал в VK peer_id).
     * @param platform Платформа операции
     * @param alisaSkillId skill_id Алисы
     * @param telegramUseId Пользователь Telegram для отправки файла
     * @returns Контроллер с собственными platformOptions
     */
    private _createUploadController(
        platform: TAppType,
        alisaSkillId: string | null,
        telegramUseId?: string | number,
    ): BotController {
        const controller = new BaseBotController(this._appContext as AppContext);
        if (platform === T_ALISA && alisaSkillId) {
            controller.platformOptions.appId = alisaSkillId;
        }
        if (platform === T_TELEGRAM && telegramUseId !== undefined) {
            controller.userId = telegramUseId;
        }
        return controller;
    }

    /**
     * Проверяет, можно ли работать с ресурсами Алисы, и возвращает её skill_id.
     *
     * @param opts Опции предзагрузки
     * @returns skill_id навыка либо `null`, если он не передан (с предупреждением)
     */
    protected _prepareAlisa(opts?: IOptions): string | null {
        const skillId = opts?.alisaSkillId || null;
        if (!skillId) {
            this._appContext?.logWarn(
                'Preload: для Алисы не передан alisaSkillId — API ресурсов Алисы адресуется по навыку, ' +
                    'поэтому Алиса пропущена. Передайте { alisaSkillId } в опциях.',
            );
            return null;
        }
        return skillId;
    }

    /**
     * Убирает Алису из списка платформ, если для неё не передан skill_id.
     *
     * @param platforms Отфильтрованные платформы
     * @param opts Опции предзагрузки
     * @returns Платформы для обработки и skill_id Алисы (если есть)
     */
    protected _filterAlisa(
        platforms: TAppType[],
        opts?: IOptions,
    ): { platforms: TAppType[]; alisaSkillId: string | null } {
        if (!platforms.includes(T_ALISA)) {
            return { platforms, alisaSkillId: null };
        }
        const alisaSkillId = this._prepareAlisa(opts);
        return {
            platforms: alisaSkillId ? platforms : platforms.filter((p) => p !== T_ALISA),
            alisaSkillId,
        };
    }

    /**
     * Подготавливает промисы для удаления изображений с серверов платформ и из базы данных.
     *
     * Метод сразу запускает операции удаления и возвращает массив уже выполняющихся промисов;
     * вызовите `Promise.all()` или `Promise.allSettled()`, чтобы дождаться завершения и обработать ошибки.
     *
     * @param {string[]} images - Массив путей к файлам изображений для удаления.
     * @param {TAppType[]} [platforms] - Массив типов платформ для фильтрации. Если не указан, обрабатываются все доступные.
     * @param opts - Дополнительные опции. Для Алисы обязателен `alisaSkillId` — без него Алиса пропускается.
     * @returns {Promise<boolean>[]} Массив промисов. Промис разрешается `true`, если процедура завершилась
     *                              без исключения (включая случай, когда записи нет), и `false` при ошибке.
     *                              Для платформ, не поддерживающих удаление (поддерживают только Алиса и Маруся),
     *                              промис в массив не создаётся.
     *
     * @example
     * ```ts
     * import { T_ALISA } from 'umbot/plugins';
     *
     * // Промисы уже запущены — дождаться завершения
     * await Promise.all(
     *     preload.removeImages(['./media/old.png'], [T_ALISA], { alisaSkillId: 'xxxx-xxxx' }),
     * );
     * ```
     */
    public removeImages(
        images: string[],
        platforms?: TAppType[],
        opts?: IOptions,
    ): Promise<boolean>[] {
        const { platforms: allowedPlatforms, alisaSkillId } = this._filterAlisa(
            this._getPlatforms(platforms),
            opts,
        );
        // Удаление реализовано только для голосовых платформ с API ресурсов.
        const deletionPlatforms = allowedPlatforms.filter(
            (platform) => platform === T_ALISA || platform === T_MARUSIA,
        );
        const promises: Promise<boolean>[] = [];
        if (deletionPlatforms.length && this._appContext) {
            images.forEach((image) => {
                deletionPlatforms.forEach((platform) => {
                    const type = this._getImageType(platform);
                    if (type !== undefined) {
                        const removePromise = (async (): Promise<boolean> => {
                            try {
                                // Своя модель на каждый промис: операции идут
                                // параллельно, и общий экземпляр перетирал бы
                                // imageToken соседних удалений. whereOne (а не
                                // where) заполняет модель найденной записью, а
                                // поле платформы в модели называется `platform`.
                                const imageTokensModel = new ImageTokens(
                                    this._appContext as AppContext,
                                );
                                const tokenRecord = await imageTokensModel.whereOne({
                                    path: image,
                                    platform: type,
                                });
                                if (tokenRecord && imageTokensModel.imageToken) {
                                    if (platform === T_ALISA) {
                                        const apiRequest = new YandexImageRequest(
                                            null,
                                            alisaSkillId,
                                            this._appContext as AppContext,
                                        );
                                        const req = await apiRequest.deleteImage(
                                            imageTokensModel.imageToken,
                                        );
                                        if (req) {
                                            await imageTokensModel.remove();
                                        }
                                    } else {
                                        const apiRequest = new MarusiaRequest(
                                            this._appContext as AppContext,
                                        );
                                        const req = await apiRequest.marusiaDeletePicture(
                                            imageTokensModel.imageToken,
                                        );
                                        if (req) {
                                            await imageTokensModel.remove();
                                        }
                                    }
                                }
                                return true;
                            } catch (error) {
                                this._appContext?.logError(
                                    `Ошибка при удалении изображения "${image}" на платформе ${platform}:`,
                                    { error },
                                );
                                return false;
                            }
                        })();

                        promises.push(removePromise);
                    }
                });
            });
        }
        return promises;
    }

    /**
     * Подготавливает промисы для удаления звуков с серверов платформ и из базы данных.
     *
     * Метод сразу запускает операции удаления и возвращает массив уже выполняющихся промисов;
     * вызовите `Promise.all()` или `Promise.allSettled()`, чтобы дождаться завершения и обработать ошибки.
     *
     * @param {string[]} sounds - Массив путей к файлам звуков для удаления.
     * @param {TAppType[]} [platforms] - Массив типов платформ для фильтрации. Если не указан, обрабатываются все доступные.
     * @param opts - Дополнительные опции. Для Алисы обязателен `alisaSkillId` — без него Алиса пропускается.
     * @returns {Promise<boolean>[]} Массив промисов. Промис разрешается `true`, если процедура завершилась
     *                              без исключения (включая случай, когда записи нет), и `false` при ошибке.
     *                              Для платформ, не поддерживающих удаление (поддерживают только Алиса и Маруся),
     *                              промис в массив не создаётся.
     */
    public removeSounds(
        sounds: string[],
        platforms?: TAppType[],
        opts?: IOptions,
    ): Promise<boolean>[] {
        const { platforms: allowedPlatforms, alisaSkillId } = this._filterAlisa(
            this._getPlatforms(platforms),
            opts,
        );
        const deletionPlatforms = allowedPlatforms.filter(
            (platform) => platform === T_ALISA || platform === T_MARUSIA,
        );
        const promises: Promise<boolean>[] = [];
        if (deletionPlatforms.length && this._appContext) {
            sounds.forEach((sound) => {
                deletionPlatforms.forEach((platform) => {
                    const type = this._getSoundType(platform);
                    if (type !== undefined) {
                        const removePromise = (async (): Promise<boolean> => {
                            try {
                                // Аналогично removeImages, но для SoundTokens:
                                // своя модель на промис и whereOne по `platform`.
                                const soundTokensModel = new SoundTokens(
                                    this._appContext as AppContext,
                                );
                                const tokenRecord = await soundTokensModel.whereOne({
                                    path: sound,
                                    platform: type,
                                });
                                if (tokenRecord && soundTokensModel.soundToken) {
                                    if (platform === T_ALISA) {
                                        const apiRequest = new YandexSoundRequest(
                                            null,
                                            alisaSkillId,
                                            this._appContext as AppContext,
                                        );
                                        const req = await apiRequest.deleteSound(
                                            soundTokensModel.soundToken,
                                        );
                                        if (req) {
                                            await soundTokensModel.remove();
                                        }
                                    } else {
                                        const apiRequest = new MarusiaRequest(
                                            this._appContext as AppContext,
                                        );
                                        const req = await apiRequest.marusiaDeleteAudio(
                                            soundTokensModel.soundToken,
                                        );
                                        if (req) {
                                            await soundTokensModel.remove();
                                        }
                                    }
                                }
                                return true;
                            } catch (error) {
                                this._appContext?.logError(
                                    `Ошибка при удалении звука "${sound}" на платформе ${platform}:`,
                                    { error },
                                );
                                return false;
                            }
                        })();

                        promises.push(removePromise);
                    }
                });
            });
        }
        return promises;
    }

    /**
     * Подготавливает промисы для загрузки и кэширования изображений для указанных платформ.
     *
     * Метод сразу запускает операции загрузки и возвращает массив уже выполняющихся промисов;
     * вызовите `Promise.all()` или `Promise.allSettled()`, чтобы дождаться завершения и обработать ошибки.
     *
     * @param {string[]} images - Массив путей к файлам изображений для загрузки.
     * @param {TAppType[]} [platforms] - Массив типов платформ для фильтрации. Если не указан, обрабатываются все доступные.
     * @param opts - Дополнительные опции для загрузки: `telegramUseId` — в Telegram токен не получить без отправки файла пользователю, файл уйдёт указанному пользователю; `alisaSkillId` — обязателен для Алисы (без него Алиса пропускается).
     * @returns {Promise<string | null>[]} Массив промисов, каждый из которых разрешается токеном изображения
     *                                        или `null` в случае ошибки загрузки. Для неподдерживаемых платформ
     *                                        промис в массив не попадает вовсе.
     */
    public loadImages(
        images: string[],
        platforms?: TAppType[],
        opts?: IOptions,
    ): Promise<string | null>[] {
        const { platforms: allowedPlatforms, alisaSkillId } = this._filterAlisa(
            this._getPlatforms(platforms),
            opts,
        );
        const promises: Promise<string | null>[] = [];
        if (allowedPlatforms.length && this._appContext) {
            images.forEach((image) => {
                allowedPlatforms.forEach((platform) => {
                    const type = this._getImageType(platform);
                    // Проверяем, что тип определен перед установкой
                    if (type !== undefined) {
                        const controller = this._createUploadController(
                            platform,
                            alisaSkillId,
                            opts?.telegramUseId,
                        );
                        if (type === T_TELEGRAM) {
                            if (opts?.telegramUseId) {
                                promises.push(TelegramCard.getImageInDB(controller, image, ''));
                            }
                        } else {
                            // Добавляем промис в массив
                            promises.push(
                                IMAGE_MAP[type as keyof IImageMap].getImageInDB(
                                    controller,
                                    image,
                                    '',
                                ),
                            );
                        }
                    }
                });
            });
        }
        return promises;
    }

    /**
     * Подготавливает промисы для загрузки и кэширования звуков для указанных платформ.
     *
     * Метод сразу запускает операции загрузки и возвращает массив уже выполняющихся промисов;
     * вызовите `Promise.all()` или `Promise.allSettled()`, чтобы дождаться завершения и обработать ошибки.
     *
     * @param {string[]} sounds - Массив путей к файлам звуков для загрузки.
     * @param {TAppType[]} [platforms] - Массив типов платформ для фильтрации. Если не указан, обрабатываются все доступные.
     * @param opts - Дополнительные опции для загрузки: `telegramUseId` — в Telegram токен не получить без отправки файла пользователю, файл уйдёт указанному пользователю; `alisaSkillId` — обязателен для Алисы (без него Алиса пропускается).
     * @returns {Promise<string | null>[]} Массив промисов, каждый из которых разрешается токеном звука
     *                                        или `null` в случае ошибки загрузки. Для неподдерживаемых платформ
     *                                        промис в массив не попадает вовсе.
     */
    public loadSounds(
        sounds: string[],
        platforms?: TAppType[],
        opts?: IOptions,
    ): Promise<string | null>[] {
        const { platforms: allowedPlatforms, alisaSkillId } = this._filterAlisa(
            this._getPlatforms(platforms),
            opts,
        );
        const promises: Promise<string | null>[] = [];
        if (allowedPlatforms.length && this._appContext) {
            sounds.forEach((sound) => {
                allowedPlatforms.forEach((platform) => {
                    const type = this._getSoundType(platform);
                    // Проверяем, что тип определен перед установкой
                    if (type !== undefined) {
                        const controller = this._createUploadController(
                            platform,
                            alisaSkillId,
                            opts?.telegramUseId,
                        );
                        if (type === T_TELEGRAM) {
                            if (opts?.telegramUseId) {
                                promises.push(TelegramSound.getSoundInDB(controller, sound));
                            }
                        } else {
                            // Добавляем промис в массив
                            promises.push(
                                SOUND_MAP[type as keyof ISoundMap].getSoundInDB(controller, sound),
                            );
                        }
                    }
                });
            });
        }
        return promises;
    }
}
