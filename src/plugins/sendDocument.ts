import type { BotController } from '../controller/BotController';
import type { TOutgoingDocument } from '../core/interfaces/IOutgoingDocument';
import { BotUnsupportedError } from '../core/utils/errors';

export type { TOutgoingDocument } from '../core/interfaces/IOutgoingDocument';

/**
 * Отправляет документ в текущий диалог. При подключённой БД Telegram, VK и MAX
 * переиспользуют токен для повторной отправки. Viber принимает публичный URL с размером.
 *
 * @param controller Контроллер текущего запроса
 * @param file Источник документа и параметры отправки
 * @returns `true`, если платформа приняла документ, иначе `false`
 * @throws `BotUnsupportedError` Платформа не поддерживает документы или выбранный источник
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { sendDocument } from 'umbot/plugins';
 *
 * const bot = new Bot();
 * bot.addCommand('отчёт', ['отчёт'], async (_, ctx) => {
 *     if (await sendDocument(ctx, { path: './report.pdf' })) {
 *         ctx.skipAutoReply = true;
 *     }
 * });
 * ```
 */
export async function sendDocument(
    controller: BotController,
    file: TOutgoingDocument,
): Promise<boolean> {
    const api = controller.api;
    if (!api?.sendOutgoingDocument) {
        throw new BotUnsupportedError(
            `sendDocument(): платформа "${controller.appType}" не поддерживает отправку документов.`,
        );
    }
    return api.sendOutgoingDocument(file);
}
