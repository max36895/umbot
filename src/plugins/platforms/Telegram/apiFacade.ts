/**
 * API-фасад Telegram для `controller.api`.
 *
 * Даёт бизнес-логике доступ к «горячим» возможностям платформы (отправить
 * медиа, ответить на callback-кнопку) без ручного конструирования
 * `TelegramRequest`. Фасад создаётся лениво при первом обращении к
 * `ctx.api` — на запросах без API-вызовов объект не аллоцируется.
 */

import type { BotController, IControllerApi, TApiMethod } from '../../../controller';
import type { IRequestSend } from '../../../api/interfaces/IRequest';
import type { TOutgoingDocument } from '../../../core/interfaces/IOutgoingDocument';
import { TelegramRequest } from '../API/TelegramRequest';
import { getPlatformRequestData, tryParse } from '../Base/utils';
import { T_TELEGRAM } from './constants';
import type { ITelegramParams } from './interfaces/ITelegramPlatform';
import { getMessageAddressParams } from './utils';

/**
 * Технические данные Telegram-адаптера, которые использует фасад.
 */
type ITgApiData = Record<string, unknown> & {
    callbackQueryId?: string;
    callbackAnswered?: boolean;
    chatId?: number | string;
    inlineQueryId?: string;
};

const TG_SUPPORTED: readonly TApiMethod[] = [
    'sendPhoto',
    'sendDocument',
    'sendAudio',
    'sendVideo',
    'answerCallback',
];

const INVALID_DOCUMENT_TOKEN_REASONS = new Set([
    'bad request: wrong file identifier/http url specified',
    'bad request: wrong remote file id specified',
    'bad request: wrong remote file identifier specified',
    'bad request: file reference expired',
]);

/**
 * Отправляет исходящий документ в Telegram с кэшем токена.
 *
 * @param controller Контроллер текущего запроса
 * @param chatId Получатель
 * @param file Источник документа
 * @returns `true`, если документ доставлен
 */
async function sendTelegramOutgoingDocument(
    controller: BotController,
    chatId: string | number,
    file: TOutgoingDocument,
): Promise<boolean> {
    const client = new TelegramRequest(controller.appContext);
    if (!client.token) {
        return false;
    }
    const { sendUploadedDocument } =
        require('../Base/outgoingDocument') as typeof import('../Base/outgoingDocument');
    // Документ — ответ на текущий запрос: тема форума и цитирование идут из
    // адреса запроса, иначе файл уходил в General.
    const address = getMessageAddressParams(controller);
    return sendUploadedDocument(
        controller.appContext,
        file,
        [T_TELEGRAM, client.token],
        async (input) => {
            const params: ITelegramParams = { ...(address ?? {}) };
            if (file.caption) {
                params.caption = file.caption;
            }
            const result = await client.sendDocument(chatId, input, params);
            const reload =
                result === null &&
                typeof input === 'string' &&
                isInvalidDocumentToken(client.getPlatformError()?.cause);
            return {
                sent: result !== null,
                token: result?.result?.document?.file_id,
                reload,
            };
        },
    );
}

/** Проверяет явный отказ Bot API по идентификатору файла. */
function isInvalidDocumentToken(cause: unknown): boolean {
    const failure = cause as IRequestSend<unknown> | undefined;
    if (failure?.httpStatus !== 400 || !failure.errorBody) {
        return false;
    }
    const description = tryParse(failure.errorBody)?.description;
    if (typeof description !== 'string') {
        return false;
    }
    const reason = description.toLowerCase();
    return (
        INVALID_DOCUMENT_TOKEN_REASONS.has(reason) ||
        reason.startsWith('bad request: wrong remote file id specified: ') ||
        reason.startsWith('bad request: wrong remote file identifier specified: ')
    );
}

/**
 * Отвечает на callback-кнопку текущего запроса.
 *
 * @param controller Контроллер текущего запроса
 * @param text Текст ответа
 * @param showAlert Показать всплывающее окно вместо уведомления
 * @returns Ответ API или `null`, если кнопка не нажималась
 */
async function answerTelegramCallback(
    controller: BotController,
    text: string,
    showAlert?: boolean,
): Promise<Record<string, unknown> | null> {
    const requestData = getPlatformRequestData<ITgApiData>(controller, T_TELEGRAM);
    const callbackQueryId =
        requestData.callbackQueryId ?? controller.platformOptions.callbackQueryId ?? null;
    if (!callbackQueryId) {
        controller.appContext?.logWarn(
            'controller.api.answerCallback(): у текущего запроса Telegram нет callback_query_id — кнопка не была нажата.',
        );
        return null;
    }
    const result = await new TelegramRequest(controller.appContext).answerCallbackQuery(
        callbackQueryId,
        text,
        showAlert === true,
        undefined,
        0,
    );
    if (result) {
        requestData.callbackAnswered = true;
    }
    return result === null ? null : (result as unknown as Record<string, unknown>);
}

/**
 * Создаёт API-фасад Telegram для контроллера.
 *
 * Публично реэкспортируется из umbot/plugins.
 */
export function makeTelegramApi(controller: BotController): IControllerApi {
    const request = (): TelegramRequest => new TelegramRequest(controller.appContext);
    const chatId = (): string | number | null =>
        getPlatformRequestData<ITgApiData>(controller, T_TELEGRAM).chatId ??
        controller.userId ??
        null;
    // Без chat_id Telegram отклонит запрос «chat_id is empty» — сразу честный
    // null с warn вместо отправки заведомо битого запроса.
    const requireChatId = (): string | number | null => {
        const id = chatId();
        if (id === null) {
            controller.appContext?.logWarn(
                'controller.api (telegram): у текущего запроса нет chat_id — отправка невозможна. Метод вызван вне контекста диалога (рассылка/инициализация)?',
            );
        }
        return id;
    };
    // Ответы Telegram API (ITelegramResult) не имеют индексной сигнатуры —
    // приводим к Record для универсального типа фасада.
    const toRecord = (result: object | null): Record<string, unknown> | null =>
        result === null ? null : (result as unknown as Record<string, unknown>);
    // Адрес ответа (тема форума и цитирование) — тот же, что у обычного
    // текстового ответа: медиа не должно уходить в General.
    const mediaParams = (caption: string | undefined): ITelegramParams => {
        const params: ITelegramParams = { ...(getMessageAddressParams(controller) ?? {}) };
        if (caption) {
            params.caption = caption;
        }
        return params;
    };
    return {
        async sendPhoto(
            image: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            const id = requireChatId();
            return id === null
                ? null
                : toRecord(
                      await request().sendPhoto(
                          id as string,
                          image,
                          params?.caption ?? null,
                          getMessageAddressParams(controller),
                      ),
                  );
        },
        async sendDocument(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            const id = requireChatId();
            return id === null
                ? null
                : toRecord(
                      await request().sendDocument(
                          id as string,
                          file,
                          mediaParams(params?.caption),
                      ),
                  );
        },
        async sendOutgoingDocument(file): Promise<boolean> {
            const id = requireChatId();
            return id === null ? false : sendTelegramOutgoingDocument(controller, id, file);
        },
        async sendAudio(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            const id = requireChatId();
            return id === null
                ? null
                : toRecord(
                      await request().sendAudio(id as string, file, mediaParams(params?.caption)),
                  );
        },
        async sendVideo(
            file: string,
            params?: { caption?: string },
        ): Promise<Record<string, unknown> | null> {
            const id = requireChatId();
            return id === null
                ? null
                : toRecord(
                      await request().sendVideo(id as string, file, mediaParams(params?.caption)),
                  );
        },
        async answerCallback(
            text: string,
            showAlert?: boolean,
        ): Promise<Record<string, unknown> | null> {
            return answerTelegramCallback(controller, text, showAlert);
        },
        can(method: TApiMethod): boolean {
            return (TG_SUPPORTED as readonly string[]).includes(method);
        },
    };
}
