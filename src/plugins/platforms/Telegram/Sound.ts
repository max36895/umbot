/**
 * Обработка звуков Telegram: TTS-часть синтезируется через Yandex SpeechKit и отправляется
 * голосовым сообщением (sendVoice, OGG/Opus); звуковые файлы — через sendAudio.
 */
import { BotController } from '../../../controller/BotController';
import { ISoundInfo } from '../../../core/interfaces/IBot';
import { TelegramRequest } from '../API/TelegramRequest';
import { withSpeechKitAudio } from '../API/YandexSpeechKit';
import {
    getBaseDataSoundProcessing,
    getSoundToken,
    cacheMediaToken,
    getSpeechText,
    consumeUploadRate,
} from '../Base/utils';
import { T_TELEGRAM } from './constants';
import { getMessageAddressParams, getTelegramChatId, rememberSentMessage } from './utils';

/**
 * Отмечает недоставку: send()/broadcast() обязаны видеть сбой отправки аудио,
 * иначе ответ из одного звука при ошибке API считался бы доставленным
 * (симметрично sendPhotoChecked в Card.ts).
 */
function markSoundSendFailed(controller: BotController): void {
    controller.platformOptions.sendFailed = true;
}

/**
 * Получение токена, необходимого для воспроизведения звуков в Telegram
 * @param controller Контроллер приложения
 * @param path Путь до аудиофайла
 * @param sendCached Отправлять аудио при попадании в кэш. Для предзагрузки укажите `false`.
 * @returns file_id отправленного аудио либо `null` при ошибке отправки/сохранения
 */
export async function getSoundInDB(
    controller: BotController,
    path: string,
    sendCached = true,
): Promise<string | null> {
    let isCbCalled = false;
    const result = await getSoundToken(path, T_TELEGRAM, controller, async (model) => {
        // Отправка аудио для получения file_id — дополнительный вызов Bot API.
        // Проактивную отправку уже учитывает #sendChatContent (один слот на звук).
        if (controller.platformOptions.isProactive !== true) {
            consumeUploadRate(controller, T_TELEGRAM, 1);
        }
        const api = new TelegramRequest(controller.appContext);
        const sound = await api.sendAudio(
            getTelegramChatId(controller),
            path,
            getMessageAddressParams(controller),
        );
        rememberSentMessage(controller, sound);
        isCbCalled = true;
        if (!sound) {
            markSoundSendFailed(controller);
        }

        if (sound?.ok && sound.result?.audio?.file_id !== undefined) {
            model.soundToken = sound.result.audio.file_id;
            await cacheMediaToken(model, controller);
            return model.soundToken;
        }
        return null;
    });

    if (sendCached && !isCbCalled && result) {
        if (controller.platformOptions.isProactive !== true) {
            consumeUploadRate(controller, T_TELEGRAM, 1);
        }
        const sent = await new TelegramRequest(controller.appContext).sendAudio(
            getTelegramChatId(controller),
            result,
            getMessageAddressParams(controller),
        );
        rememberSentMessage(controller, sent);
        if (!sent) {
            markSoundSendFailed(controller);
        }
    }

    return result;
}

/**
 * Получение корректного ответа для озвучивания запроса пользователю Telegram:
 * отправляет аудио (в т.ч. TTS через SpeechKit) в чат и возвращает список токенов.
 * @param soundInfo Информация необходимая для обработки аудио
 * @param controller Контроллер приложения
 * @returns Массив звуковых токенов (file_id) для подстановки в TTS
 */
export async function soundProcessing(
    soundInfo: ISoundInfo,
    controller: BotController,
): Promise<string[]> {
    const { text } = soundInfo;
    const data: string[] = await getBaseDataSoundProcessing(soundInfo, controller, getSoundInDB);
    if (text) {
        const token = controller.appContext.appConfig.tokens[T_TELEGRAM]?.speech_kit_token;
        if (!token) {
            controller.appContext.logWarn('Telegram: speech_kit_token не настроен, TTS недоступен');
            return data;
        }
        const speechText = getSpeechText(
            text,
            (soundInfo.sounds ?? []).map((sound) => sound.key),
        );
        if (speechText) {
            const sent = await withSpeechKitAudio(
                token as string,
                controller.appContext,
                speechText,
                (fileName) => {
                    // sendVoice — отдельный вызов Bot API в рамках одного ответа.
                    if (controller.platformOptions.isProactive !== true) {
                        consumeUploadRate(controller, T_TELEGRAM, 1);
                    }
                    return new TelegramRequest(controller.appContext).sendVoice(
                        getTelegramChatId(controller),
                        fileName,
                        getMessageAddressParams(controller),
                    );
                },
            );
            rememberSentMessage(controller, sent);
            if (!sent) {
                markSoundSendFailed(controller);
            }
        }
    }
    return data;
}
