/**
 * Обработка звуков Telegram: TTS-часть синтезируется через Yandex SpeechKit и отправляется
 * голосовым сообщением (sendVoice, OGG/Opus); звуковые файлы — через sendAudio.
 */
import { ISoundInfo, SoundTokens, BotController } from '../../../index';
import { TelegramRequest } from '../API';
import { withSpeechKitAudio } from '../API/YandexSpeechKit';
import { TTelegramChatId } from './interfaces/ITelegramPlatform';
import {
    getBaseDataSoundProcessing,
    getPlatformRequestData,
    getSoundToken,
    cacheMediaToken,
    getSpeechText,
} from '../Base/utils';
import { T_TELEGRAM } from './constants';
import { getMessageAddressParams, rememberSentMessage } from './utils';

/**
 * Возвращает ID чата, в котором нужно отправить аудио.
 */
function getChatId(controller: BotController): TTelegramChatId {
    const requestData = getPlatformRequestData<{ chatId?: TTelegramChatId }>(
        controller,
        T_TELEGRAM,
    );
    // Адресат протактивной отправки — аргумент send(): chatId входящего запроса
    // принадлежит чату этого запроса, а не получателю рассылки.
    return (
        controller.platformOptions.isProactive
            ? (controller.platformOptions.chatId ?? controller.userId)
            : (requestData.chatId ?? controller.userId)
    ) as TTelegramChatId;
}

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
 * @returns file_id отправленного аудио либо `null` при ошибке отправки/сохранения
 */
export async function getSoundInDB(
    controller: BotController,
    path: string,
): Promise<string | null> {
    let isCbCalled = false;
    const result = await getSoundToken(path, T_TELEGRAM, controller, async (model: SoundTokens) => {
        const api = new TelegramRequest(controller.appContext);
        const sound = await api.sendAudio(
            getChatId(controller),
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

    if (!isCbCalled && result) {
        const sent = await new TelegramRequest(controller.appContext).sendAudio(
            getChatId(controller),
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
        const speechText = getSpeechText(text);
        if (speechText) {
            const sent = await withSpeechKitAudio(
                token as string,
                controller.appContext,
                speechText,
                (fileName) =>
                    new TelegramRequest(controller.appContext).sendVoice(
                        getChatId(controller),
                        fileName,
                        getMessageAddressParams(controller),
                    ),
            );
            rememberSentMessage(controller, sent);
            if (!sent) {
                markSoundSendFailed(controller);
            }
        }
    }
    return data;
}
