import { BotController, ISoundInfo } from '../../../src';
import { TelegramSound, TelegramRequest, YandexSpeechKit } from '../../../src/plugins';
import { getPlatformRequestData } from '../../../src/plugins/platforms/Base/utils';
import { unlink } from '../../../src/utils/standard/util';

// Мокаем утилиты isFile для getBaseDataSoundProcessing
jest.mock('../../../src/utils/standard/util', () => ({
    ...jest.requireActual('../../../src/utils/standard/util'),
    isFile: jest.fn().mockResolvedValue(true),
    unlink: jest.fn().mockResolvedValue({ success: true }),
}));

class TestController extends BotController {
    action(): void {
        return;
    }
}

describe('Telegram Sound', () => {
    let controller: TestController;

    beforeEach(() => {
        const appContext = new (jest.requireActual('../../../src').AppContext)();
        appContext.appConfig.tokens.telegram = {
            token: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
            speech_kit_token: 'test-speech-kit-token',
        };
        controller = new TestController(appContext);
        controller.userId = 12345;
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('soundProcessing', () => {
        it('удаляет временный файл даже при ошибке отправки голосового сообщения', async () => {
            jest.spyOn(YandexSpeechKit.prototype, 'getTts').mockResolvedValue({
                fileName: 'temporary-speech.ogg',
                audioData: new ArrayBuffer(0),
            });
            const error = new Error('отправка недоступна');
            jest.spyOn(TelegramRequest.prototype, 'sendVoice').mockRejectedValue(error);

            await expect(
                TelegramSound.soundProcessing({ text: 'Голос' } as ISoundInfo, controller),
            ).rejects.toBe(error);
            expect(unlink).toHaveBeenCalledWith('temporary-speech.ogg');
        });
        it.each(['audio', 'voice'] as const)(
            'сохраняет цитирование и тему для %s',
            async (kind) => {
                controller.appContext.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
                controller.threadId = 9;
                controller.platformOptions.replyToMessageId = 55;
                const send = jest
                    .spyOn(TelegramRequest.prototype, kind === 'audio' ? 'sendAudio' : 'sendVoice')
                    .mockResolvedValue({ ok: true, result: null });
                jest.spyOn(YandexSpeechKit.prototype, 'getTts').mockResolvedValue({
                    fileName: '/sound.ogg',
                } as never);
                if (kind === 'audio') {
                    await TelegramSound.getSoundInDB(controller, '/sound.mp3');
                } else {
                    await TelegramSound.soundProcessing(
                        { usedStandardSound: false, text: 'Ответ', sounds: [] },
                        controller,
                    );
                }
                expect(send).toHaveBeenCalledWith(12345, expect.any(String), {
                    message_thread_id: 9,
                    reply_parameters: JSON.stringify({ message_id: 55 }),
                });
            },
        );

        it('передаёт тему при отправке аудио и синтезированного голоса', async () => {
            controller.appContext.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
            controller.threadId = 55;
            const audio = jest
                .spyOn(TelegramRequest.prototype, 'sendAudio')
                .mockResolvedValue({ ok: true, result: null });
            const voice = jest
                .spyOn(TelegramRequest.prototype, 'sendVoice')
                .mockResolvedValue({ ok: true, result: null });
            jest.spyOn(YandexSpeechKit.prototype, 'getTts').mockResolvedValue({
                fileName: '/sound.ogg',
            } as never);
            await TelegramSound.getSoundInDB(controller, '/sound.mp3');
            expect(audio).toHaveBeenCalledWith(12345, '/sound.mp3', { message_thread_id: 55 });
            await TelegramSound.soundProcessing(
                { usedStandardSound: false, text: 'Ответ в тему', sounds: [] },
                controller,
            );
            expect(voice).toHaveBeenCalledWith(12345, '/sound.ogg', { message_thread_id: 55 });
        });

        it('возвращает массив при наличии звуков', async () => {
            jest.spyOn(TelegramRequest.prototype, 'sendAudio').mockResolvedValue({
                ok: true,
                result: {
                    message_id: 200,
                    audio: { file_id: 'audio_file_id', duration: 30 },
                },
            } as never);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: '',
                sounds: [
                    {
                        key: '#test_sound#',
                        path: '',
                        sounds: ['/path/to/audio.mp3'],
                    },
                ],
            };

            const result = await TelegramSound.soundProcessing(soundInfo, controller);

            expect(Array.isArray(result)).toBe(true);
        });

        it('логирует предупреждение если speech_kit_token не настроен при наличии text', async () => {
            const appContext = new (jest.requireActual('../../../src').AppContext)();
            appContext.appConfig.tokens.telegram = {
                token: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
            };
            const localController = new TestController(appContext);
            localController.userId = 12345;
            const logWarn = jest.spyOn(appContext, 'logWarn').mockImplementation(() => {});

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: 'Озвучь этот текст',
                sounds: [],
            };

            await TelegramSound.soundProcessing(soundInfo, localController);

            expect(logWarn).toHaveBeenCalledWith(
                expect.stringContaining('speech_kit_token не настроен'),
            );
        });

        it('не вызывает TTS если text отсутствует', async () => {
            const speechKitMock = jest
                .spyOn(YandexSpeechKit.prototype, 'getTts')
                .mockResolvedValue(null);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: '',
                sounds: [],
            };

            await TelegramSound.soundProcessing(soundInfo, controller);

            expect(speechKitMock).not.toHaveBeenCalled();
        });

        it('вызывает sendAudio при наличии звуков с путями к файлам', async () => {
            const sendAudioMock = jest
                .spyOn(TelegramRequest.prototype, 'sendAudio')
                .mockResolvedValue({
                    ok: true,
                    result: {
                        message_id: 200,
                        audio: { file_id: 'audio_file_id', duration: 30 },
                    },
                } as never);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: '',
                sounds: [
                    {
                        key: '#sound1#',
                        path: '',
                        sounds: ['/path/to/sound.mp3'],
                    },
                ],
            };

            await TelegramSound.soundProcessing(soundInfo, controller);

            // sendAudio должен быть вызван для загрузки файла и получения file_id
            expect(sendAudioMock).toHaveBeenCalled();
        });
    });

    describe('getSoundInDB', () => {
        it('протактивная отправка: аудио уходит адресату send(), а не чату входящего запроса', async () => {
            getPlatformRequestData<{ chatId?: number }>(controller, 'telegram').chatId = -100500;
            const sendAudioMock = jest
                .spyOn(TelegramRequest.prototype, 'sendAudio')
                .mockResolvedValue({
                    ok: true,
                    result: { message_id: 200, audio: { file_id: 'a1', duration: 1 } },
                } as never);

            // Протактивная отправка: BasePlatform.send() подставил адресата в userId
            controller.platformOptions.isProactive = true;
            await TelegramSound.getSoundInDB(controller, '/sound.mp3');
            expect(sendAudioMock).toHaveBeenCalledWith(12345, '/sound.mp3', null);

            // Ответ на входящий запрос — в чат запроса (прежнее поведение)
            delete controller.platformOptions.isProactive;
            await TelegramSound.getSoundInDB(controller, '/sound2.mp3');
            expect(sendAudioMock).toHaveBeenLastCalledWith(-100500, '/sound2.mp3', null);
        });
    });

    describe('недоставка звука', () => {
        it('сбой sendAudio отмечает sendFailed: ответ из одного звука не считается доставленным', async () => {
            jest.spyOn(TelegramRequest.prototype, 'sendAudio').mockResolvedValue(null as never);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: '',
                sounds: [
                    {
                        key: '#sound1#',
                        path: '',
                        sounds: ['/path/to/sound.mp3'],
                    },
                ],
            };

            await TelegramSound.soundProcessing(soundInfo, controller);

            expect(controller.platformOptions.sendFailed).toBe(true);
        });

        it('успешный sendAudio не отмечает sendFailed', async () => {
            jest.spyOn(TelegramRequest.prototype, 'sendAudio').mockResolvedValue({
                ok: true,
                result: { message_id: 200, audio: { file_id: 'a1', duration: 1 } },
            } as never);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: '',
                sounds: [
                    {
                        key: '#sound1#',
                        path: '',
                        sounds: ['/path/to/sound.mp3'],
                    },
                ],
            };

            await TelegramSound.soundProcessing(soundInfo, controller);

            expect(controller.platformOptions.sendFailed).toBeFalsy();
        });

        it('сбой синтеза TTS (getTts → null) отмечает sendFailed', async () => {
            jest.spyOn(YandexSpeechKit.prototype, 'getTts').mockResolvedValue(null);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: 'Озвучь этот текст',
                sounds: [],
            };

            await TelegramSound.soundProcessing(soundInfo, controller);

            expect(controller.platformOptions.sendFailed).toBe(true);
        });

        it('сбой sendVoice после успешного синтеза отмечает sendFailed', async () => {
            jest.spyOn(YandexSpeechKit.prototype, 'getTts').mockResolvedValue({
                fileName: '/tmp/tts.ogg',
                audioData: new ArrayBuffer(8),
            });
            jest.spyOn(TelegramRequest.prototype, 'sendVoice').mockResolvedValue(null as never);

            const soundInfo: ISoundInfo = {
                usedStandardSound: false,
                text: 'Озвучь этот текст',
                sounds: [],
            };

            await TelegramSound.soundProcessing(soundInfo, controller);

            expect(controller.platformOptions.sendFailed).toBe(true);
        });
    });
});
