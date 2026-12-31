import { getCrypto, lazyModule } from '../../../utils/lazyModule';
import { ImageTokens, SoundTokens } from '../../../models';
import type { BotController } from '../../../controller';
import type { ISoundInfo } from '../../../core';
import type { TEventType } from '../../../core/events';
import { isFile, stripTags, Text } from '../../../utils';
import type { IButtonType, IEffect, ISound } from '../../../components';
import * as SoundConstants from '../../../components/sound/constants';
import type { IAlisaRequest } from '../Alisa/interfaces/IAlisaPlatform';
import { ownedDbQueries } from '../../../models/db/QueryData';
import { MAX_USER_COMMAND_LENGTH } from '../../../core/constants';

export { encodePathSegment } from './path';
export { resolveUploadFile } from './uploadFile';

const loadFileAdapter = lazyModule(
    () => require('../../db/File/Adapter') as typeof import('../../db/File/Adapter'),
);

/**
 * Разметка голосовых звуков: теги speaker, паузы sil и #pause_<[N]>#.
 * `[^<>]*` вместо `[^>]*`: на цепочке `<speaker<speaker…` без `>` шаблон
 * с `[^>]*` заново просматривал остаток строки от каждого тега (O(n²)).
 */
const SOUND_MARKUP_REGEXP = /<speaker[^<>]*>|sil\s*<\[\d+]>|#pause_<\[\d+]>#/gi;
/** Горизонтальные пробелы, остающиеся после удаления маркеров звука. */
const HORIZONTAL_SPACES_REGEXP = /[ \t]+/g;

/**
 * Кэширует токен загруженного медиафайла в БД (ImageTokens/SoundTokens).
 *
 * Кэш — оптимизация, а не условие работы: токен уже получен от платформы и
 * возвращается вызывающему независимо от результата записи (без DB-адаптера
 * `model.save()` всегда возвращает false).
 *
 * @param model Модель с заполненными path/platform и токеном
 * @param controller Контроллер приложения (контекст, логгер)
 *
 * @example
 * ```ts
 * model.imageToken = result.id;
 * await cacheMediaToken(model, controller);
 * return model.imageToken;
 * ```
 */
export async function cacheMediaToken(
    model: ImageTokens | SoundTokens,
    controller: BotController,
): Promise<void> {
    // Без DB-адаптера кэшировать некуда — это штатный режим, не ошибка.
    const adapter = controller.appContext.database.adapter;
    if (!adapter) {
        return;
    }
    const query = model.queryData;
    if (adapter.constructor === loadFileAdapter().FileAdapter) {
        ownedDbQueries.add(query);
    }
    try {
        if (!(await model.save(true))) {
            controller.appContext.logWarn(
                'Токен медиафайла получен, но не сохранён в БД — при следующем ответе файл будет загружен повторно.',
                { platform: model.platform, path: model.path },
            );
        }
    } catch (error) {
        controller.appContext.logWarn(
            'Не удалось сохранить токен медиафайла в БД — при следующем ответе файл будет загружен повторно.',
            { platform: model.platform, path: model.path, error },
        );
    } finally {
        ownedDbQueries.delete(query);
    }
}

/** Встроенный поиск копирует поля модели и не передаёт строку БД приложению. */
function findMediaToken(
    model: ImageTokens | SoundTokens,
    controller: BotController,
): Promise<boolean> {
    const where = { platform: model.platform, path: model.path };
    const adapter = controller.appContext.database.adapter;
    if (adapter && adapter.constructor === loadFileAdapter().FileAdapter) {
        ownedDbQueries.add(where);
    }
    return model.whereOne(where);
}

/**
 * Callback для загрузки изображения на платформу.
 * Вызывается только при cache miss — когда токен для файла ещё не был сгенерирован.
 *
 * @param model - Модель ImageTokens для сохранения токена в БД
 * @returns Токен загруженного изображения или null при ошибке
 *
 * @example
 * ```ts
 * const cb: TImageCallback = async (model) => {
 *     const api = new MyPlatformApi(appContext);
 *     const result = await api.uploadImage(model.path);
 *     if (result?.id) {
 *         model.imageToken = result.id;
 *         await model.save(true);
 *         return model.imageToken;
 *     }
 *     return null;
 * };
 * ```
 */
export type TImageCallback = (model: ImageTokens) => Promise<string | null>;

/**
 * Возвращает токен для изображения.
 * В случае, если найти токен в базе не удалось, отрабатывает обработчик, который отправляет запрос на получение токена.
 * @param path Путь до изображения
 * @param platform Платформа для которой нужно получить токен
 * @param controller Контроллер приложения
 * @param cb Обработчик, который вернет токен.
 * @returns Токен из БД, результат обработчика `cb` либо `null`, если путь пуст
 */
export async function getImageToken(
    path: string,
    platform: string,
    controller: BotController,
    cb: TImageCallback,
): Promise<string | null> {
    if (path) {
        const model = new ImageTokens(controller.appContext);
        model.platform = platform;
        model.path = path;
        const query = await findMediaToken(model, controller);
        if (query && model.imageToken) {
            return model.imageToken;
        }
        return cb(model);
    }
    return null;
}

/**
 * Callback для загрузки аудио на платформу.
 * Вызывается только при cache miss — когда токен для файла ещё не был сгенерирован.
 *
 * @param model - Модель SoundTokens для сохранения токена в БД
 * @returns Токен загруженного аудио или null при ошибке
 *
 * @example
 * ```ts
 * const cb: TSoundCallback = async (model) => {
 *     const api = new MyPlatformApi(appContext);
 *     const result = await api.uploadAudio(model.path);
 *     if (result?.id) {
 *         model.soundToken = result.id;
 *         await model.save(true);
 *         return model.soundToken;
 *     }
 *     return null;
 * };
 * ```
 */
export type TSoundCallback = (model: SoundTokens) => Promise<string | null>;

/**
 * Возвращает токен для аудио.
 * В случае, если найти токен в базе не удалось, отрабатывает обработчик, который отправляет запрос на получение токена.
 * @param path Путь до аудиофайла
 * @param platform Платформа для которой нужно получить токен
 * @param controller Контроллер приложения
 * @param cb Обработчик, который вернет токен.
 * @returns Токен из БД, результат обработчика `cb` либо `null`, если путь пуст
 */
export async function getSoundToken(
    path: string,
    platform: string,
    controller: BotController,
    cb: TSoundCallback,
): Promise<string | null> {
    if (path) {
        const model = new SoundTokens(controller.appContext);
        model.platform = platform;
        model.path = path;
        const query = await findMediaToken(model, controller);
        if (query && model.soundToken) {
            return model.soundToken;
        }
        return cb(model);
    }
    return null;
}

/**
 * Учитывает дополнительные вызовы API платформы в лимите отправки адаптера.
 *
 * Вызывайте из обработчиков карточек и звуков перед загрузкой медиа (cache miss):
 * вызовы загрузки делят общий лимит запросов платформы с отправкой сообщений, и без
 * резерва рассылка медиа ловит «Too many requests», даже если `sendLimit` соблюдён.
 * Слот самой отправки учитывает `BasePlatform.send()` — резервируйте только вызовы
 * загрузки (getUploadServer / save / POST /uploads), а не POST на сервер загрузки.
 *
 * Если у адаптера лимит не задан (`sendLimit`/`send_rate_limit`), метод ничего не делает.
 *
 * @param controller Контроллер текущей отправки
 * @param platformName Имя платформы адаптера (`T_VK`, `T_MAX_APP`, ...)
 * @param apiCalls Сколько вызовов API платформы сделает загрузка
 *
 * @example
 * ```ts
 * // Загрузка фото VK — два вызова api.vk.com (getUploadServer + save)
 * consumeUploadRate(controller, T_VK, 2);
 * const server = await api.photosGetMessagesUploadServer(peerId);
 * ```
 */
export function consumeUploadRate(
    controller: BotController,
    platformName: string,
    apiCalls: number,
): void {
    const adapter = controller.appContext.platforms?.[platformName] as
        { consumeSendLimit?: (count: number) => void } | undefined;
    adapter?.consumeSendLimit?.(apiCalls);
}

const PAUSE_REG = /#pause_<\[(\d+)]>#/g;

/**
 * Ищет в тексте команды паузы вида `#pause_<[ms]>#` (например, `#pause_<[500]>#`)
 * и заменяет их на формат `sil <[ms]>`, поддерживаемый голосовыми платформами.
 *
 * @param text - Текст, который будет озвучен пользователю
 * @returns Строка с паузой в формате sil <[ms]>
 */
export function getPause(text: string): string {
    return text.replace(PAUSE_REG, (_, ms: string) => `sil <[${ms}]>`);
}

/**
 * Заменяет звуковой токен в тексте на соответствующий звук
 *
 * @param key - Ключ звука для замены
 * @param value - Значение или массив значений для замены
 * @param text - Исходный текст
 * @returns Текст с замененными звуками
 *
 * @example
 * ```ts
 * // Замена одиночного звука
 * const text = replaceSound(
 *     '#game_win#',
 *     '<speaker audio="alice-sounds-game-win-1.opus">',
 *     'Поздравляем #game_win# с победой!'
 * );
 *
 * // Замена на массив звуков
 * const text = replaceSound(
 *     '#nature_rain#',
 *     [
 *         '<speaker audio="alice-sounds-nature-rain-1.opus">',
 *         '<speaker audio="alice-sounds-nature-rain-2.opus">'
 *     ],
 *     'На улице #nature_rain# идет дождь'
 * );
 * ```
 */
export function replaceSound(key: string, value: string | string[], text: string): string {
    if (text.includes(key)) {
        return Text.textReplace(key, value, text);
    }
    return text;
}

/**
 * Удаляет разметку звуков из текста: теги `<speaker ...>` и паузы `sil <[N]>`.
 * Пользовательские ключи вида `#ключ#` не удаляются.
 *
 * @param text - Исходный текст
 * @returns Текст без SSML-разметки звуков
 *
 * @example
 * ```ts
 * // Удаление тегов звуков
 * const text = removeSound('Текст <speaker audio="a.opus"> без звуков');
 * // Результат: 'Текст  без звуков'
 * ```
 */
export function removeSound(text: string): string {
    if (text.includes('speaker') || text.includes('sil')) {
        return text.replace(/<speaker[^<>]*>|sil\s*<\[\d+]>/gi, '');
    }
    return text;
}

/**
 * Возвращает текст, который нужно отправить в чат-платформу.
 *
 * Ядро копирует `text` в `tts` только для голосовых платформ. Чтобы бизнес-логика,
 * заполнившая только `ctx.tts`, не молчала на Telegram, VK, Viber и MAX, при пустом
 * `text` берём `tts`, предварительно убрав из него звуковую SSML-разметку и
 * звуковые ключи, которые в чате бессмысленны.
 *
 * @param text Текст ответа (`controller.text`)
 * @param tts Озвучиваемый текст (`controller.tts`)
 * @param controller Контроллер запроса: из него берутся ключи пользовательских звуков
 * @returns Текст для отправки в чат
 *
 * @example
 * ```ts
 * getChatText('', 'Привет <speaker audio="a.opus">'); // -> 'Привет'
 * getChatText('Привет', 'что угодно'); // -> 'Привет'
 * ```
 */
export function getChatText(text: string, tts: string | null, controller?: BotController): string {
    if (text) {
        return text;
    }
    if (!tts) {
        return '';
    }
    const soundKeys =
        controller?.isSoundInit() === true
            ? controller.sound.sounds.map((sound) => sound.key)
            : undefined;
    return stripSoundMarkup(tts, soundKeys);
}

/**
 * Стандартные звуковые и эффектные ключи голосовых платформ. Собираются один
 * раз из констант, чтобы очистка чат-текста не зависела от ручного списка.
 */
const STANDARD_SOUND_KEYS = Object.values(SoundConstants).reduce<string[]>((keys, value) => {
    if (typeof value === 'string' && value.startsWith('#')) {
        keys.push(value);
    }
    return keys;
}, []);
const STANDARD_SOUND_KEYS_RE =
    STANDARD_SOUND_KEYS.length > 0
        ? new RegExp(
              STANDARD_SOUND_KEYS.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(
                  '|',
              ),
              'g',
          )
        : null;

/**
 * Удаляет из текста разметку голосовых звуков: теги `<speaker>`, паузы `sil` и
 * `#pause_<[...]>#`, стандартные ключи звуков/эффектов и ключи пользовательских
 * звуков из `extraKeys`. Произвольные `#хэштеги#` не трогаются. Маркеры
 * заменяются пробелом, чтобы соседние слова не склеивались.
 * @param text Исходный текст
 * @param extraKeys Ключи пользовательских звуков (например, `#bell#`)
 * @returns Текст без звуковой разметки
 * @example
 * ```ts
 * stripSoundMarkup('Привет #game_win# мир'); // -> 'Привет мир'
 * ```
 */
export function stripSoundMarkup(text: string, extraKeys?: readonly string[]): string {
    if (!text) {
        return '';
    }
    let result = text.replace(SOUND_MARKUP_REGEXP, ' ');
    if (STANDARD_SOUND_KEYS_RE && result.includes('#')) {
        result = result.replace(STANDARD_SOUND_KEYS_RE, ' ');
    }
    if (extraKeys) {
        for (const key of extraKeys) {
            if (key) {
                result = result.split(key).join(' ');
            }
        }
    }
    return result.replace(HORIZONTAL_SPACES_REGEXP, ' ').trim();
}

/**
 * Резолвит пользовательские звуки голосовой платформы: пути и URL загружаются
 * через `getSoundInDB` (кэш `SoundTokens` + upload), готовые SSML-теги и ссылки
 * на стандартные ключи сохраняются как есть. Если файл не получен, ключ
 * удаляется из текста, чтобы путь не попал в озвучку.
 * @param soundInfo Исходные данные звуков
 * @param controller Контроллер запроса
 * @param getSoundInDB Загрузчик токена звука платформы
 * @returns Новые данные для `defaultSoundProcessing`
 * @example
 * ```ts
 * const prepared = await prepareVoiceSoundInfo(soundInfo, controller, getSoundInDB);
 * // звуки с путями заменены на <speaker audio="…">, недоступные ключи убраны из текста
 * ```
 */
export async function prepareVoiceSoundInfo(
    soundInfo: ISoundInfo,
    controller: BotController,
    getSoundInDB: (controller: BotController, path: string) => Promise<string | null>,
): Promise<ISoundInfo> {
    const resolvedSounds: ISound[] = [];
    let text = soundInfo.text;
    for (const sound of soundInfo.sounds) {
        if (!sound?.key) {
            continue;
        }
        const resolved: string[] = [];
        let hasFailed = false;
        for (const raw of sound.sounds ?? []) {
            const value = typeof raw === 'string' ? raw.trim() : '';
            if (!value) {
                continue;
            }
            if (value.startsWith('<') || value.startsWith('#')) {
                resolved.push(value);
                continue;
            }
            let token: string | null;
            try {
                token = await getSoundInDB(controller, value);
            } catch {
                // Ошибка загрузчика/БД не должна ронять весь ответ: звук
                // пропускается, а ключ при полном отказе убирается из текста.
                token = null;
            }
            if (token) {
                resolved.push(`<speaker audio="${token}">`);
            } else {
                hasFailed = true;
            }
        }
        if (resolved.length > 0) {
            resolvedSounds.push({ key: sound.key, sounds: resolved });
            if (hasFailed) {
                controller.appContext.logWarn(
                    `[Голос] Не удалось загрузить часть звуков для ключа "${sound.key}" — недоступные звуки пропущены.`,
                );
            }
        } else if (hasFailed) {
            controller.appContext.logWarn(
                `[Голос] Не удалось загрузить собственный звук для ключа "${sound.key}" — ключ удалён из озвучки.`,
            );
            text = text.split(sound.key).join(' ').replace(HORIZONTAL_SPACES_REGEXP, ' ').trim();
        }
    }
    return {
        ...soundInfo,
        text,
        sounds: resolvedSounds,
    };
}

/**
 * Базовый метод для обработки tts.
 * Основная задача метода - найти все ключи в запросе, и заменить их на корректные звуки/эффекты.
 * По умолчанию используется в Алисе и Марусе.
 * @param soundInfo - Информация необходимая для обработки аудио
 * @param defaultSounds - Стандартные звуки
 * @param defaultEffects - Стандартные эффекты
 * @returns Обработанный текст с подставленными звуками и эффектами
 */
export function defaultSoundProcessing(
    soundInfo: ISoundInfo,
    defaultSounds: ISound[],
    defaultEffects?: IEffect[],
): string {
    let updSounds: ISound[] = [];
    if (soundInfo.sounds.length) {
        updSounds = [...soundInfo.sounds, ...(soundInfo.usedStandardSound ? defaultSounds : [])];
    } else if (soundInfo.usedStandardSound) {
        updSounds = defaultSounds;
    }
    // Если в тексте нет "#", и никто не задал свои звуки,
    // то считаем что звук никто не вставляет, поэтому доп обработка не требуется.
    // По-хорошему, всегда стоит смотреть на наличие #, и при ее отсутствии не выполнять ничего, но могут быть места, где ключ может сильно отличаться.
    const usedSoundEffect = soundInfo.text.includes('#');
    if (usedSoundEffect) {
        if (defaultEffects) {
            defaultEffects.forEach((item) => {
                soundInfo.text = soundInfo.text.replaceAll(item.key, item.effect);
            });
        }
        soundInfo.text = getPause(soundInfo.text);
    } else if (!soundInfo.sounds.length) {
        return soundInfo.text;
    }
    let res = soundInfo.text;
    if (updSounds.length) {
        for (let i = 0; i < updSounds.length; i++) {
            const sound = updSounds[i];
            if (
                typeof sound === 'object' &&
                sound.sounds !== undefined &&
                sound.key !== undefined
            ) {
                const sText: string = Text.getText(sound.sounds);
                if (
                    sText &&
                    !sText.startsWith('<') &&
                    (looksLikeSoundFilePath(sText) || Text.isUrl(sText))
                ) {
                    res = res
                        .split(sound.key)
                        .join(' ')
                        .replace(HORIZONTAL_SPACES_REGEXP, ' ')
                        .trim();
                } else if (sText) {
                    res = replaceSound(sound.key, sText, res);
                }
            }
        }
    }
    return res;
}

/**
 * Нужно ли чат-платформе (Telegram/VK/MAX) обрабатывать звук для ответа.
 *
 * Звук отправляется, если заданы звуки (`controller.sound.sounds`) ИЛИ задан
 * `tts` при настроенном `speech_kit_token` платформы (tts озвучивается через
 * SpeechKit).
 *
 * @param controller Контроллер текущего запроса
 * @param platformName Идентификатор платформы (ключ в appConfig.tokens)
 * @returns `true`, если нужно вызвать soundProcessing платформы
 *
 * @example
 * ```ts
 * if (shouldProcessChatSound(controller, T_TELEGRAM)) {
 *     await controller.sound.getSounds(controller.tts, soundProcessing, controller);
 * }
 * ```
 */
export function shouldProcessChatSound(controller: BotController, platformName: string): boolean {
    if (controller.isSoundInit() && controller.sound.sounds.length > 0) {
        return true;
    }
    return (
        !!controller.tts && !!controller.appContext.appConfig.tokens[platformName]?.speech_kit_token
    );
}

const PAUSE_MARKUP_REGEXPS: readonly RegExp[] = [/#pause_<\[\d+\]>#/g, /sil\s*<\[\d+\]>/g];
const SOUND_MARKER_REGEXP = /#[\w-]+#/g;

/**
 * Готовит текст для синтеза речи на чат-платформах: убирает звуковую разметку
 * голосовых платформ (маркеры звуков `#game_win#`, паузы, теги `<speaker>`),
 * которую иначе SpeechKit зачитал бы вслух.
 *
 * @param text Текст TTS из контроллера
 * @param extraKeys Ключи пользовательских звуков (в т.ч. без `#`)
 * @returns Чистый текст для синтеза (пустая строка, если озвучивать нечего)
 *
 * @example
 * ```ts
 * getSpeechText('Победа! #game_win#'); // 'Победа!'
 * ```
 */
export function getSpeechText(
    text: string | null | undefined,
    extraKeys?: readonly string[],
): string {
    if (!text) {
        return '';
    }
    let result = stripSoundMarkup(text, extraKeys);
    for (const reg of PAUSE_MARKUP_REGEXPS) {
        result = result.replace(reg, ' ');
    }
    // Теги снимаются линейным stripTags: регулярка /<[^>]*>/ квадратична
    // на тексте вида «<<<<…» без закрывающей «>».
    result = stripTags(result, ' ').replace(SOUND_MARKER_REGEXP, ' ');
    return result.replace(/\s+/g, ' ').trim();
}

/**
 * Похоже ли значение на путь к локальному аудиофайлу (а не на готовый токен).
 * Нужна, чтобы несуществующий путь не ушёл платформе как токен вложения.
 * @param value Значение из `sound.sounds`
 * @returns true для относительного/абсолютного пути, `file://` или имени с аудио-расширением
 */
export function looksLikeSoundFilePath(value: string): boolean {
    if (!value) {
        return false;
    }
    if (/^(?:file:\/\/|[./\\]|[A-Za-z]:[\\/])/.test(value)) {
        return true;
    }
    return /\.(?:mp3|ogg|opus|wav|m4a|aac|flac|weba|webm|amr)$/i.test(value);
}

/**
 * Базовая обработка аудио: получает токены звуков через `getSoundInDB`
 * и собирает их в массив строк для отправки платформе.
 *
 * @param soundInfo - Описание звуков для обработки (из контроллера)
 * @param controller - Контроллер приложения
 * @param getSoundInDB - Функция-обработчик, которая возвращает токен аудио по пути
 * @returns Массив готовых аудио-строк в формате конкретной платформы
 */
export async function getBaseDataSoundProcessing(
    soundInfo: ISoundInfo,
    controller: BotController,
    getSoundInDB: (controller: BotController, path: string) => Promise<string | null>,
): Promise<string[]> {
    const { sounds } = soundInfo;
    const data: string[] = [];
    if (sounds) {
        for (let i = 0; i < sounds.length; i++) {
            const sound = sounds[i];
            if (sound?.sounds !== undefined && sound?.key !== undefined) {
                let sText: string | null = Text.getText(sound.sounds);
                if (Text.isUrl(sText) || (await isFile(sText))) {
                    sText = await getSoundInDB(controller, sText);
                } else if (looksLikeSoundFilePath(sText)) {
                    // Несуществующий локальный файл нельзя отправлять как токен:
                    // платформа отклонит всё сообщение без понятной причины.
                    controller.appContext.logWarn(
                        `getBaseDataSoundProcessing(): файл звука "${sText}" не найден — звук пропущен.`,
                    );
                    continue;
                }

                if (sText) {
                    data.push(sText);
                }
            }
        }
    }
    return data;
}

/**
 * Проверяет, что значение — объект состояния с хотя бы одним полем.
 * Пустой `{}` в payload Алисы/Маруси означает отсутствие данных и не должен
 * перекрывать непустой state из другого хранилища (session/application).
 * @param value Значение из state
 * @returns true для непустого объекта
 */
export function isNonEmptyStateObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    for (const key in value) {
        if (Object.hasOwn(value, key)) {
            return true;
        }
    }
    return false;
}

/**
 * Базовая функция, которая инициализирует команду пользователя.
 * Обрабатывает различные типы запросов и сохраняет команду в контроллере
 * @param request Объект запроса от пользователя
 * @param controller Контроллер приложения
 */
export function initUserCommand(request: IAlisaRequest, controller: BotController): void {
    // Поля request приходят от отправителя без подписи (Алиса, Маруся, SmartApp):
    // нестроковое значение не повод падать с TypeError на пути запроса.
    const command = typeof request.command === 'string' ? request.command.toLowerCase().trim() : '';
    const originalUtterance =
        typeof request.original_utterance === 'string' ? request.original_utterance : '';
    if (request.type === 'SimpleUtterance') {
        controller.userCommand = command;
        controller.originalUserCommand = originalUtterance;
    } else {
        // ButtonPressed по протоколу НЕ содержит command/original_utterance —
        // только payload и nlu.tokens (слова надписи кнопки).
        const tokens = Array.isArray(request.nlu?.tokens)
            ? request.nlu.tokens.filter((token) => typeof token === 'string')
            : [];
        const buttonText = tokens.join(' ');
        const utterance = originalUtterance || buttonText;
        // Как у Telegram/VK/MAX: payload 'buy' или {command|action: 'buy'} → 'buy',
        // чтобы срабатывали addAction/addCommand.
        const hasActionName =
            typeof request.payload === 'string' ||
            (typeof request.payload === 'object' &&
                request.payload !== null &&
                (typeof request.payload.command === 'string' ||
                    typeof request.payload.action === 'string'));
        const fromPayload = hasActionName ? normalizeActionPayload(request.payload) : '';
        controller.userCommand = fromPayload || command || buttonText;
        controller.originalUserCommand =
            typeof request.payload === 'string' ? request.payload : utterance;
        controller.payload = request.payload;
    }
    if (!controller.userCommand) {
        // Потолок матчинга применяем до trim/toLowerCase: текст длиннее 7000
        // матчинг всё равно не увидит (truncateUserCommand в Bot.run), а копии
        // полного текста (trim + lower) платятся на каждый fallback-запрос.
        const fallbackText = controller.originalUserCommand ?? '';
        controller.userCommand =
            fallbackText.length > MAX_USER_COMMAND_LENGTH
                ? fallbackText.slice(0, MAX_USER_COMMAND_LENGTH).toLowerCase().trim()
                : fallbackText.toLowerCase().trim();
    }
}

/**
 * Возвращает корректный массив кнопок с учетом лимита
 * @param buttons - Массив кнопок
 * @param limit - Максимальное количество кнопок
 * @param appContext - Контекст приложения: без него усечение сверх лимита
 * проходило молча — разработчик не понимал, почему «лишние» кнопки пропали
 */
export function getCorrectButtons<TButton = IButtonType>(
    buttons: TButton[],
    limit: number = 10,
    appContext?: { logWarn(message: string, meta?: Record<string, unknown>): void },
): TButton[] {
    if (buttons && buttons.length > limit) {
        appContext?.logWarn(
            `Кнопок больше лимита (${buttons.length} > ${limit}): показаны первые ${limit}, остальные пропущены.`,
        );
        return buttons.slice(0, limit);
    }
    return buttons;
}

/**
 * Кнопка платформы вместе с группой ряда исходной кнопки (`options._group`).
 */
export interface IButtonRowItem<T> {
    /** Группа ряда: кнопки с одной группой выводятся в одну строку; без группы — своя строка */
    group: unknown;
    /** Готовая кнопка платформы */
    item: T;
}

/**
 * Раскладывает кнопки по рядам клавиатуры.
 *
 * Кнопки с одинаковой группой (`options._group`, её же назначает `buttons.row()`)
 * попадают в одну строку — на место первой кнопки группы; кнопка без группы
 * занимает отдельную строку (прежняя раскладка). Ряд, в котором кнопок больше,
 * чем разрешает платформа, переносится на следующие строки с предупреждением.
 *
 * @param items Кнопки платформы с группами, в порядке добавления
 * @param getRowLimit Сколько кнопок платформа разрешает в ряду (может зависеть от типов кнопок ряда)
 * @param platform Имя платформы для лога
 * @param appContext Контекст для предупреждения
 * @returns Ряды кнопок
 *
 * @example
 * ```ts
 * layoutButtonRows([{ group: 'r0', item: 'a' }, { group: 'r0', item: 'b' }, { group: undefined, item: 'c' }], () => 8, 'Telegram');
 * // [['a', 'b'], ['c']]
 * ```
 */
export function layoutButtonRows<T>(
    items: readonly IButtonRowItem<T>[],
    getRowLimit: (row: readonly T[]) => number,
    platform: string,
    appContext?: { logWarn(message: string, meta?: Record<string, unknown>): void },
): T[][] {
    const rows: T[][] = [];
    let rowByGroup: Map<string, T[]> | null = null;
    for (const { group, item } of items) {
        if (group === undefined || group === null || group === '') {
            rows.push([item]);
            continue;
        }
        const key = String(group);
        let row = rowByGroup?.get(key);
        if (row === undefined) {
            row = [item];
            (rowByGroup ??= new Map()).set(key, row);
            rows.push(row);
        } else {
            row.push(item);
        }
    }
    if (rowByGroup === null) {
        return rows;
    }
    let result: T[][] | null = null;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (row.length <= 1) {
            result?.push(row);
            continue;
        }
        const limit = Math.max(1, getRowLimit(row));
        if (row.length <= limit) {
            result?.push(row);
            continue;
        }
        if (result === null) {
            result = rows.slice(0, i);
        }
        appContext?.logWarn(
            `[${platform}] В ряду ${row.length} кнопок, а платформа разрешает не больше ${limit}: ` +
                'лишние кнопки перенесены на следующую строку.',
        );
        for (let j = 0; j < row.length; j += limit) {
            result.push(row.slice(j, j + limit));
        }
    }
    return result ?? rows;
}

/**
 * Проверяет, что payload можно безопасно передать в JSON платформы.
 *
 * @param payload Данные кнопки.
 * @param platform Название платформы для диагностического сообщения.
 * @param appContext Контекст приложения для логирования.
 * @returns Строковое представление payload или `null`, если значение не сериализуется.
 */
export function serializePlatformPayload(
    payload: unknown,
    platform: string,
    appContext?: { logWarn(message: string, meta?: Record<string, unknown>): void },
): string | null {
    try {
        const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
        if (serialized !== undefined) {
            return serialized;
        }
    } catch (error) {
        appContext?.logWarn(`[${platform}] payload кнопки не сериализуется и будет пропущен.`, {
            error,
        });
        return null;
    }
    appContext?.logWarn(`[${platform}] payload кнопки не сериализуется и будет пропущен.`);
    return null;
}

/**
 * Возвращает изолированное техническое хранилище адаптера для текущего запроса.
 *
 * Общий контроллер не должен знать о полях конкретных транспортов, поэтому
 * каждый адаптер хранит их только под собственным ключом.
 *
 * @param controller Контроллер текущего запроса
 * @param adapterKey Уникальный ключ адаптера
 * @returns Объект технических данных адаптера
 *
 * @example
 * ```ts
 * const data = getPlatformRequestData<{ callbackId?: string }>(controller, 'my_adapter');
 * data.callbackId = 'callback-123';
 * ```
 */
export function getPlatformRequestData<T extends Record<string, unknown>>(
    controller: BotController,
    adapterKey: string,
): T {
    const requestData = (controller.platformOptions.requestData ??= {});
    const stored = requestData[adapterKey];
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        return stored as T;
    }
    const result: T = {} as T;
    requestData[adapterKey] = result;
    return result;
}

/**
 * Утилита для безопасного преобразования строки в объект
 * @param data - Данные для преобразования
 * @returns Разобранный объект, исходное значение или null (если на входе null)
 */
export function tryParse<TResult = Record<string, unknown>>(
    data: Record<string, unknown> | object | string | null | undefined,
): TResult | null {
    const rawPayload = data;
    if (typeof rawPayload === 'string') {
        const trimmedPayload = rawPayload.trim();
        if (trimmedPayload[0] === '{' || trimmedPayload[0] === '[') {
            try {
                return JSON.parse(rawPayload);
            } catch {
                return rawPayload as unknown as TResult;
            }
        }
    }
    return rawPayload as TResult;
}

/**
 * Проверяет, есть ли в NLU-объекте платформы хоть какие-то данные.
 *
 * Голосовые платформы (Алиса, Маруся) присылают поле nlu всегда — оно есть в
 * протоколе, но в большинстве запросов оказывается пустым (`{}` либо с ключами
 * без значений). Записывать пустой nlu нет смысла: `setNlu({})` семантически
 * идентичен отсутствию вызова, а геттер `controller.nlu` аллоцирует объект Nlu
 * при первом же обращении.
 *
 * Тип параметра — `object`: интерфейсы платформенных nlu (IAlisaNlu,
 * IMarusiaNlu) расширяют INlu без индекс-сигнатуры, поэтому `Record<string, unknown>`
 * их не принимает.
 *
 * @param nlu Поле request.nlu из запроса платформы
 * @returns true, если в nlu есть хотя бы один ключ с данными
 *
 * @example
 * ```ts
 * hasAnyNluKey({}); // -> false — записывать нечего
 * hasAnyNluKey({ tokens: [], entities: [] }); // -> false — только пустые массивы
 * hasAnyNluKey({ entities: [{ type: 'YANDEX.FIO' }] }); // -> true
 * hasAnyNluKey(null); // -> false
 * ```
 */
export function hasAnyNluKey(nlu: object | null | undefined): boolean {
    if (!nlu) {
        return false;
    }
    const source = nlu as Record<string, unknown>;
    for (const key in source) {
        const value = source[key];
        if (value === null || value === undefined) {
            continue;
        }
        if (Array.isArray(value) && value.length === 0) {
            continue;
        }
        if (typeof value === 'object' && Object.keys(value).length === 0) {
            continue;
        }
        return true;
    }
    return false;
}

/**
 * Записывает данные отправителя сообщения в NLU контроллера, если они есть.
 *
 * Чат-платформы (Telegram/VK/MAX/Viber) кладут в NLU только `thisUser`
 * (username/first_name/last_name). Значение идёт в приватный буфер контроллера
 * ({@link BotController.setThisUser}): объект Nlu создаётся лениво при первом
 * обращении бизнес-логики к `controller.nlu`. Когда все поля пусты (анонимный
 * канал, битый апдейт), запись пропускается — как и в случае с пустым nlu
 * голосовых платформ (см. {@link hasAnyNluKey}).
 *
 * @param controller Контроллер текущего запроса
 * @param thisUser Данные отправителя (поля могут отсутствовать)
 *
 * @example
 * ```ts
 * // вместо controller.nlu.setNlu({ thisUser }):
 * setThisUserToNlu(controller, thisUser);
 * ```
 */
export function setThisUserToNlu(
    controller: BotController,
    thisUser: { username?: string | null; first_name?: string | null; last_name?: string | null },
): void {
    // Пустая строка — то же отсутствие данных, что null: адаптеры приводят
    // falsy к null, но хелпер устойчив и к неприведённым значениям.
    if (thisUser.username || thisUser.first_name || thisUser.last_name) {
        controller.setThisUser(thisUser);
    }
}

function actionCommand(payload: Record<string, unknown>): string {
    const command = payload.command ?? payload.action;
    return typeof command === 'string' ? command.toLowerCase().trim() : '';
}

/**
 * Нормализует payload callback-кнопки в «имя действия» для матчинга команд.
 *
 * Кнопка, созданная через `buttons.addBtn('Купить', '', 'buy')` или с payload
 * `{ command: 'buy' }`, на Telegram/VK/MAX приходит обратно как callback-апдейт
 * с этим payload. Хелпер извлекает имя действия:
 * - `'buy'` → `'buy'`;
 * - `'{"command":"buy"}'` / `{ command: 'buy' }` → `'buy'`;
 * - прочий JSON/текст — приводится к нижнему регистру для сопоставления со слотом.
 *
 * Так кнопка с payload вызывает `bot.addAction('buy', ...)` / команду `buy`
 * без ручного разбора — как `bot.action()` в популярных фреймворках.
 *
 * @param payload Payload кнопки из апдейта платформы (строка или объект)
 * @returns Нормализованное имя действия (нижний регистр) или `''`, если payload пуст
 *
 * @example
 * ```ts
 * normalizeActionPayload('buy'); // -> 'buy'
 * normalizeActionPayload('{"command":"buy"}'); // -> 'buy'
 * normalizeActionPayload('{"cmd":"x","y":1}'); // -> '{"cmd":"x","y":1}' — без command
 * normalizeActionPayload(null); // -> ''
 * ```
 */
export function normalizeActionPayload(payload: unknown): string {
    if (payload == null) {
        return '';
    }
    if (typeof payload === 'string') {
        const trimmed = payload.toLowerCase().trim();
        if (!trimmed) {
            return '';
        }
        // JSON-строка с полем command: '{"command":"buy"}' -> 'buy'.
        if (trimmed[0] === '{' && trimmed[trimmed.length - 1] === '}') {
            try {
                const parsed = JSON.parse(trimmed) as Record<string, unknown>;
                return actionCommand(parsed) || trimmed;
            } catch {
                // Битый JSON — используем строку как есть.
            }
        }
        return trimmed;
    }
    if (typeof payload === 'object') {
        const command = actionCommand(payload as Record<string, unknown>);
        if (command) {
            return command;
        }
        try {
            return JSON.stringify(payload).toLowerCase();
        } catch {
            return '';
        }
    }
    return String(payload).toLowerCase();
}

/**
 * Определяет универсальный тип события по вложениям сообщения Telegram.
 *
 * @param message Объект message из апдейта Telegram
 * @returns TEventType (см. umbot / src/core/events.ts): 'photo', 'voice',
 *   'video', 'document', 'location', 'contact', 'sticker' или 'message'
 *   для обычного текста
 */
export function telegramMessageEvent(message: object): TEventType {
    const source = message as Record<string, unknown>;
    if (source.photo) {
        return 'photo';
    }
    if (source.voice) {
        return 'voice';
    }
    if (source.video_note) {
        return 'video';
    }
    if (source.video) {
        return 'video';
    }
    if (source.document) {
        return 'document';
    }
    if (source.location) {
        return 'location';
    }
    if (source.contact) {
        return 'contact';
    }
    if (source.sticker) {
        return 'sticker';
    }
    return 'message';
}

/**
 * Определяет универсальный тип события по типу сообщения Viber.
 *
 * @param type Поле message.type из события Viber ('text', 'picture', 'video',
 *   'file', 'contact', 'location', 'sticker', 'rich_media', …)
 * @returns TEventType (см. umbot / src/core/events.ts): 'document' для file;
 *   audio и остальные типы без отдельной ветки распознаются как 'message'
 */
export function viberMessageEvent(type: string | undefined): TEventType {
    switch (type) {
        case 'picture':
            return 'photo';
        case 'video':
            return 'video';
        case 'file':
            return 'document';
        case 'contact':
            return 'contact';
        case 'location':
            return 'location';
        case 'sticker':
            return 'sticker';
        default:
            // 'text', 'rich_media', undefined и будущие типы — обычное сообщение.
            return 'message';
    }
}

/**
 * Проверяет HMAC-SHA256 подпись вебхука за постоянное время (timing-safe).
 * Общий хелпер для адаптеров платформ с подписью в заголовке или теле: длина
 * подписи различается — кодируйте её в том же виде, в котором передаёте `encoding`.
 * Подпись считается от ИСХОДНЫХ байтов тела: передавайте `rawBodyBuffer` из
 * `IIngressRequest`, а не строку, повторно закодированную из разбранного payload.
 *
 * Префикс версии, timestamp и проверку его свежести собирайте в адаптере:
 * формат подписываемого сообщения задаёт протокол платформы.
 *
 * @param secret Секрет вебхука платформы
 * @param body Тело запроса — исходные байты
 * @param signature Значение заголовка/поля подписи
 * @param options Кодировка подписи (`hex` — по умолчанию, или `base64`) и её префикс
 *   (`prefix` — например, `v0=`, отбрасывается перед сравнением)
 * @returns `true`, если подпись совпадает
 *
 * @example
 * ```ts
 * // HMAC-SHA256 от исходного тела, подпись в hex-заголовке.
 * const ok = verifyHmacSha256(token, request.rawBodyBuffer, headerValue);
 * ```
 */
export function verifyHmacSha256(
    secret: string,
    body: Buffer | string,
    signature: unknown,
    options: { encoding?: 'hex' | 'base64'; prefix?: string } = {},
): boolean {
    if (typeof signature !== 'string' || signature === '') {
        return false;
    }
    let received = signature;
    if (options.prefix) {
        if (!received.startsWith(options.prefix)) {
            return false;
        }
        received = received.slice(options.prefix.length);
    }
    const expected = getCrypto()
        .createHmac('sha256', secret)
        .update(body)
        .digest(options.encoding ?? 'hex');
    return verifyPlainSecret(expected, received);
}

/**
 * Сравнивает два секрета за постоянное время (timing-safe). Общий хелпер
 * адаптеров, чья платформа передаёт секрет значением, а не HMAC от тела
 * в HTTP-заголовке или теле запроса.
 * @param expected Ожидаемый секрет
 * @param received Секрет из запроса
 * @returns `true`, если секреты совпадают
 *
 * @example
 * ```ts
 * return verifyPlainSecret(webhookSecret, headers['x-webhook-secret']);
 * ```
 */
export function verifyPlainSecret(expected: string, received: unknown): boolean {
    if (typeof received !== 'string') {
        return false;
    }
    const expectedBuffer = Buffer.from(expected);
    const receivedBuffer = Buffer.from(received);
    if (expectedBuffer.length !== receivedBuffer.length) {
        return false;
    }
    return getCrypto().timingSafeEqual(expectedBuffer, receivedBuffer);
}

/**
 * Разбирает тело `application/x-www-form-urlencoded`.
 * Ключи с прототипно-опасными именами (`__proto__`, `constructor`, `prototype`)
 * пропускаются: тело формы приходит от отправителя запроса, а присваивание
 * по ключу `__proto__` подменяет прототип объекта.
 *
 * @param rawBody Тело запроса; percent-encoding и `+` декодируются
 * @returns Пары ключ-значение формы
 *
 * @example
 * ```ts
 * const form = parseFormBody(request.rawBody);
 * const payload = JSON.parse(String(form.payload ?? '{}'));
 * ```
 */
export function parseFormBody(rawBody: string): Record<string, string> {
    const form: Record<string, string> = {};
    if (!rawBody) {
        return form;
    }
    for (const pair of rawBody.split('&')) {
        if (!pair) {
            continue;
        }
        const eq = pair.indexOf('=');
        const rawKey = eq === -1 ? pair : pair.slice(0, eq);
        const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
        let key: string;
        try {
            key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
        } catch {
            // Некорректная percent-последовательность — ключ пропускаем:
            // подбирать её значение в объект не нужно.
            continue;
        }
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            continue;
        }
        let value: string;
        try {
            value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
        } catch {
            value = rawValue;
        }
        form[key] = value;
    }
    return form;
}
