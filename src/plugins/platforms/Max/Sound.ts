/**
 * Обработка звуков MAX: TTS через Yandex SpeechKit и отправка аудиофайлов через /uploads.
 */
import { BotController } from '../../../controller/BotController';
import { ISoundInfo } from '../../../core/interfaces/IBot';
import { Text } from '../../../utils/standard/Text';
import { isFile } from '../../../utils/standard/util';
import {
    getSoundToken,
    cacheMediaToken,
    getSpeechText,
    consumeUploadRate,
    looksLikeSoundFilePath,
} from '../Base/utils';
import { MaxRequest } from '../API/MaxRequest';
import type { IMaxAudio } from '../API/interfaces/IMaxAppApi';
import { withSpeechKitAudio } from '../API/YandexSpeechKit';
import { T_MAX_APP } from './constants';

/**
 * Получение токена, необходимого для воспроизведения звуков в MAX
 * @param controller Контроллер приложения
 * @param path Путь до аудиофайла
 * @returns Токен аудиовложения MAX либо `null`, если загрузка не удалась.
 * @example `const token = await MaxSound.getSoundInDB(controller, './bell.mp3');`
 */
export async function getSoundInDB(
    controller: BotController,
    path: string,
): Promise<string | null> {
    return getSoundToken(path, T_MAX_APP, controller, async (model) => {
        const token = await uploadAudio(controller, path);
        if (token) {
            model.soundToken = token;
            await cacheMediaToken(model, controller);
            return model.soundToken;
        }
        return null;
    });
}

/**
 * Загружает аудиофайл в MAX без кэширования токена.
 * Кэшируется только токен вложения: upload.url — одноразовый адрес загрузки,
 * а не ссылка на аудио.
 * @param controller Контроллер приложения
 * @param path Путь до аудиофайла
 * @returns Токен аудио-вложения либо `null` при ошибке загрузки
 */
async function uploadAudio(controller: BotController, path: string): Promise<string | null> {
    // Загрузка аудио — лишний вызов API (POST /uploads), резервируем слот.
    consumeUploadRate(controller, T_MAX_APP, 1);
    const upload = await new MaxRequest(controller.appContext).upload(path, 'audio');
    return upload?.token ?? null;
}

/**
 * Получение корректного ответа для озвучивания запроса пользователю MAX:
 * загружает аудио (в т.ч. TTS через SpeechKit) как upload-token вложения.
 * @param soundInfo Информация необходимая для обработки аудио
 * @param controller Контроллер приложения
 * @returns Массив аудио-вложений IMaxAudio либо `null`, если не удалось получить ни одного звука (пустой результат)
 */
export async function soundProcessing(
    soundInfo: ISoundInfo,
    controller: BotController,
): Promise<IMaxAudio[] | null> {
    const { sounds, text } = soundInfo;
    const data: IMaxAudio[] = [];
    if (sounds) {
        for (let i = 0; i < sounds.length; i++) {
            const sound = sounds[i];
            if (sound?.sounds !== undefined && sound?.key !== undefined) {
                let sText: string | null = Text.getText(sound.sounds);
                if (Text.isUrl(sText)) {
                    controller.appContext.logWarn(
                        'Max.soundProcessing(): MAX принимает аудио только по upload-token; URL пропущен.',
                    );
                    continue;
                }
                if (await isFile(sText)) {
                    sText = await getSoundInDB(controller, sText);
                } else if (looksLikeSoundFilePath(sText)) {
                    controller.appContext.logWarn(
                        `Max.soundProcessing(): файл звука "${sText}" не найден — звук пропущен.`,
                    );
                    continue;
                }

                if (sText) {
                    data.push({ type: 'audio', payload: { token: sText } });
                }
            }
        }
    }
    if (text) {
        const token = controller.appContext.appConfig.tokens[T_MAX_APP]?.speech_kit_token;
        if (!token) {
            controller.appContext.logWarn('Max: speech_kit_token не настроен, TTS недоступен');
            return data.length ? data : null;
        }
        const speechText = getSpeechText(
            text,
            (soundInfo.sounds ?? []).map((sound) => sound.key),
        );
        const sText = speechText
            ? await withSpeechKitAudio(
                  token as string,
                  controller.appContext,
                  speechText,
                  (fileName) => uploadAudio(controller, fileName),
              )
            : null;
        if (sText) {
            data.push({ type: 'audio', payload: { token: sText } });
        }
    }
    if (data.length) {
        return data;
    }
    return null;
}
