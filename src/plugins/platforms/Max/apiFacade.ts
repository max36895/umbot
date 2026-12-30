/**
 * API-фасад MAX для `controller.api`.
 *
 * Даёт бизнес-логике доступ к «горячим» возможностям платформы без ручного
 * конструирования `MaxRequest`. Фасад создаётся лениво при первом обращении к
 * `ctx.api` — на запросах без API-вызовов объект не аллоцируется.
 */

import type { BotController, IControllerApi, TApiMethod } from '../../../controller';
import { Text } from '../../../utils/standard/Text';
import { MaxRequest } from '../API/MaxRequest';
import type {
    IMaxAudio,
    IMaxCard,
    IMaxFile,
    IMaxParams,
    IMaxVideo,
} from '../API/interfaces/IMaxAppApi';
import { getPlatformRequestData } from '../Base/utils';
import { T_MAX_APP } from './constants';

/**
 * Технические данные MAX-адаптера, которые использует фасад.
 */
type IMaxApiData = Record<string, unknown> & {
    callbackId?: string;
    chatId?: number;
    /** Обработчик уже подтвердил callback вручную — адаптер не шлёт повторный /answers. */
    callbackAnswered?: boolean;
};

const MAX_SUPPORTED: readonly TApiMethod[] = [
    'sendPhoto',
    'sendDocument',
    'sendAudio',
    'sendVideo',
    'answerCallback',
];

/** Что отправителю медиа нужно от фасада: контроллер, клиент, получатель и его тип. */
interface IMaxSendContext {
    controller: BotController;
    request: () => MaxRequest;
    recipient: () => string | number;
    recipientType: () => 'chat' | 'user';
}

type TMaxSendType = 'image' | 'audio' | 'file' | 'video';

/** Запасные имена для URL без расширения — resolveUploadFile добавит расширение из имени. */
const MAX_UPLOAD_FALLBACK_NAMES: Record<TMaxSendType, string> = {
    image: 'image.jpg',
    audio: 'audio.mp3',
    video: 'video.mp4',
    file: 'file.bin',
};

/**
 * Создаёт отправителя вложения MAX: upload → messagesSend с токеном.
 *
 * Изображение по URL отправляется ссылкой (`payload.url`) без промежуточной
 * загрузки; остальные типы и локальные файлы загружаются через `/uploads`.
 *
 * Тип вложения обязан совпадать с типом загрузки: токен видео — это
 * видео-токен, токен файла — файловый. Mismatch MAX отклоняет.
 *
 * @param context Клиент, получатель и тип получателя текущего запроса
 * @returns Отправитель медиа
 */
function makeSendUploaded(
    context: IMaxSendContext,
): (file: string, type: TMaxSendType, caption?: string) => Promise<Record<string, unknown> | null> {
    return async (file, type, caption) => {
        let attachment: IMaxCard | IMaxAudio | IMaxVideo | IMaxFile;
        if (type === 'image' && Text.isUrl(file)) {
            attachment = { type: 'image', payload: { url: file } };
        } else {
            const { resolveUploadFile } =
                require('../Base/uploadFile') as typeof import('../Base/uploadFile');
            const source = await resolveUploadFile(context.controller, file, {
                fallbackName: MAX_UPLOAD_FALLBACK_NAMES[type],
            });
            if (!source) {
                return null;
            }
            // Перегрузки MaxRequest.upload разделяют string и File; в фасаде
            // source имеет объединённый тип, поэтому выбор ветки нужен для типов.
            const upload =
                typeof source === 'string'
                    ? await context.request().upload(source, type)
                    : await context.request().upload(source, type);
            if (!upload?.token) {
                return null;
            }
            const attachmentsByType: Record<
                TMaxSendType,
                IMaxCard | IMaxAudio | IMaxVideo | IMaxFile
            > = {
                image: { type: 'image', payload: { token: upload.token } },
                audio: { type: 'audio', payload: { token: upload.token } },
                video: { type: 'video', payload: { token: upload.token } },
                file: { type: 'file', payload: { token: upload.token } },
            };
            attachment = attachmentsByType[type];
        }
        const params: IMaxParams = { attachments: [attachment] };
        return context
            .request()
            .messagesSend(context.recipient(), caption ?? '', params, context.recipientType());
    };
}

/**
 * Создаёт API-фасад MAX для контроллера.
 *
 * Медиа загружаются через `POST /uploads` (token) и отправляются вложением;
 * изображение по URL отправляется ссылкой в `payload.url` без загрузки.
 *
 * Публично реэкспортируется из umbot/plugins.
 */
export function makeMaxApi(controller: BotController): IControllerApi {
    const request = (): MaxRequest => new MaxRequest(controller.appContext);
    const data = (): IMaxApiData => getPlatformRequestData<IMaxApiData>(controller, T_MAX_APP);
    const recipient = (): string | number => data().chatId ?? controller.userId ?? 0;
    const recipientType = (): 'chat' | 'user' => (data().chatId !== undefined ? 'chat' : 'user');
    const sendUploaded = makeSendUploaded({ controller, request, recipient, recipientType });
    return {
        async sendPhoto(
            image: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            return sendUploaded(image, 'image', params?.caption);
        },
        async sendDocument(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            return sendUploaded(file, 'file', params?.caption);
        },
        async sendOutgoingDocument(file): Promise<boolean> {
            const id = recipient();
            const type = recipientType();
            const client = request();
            if (!id || !client.token) {
                return false;
            }
            const { sendUploadedDocument } =
                require('../Base/outgoingDocument') as typeof import('../Base/outgoingDocument');
            return sendUploadedDocument(
                controller.appContext,
                file,
                [T_MAX_APP, client.token],
                async (input) => {
                    const token =
                        typeof input === 'string'
                            ? input
                            : (await client.upload(input, 'file'))?.token;
                    if (!token) {
                        return { sent: false };
                    }
                    const result = await client.messagesSend(
                        id,
                        file.caption ?? '',
                        {
                            attachments: [{ type: 'file', payload: { token } }],
                        },
                        type,
                    );
                    const reload =
                        result === null &&
                        typeof input === 'string' &&
                        client.isLastRequestRejected();
                    return { sent: result !== null, token, reload };
                },
            );
        },
        async sendAudio(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            return sendUploaded(file, 'audio', params?.caption);
        },
        async sendVideo(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            return sendUploaded(file, 'video', params?.caption);
        },
        async answerCallback(text: string): Promise<Record<string, unknown> | null> {
            const data = getPlatformRequestData<IMaxApiData>(controller, T_MAX_APP);
            if (!data.callbackId) {
                controller.appContext?.logWarn(
                    'controller.api.answerCallback(): у текущего запроса MAX нет callback_id — кнопка не была нажата.',
                );
                return null;
            }
            // dialogId включает очередь «не чаще 2 callback-ответов/сек на диалог»
            // в MaxRequest.answerCallback — без неё MAX отвечает 429 на быстрые
            // повторные нажатия (контракт платформы, см. AGENTS.md §9).
            // Ключ диалога — как в адаптере (chatId ?? userId): в личке chatId
            // не заполняется, и без userId очередь не включалась вовсе.
            const response = await request().answerCallback(
                data.callbackId,
                text,
                null,
                data.chatId ?? controller.userId ?? undefined,
            );
            if (response) {
                data.callbackAnswered = true;
            }
            return response;
        },
        can(method: TApiMethod): boolean {
            return (MAX_SUPPORTED as readonly string[]).includes(method);
        },
    };
}
