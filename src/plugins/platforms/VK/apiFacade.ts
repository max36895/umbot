/**
 * API-фасад VK для `controller.api`.
 *
 * Даёт бизнес-логике доступ к «горячим» возможностям платформы без ручного
 * конструирования `VkRequest`. Фасад создаётся лениво при первом обращении к
 * `ctx.api` — на запросах без API-вызовов объект не аллоцируется.
 */

import type { BotController, IControllerApi, TApiMethod } from '../../../controller';
import type { TOutgoingDocument } from '../../../core/interfaces/IOutgoingDocument';
import { VkRequest } from '../API/VkRequest';
import { getPlatformRequestData } from '../Base/utils';
import { basename } from 'node:path';
import { Text } from '../../../utils/standard/Text';
import { T_VK } from './constants';

/**
 * Технические данные VK-адаптера, которые использует фасад.
 */
type IVkApiData = Record<string, unknown> & {
    peerId?: number | string;
    eventId?: string;
    callbackAnswered?: boolean;
};

const VK_SUPPORTED: readonly TApiMethod[] = ['sendPhoto', 'sendDocument', 'answerCallback'];

/** Приводит ответ VK к универсальному Record. */
function toRecord(result: object | null): Record<string, unknown> | null {
    return result === null ? null : (result as unknown as Record<string, unknown>);
}

/**
 * Загружает документ в VK: getUploadServer → upload → save.
 *
 * @param client Клиент VK
 * @param peer Получатель (сервер загрузки выдаётся для конкретного диалога)
 * @param file Путь или File
 * @returns Attachment документа или `null`
 */
async function uploadVkDocument(
    client: VkRequest,
    peer: string | number,
    file: string | File,
): Promise<string | null> {
    const uploadServer = await client.docsGetMessagesUploadServer(peer, 'doc');
    if (!uploadServer?.upload_url) {
        return null;
    }
    const { getVkDocAttachment } = require('./Sound') as typeof import('./Sound');
    const upload = await client.upload(uploadServer.upload_url, file);
    return upload?.file
        ? getVkDocAttachment(
              await client.docsSave(
                  upload.file,
                  typeof file === 'string' ? basename(file) || 'document' : file.name,
              ),
          )
        : null;
}

/**
 * Отправляет фото в VK: uploadServer → upload (поле `photo`) → save → messages.send.
 *
 * @param request Фабрика клиента VK
 * @param peer Получатель
 * @param image Путь, URL (скачан заранее) или File изображения
 * @param caption Подпись
 * @returns Ответ messages.send или `null`
 */
async function sendVkPhoto(
    request: () => VkRequest,
    peer: () => string | number,
    image: string | File,
    caption?: string,
): Promise<Record<string, unknown> | null> {
    const uploadServer = await request().photosGetMessagesUploadServer(peer());
    if (!uploadServer?.upload_url) {
        return null;
    }
    // Сервер загрузки фото VK принимает файл только в поле `photo`.
    const upload = await request().upload(uploadServer.upload_url, image, 'photo');
    if (!upload?.photo || upload.server === undefined || upload.server === null || !upload.hash) {
        return null;
    }
    const saved = await request().photosSaveMessagesPhoto(
        upload.photo,
        String(upload.server),
        upload.hash,
    );
    const first = Array.isArray(saved) ? saved[0] : null;
    if (!first?.id) {
        return null;
    }
    return toRecord(
        await request().messagesSend(peer(), caption ?? '', {
            attachments: [`photo${first.owner_id}_${first.id}`],
        }),
    );
}

/**
 * Отправляет исходящий документ с кэшем токена VK.
 *
 * @param controller Контроллер текущего запроса
 * @param peer Получатель
 * @param file Источник документа
 * @returns `true`, если документ доставлен
 */
async function sendVkOutgoingDocument(
    controller: BotController,
    peer: string | number,
    file: TOutgoingDocument,
): Promise<boolean> {
    const client = new VkRequest(controller.appContext);
    if (!client.token) {
        return false;
    }
    const { sendUploadedDocument } =
        require('../Base/outgoingDocument') as typeof import('../Base/outgoingDocument');
    return sendUploadedDocument(
        controller.appContext,
        file,
        [T_VK, client.token, String(peer)],
        async (input) => {
            const token =
                typeof input === 'string' ? input : await uploadVkDocument(client, peer, input);
            if (!token) {
                return { sent: false };
            }
            const result = await client.messagesSend(peer, file.caption ?? '', {
                attachments: [token],
            });
            const reload =
                result === null && typeof input === 'string' && client.isLastRequestRejected();
            return { sent: result !== null, token, reload };
        },
    );
}

/**
 * Создаёт API-фасад VK для контроллера.
 *
 * Фото и документы загружаются через штатную трёхшаговую схему VK
 * (getUploadServer → upload → save) и отправляются как attachment; URL
 * предварительно скачивается безопасным загрузчиком.
 *
 * Публично реэкспортируется из umbot/plugins.
 */
export function makeVkApi(controller: BotController): IControllerApi {
    const request = (): VkRequest => new VkRequest(controller.appContext);
    const peerId = (): string | number =>
        getPlatformRequestData<IVkApiData>(controller, T_VK).peerId ?? controller.userId ?? 0;
    return {
        async sendPhoto(
            image: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            const { resolveUploadFile } =
                require('../Base/uploadFile') as typeof import('../Base/uploadFile');
            const file = await resolveUploadFile(controller, image, { fallbackName: 'image.jpg' });
            if (!file) {
                return null;
            }
            return sendVkPhoto(request, peerId, file, params?.caption);
        },
        async sendDocument(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            const { resolveUploadFile } =
                require('../Base/uploadFile') as typeof import('../Base/uploadFile');
            const uploadFile = await resolveUploadFile(controller, file, {
                fallbackName: 'document.bin',
            });
            if (!uploadFile) {
                return null;
            }
            const attachment = await uploadVkDocument(request(), peerId(), uploadFile);
            if (!attachment) {
                return null;
            }
            return toRecord(
                await request().messagesSend(peerId(), params?.caption ?? '', {
                    attachments: [attachment],
                }),
            );
        },
        async sendOutgoingDocument(file): Promise<boolean> {
            const peer = peerId();
            return peer ? sendVkOutgoingDocument(controller, peer, file) : false;
        },
        async sendAudio(): Promise<Record<string, unknown> | null> {
            controller.appContext?.logWarn(
                'controller.api.sendAudio(): VK голосовые сообщения требуют отдельного flow загрузки (docs.save с типом audio_message) и не поддерживаются фасадом. Используйте VkRequest напрямую.',
            );
            return null;
        },
        async sendVideo(): Promise<Record<string, unknown> | null> {
            controller.appContext?.logWarn(
                'controller.api.sendVideo(): VK video.save требует owner_id и не входит в фасад. Используйте VkRequest напрямую.',
            );
            return null;
        },
        async answerCallback(text: string): Promise<Record<string, unknown> | null> {
            const data = getPlatformRequestData<IVkApiData>(controller, T_VK);
            if (!data.eventId) {
                controller.appContext?.logWarn(
                    'controller.api.answerCallback(): у текущего запроса VK нет event_id — callback-кнопка не была нажата.',
                );
                return null;
            }
            // Адаптер после обработки подтверждает событие сам; повторный ответ
            // на тот же event_id не нужен — помечаем только после успешного ответа.
            const result = await request().sendMessageEvent(
                controller.userId as number,
                data.eventId,
                { type: 'show_snackbar', text: Text.resize(text, 90) },
                data.peerId as number,
            );
            if (result) {
                data.callbackAnswered = true;
            }
            return toRecord(result);
        },
        can(method: TApiMethod): boolean {
            return (VK_SUPPORTED as readonly string[]).includes(method);
        },
    };
}
