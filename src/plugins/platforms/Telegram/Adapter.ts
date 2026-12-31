import { Request } from '../../../api/request/Request';
import type { BotController } from '../../../controller/BotController';
import type { AppContext } from '../../../core/AppContext';
import { lazyModule } from '../../../utils/lazyModule';
import { Text } from '../../../utils/standard/Text';
import type { IControllerApi } from '../../../controller';
import type { TEventType } from '../../../core/events';
import type { IMessageRef, IPlatformOperationOutcome } from '../../../core/interfaces/IBot';
import { BasePlatform, EMPTY_QUERY_ERROR } from '../Base/Base';
import { buttonProcessing, getTextButtonTitle } from './Button';
import { cardProcessing } from './Card';
import { soundProcessing } from './Sound';
import { T_TELEGRAM } from './constants';
import type {
    ITelegramContent,
    ITelegramEphemeralMessageParameters,
    ITelegramParams,
    ITelegramMedia,
    TTelegramChatId,
} from './interfaces/ITelegramPlatform';
import {
    TelegramRequest,
    prepareTelegramMessageText,
    TELEGRAM_MESSAGE_MAX_LENGTH,
} from '../API/TelegramRequest';
import type { IAttachment } from '../../../core/interfaces/IAttachment';
import { decodeCallbackData, getMessageAddressParams } from './utils';
import { escapeLogText } from '../../../core/utils/logText';
import {
    getChatText,
    getPlatformRequestData,
    normalizeActionPayload,
    setThisUserToNlu,
    telegramMessageEvent,
    tryParse,
    shouldProcessChatSound,
    verifyPlainSecret,
} from '../Base/utils';
import { queryExampleUserId } from '../Base/queryExampleUserId';

const loadApiFacade = lazyModule(() => require('./apiFacade') as typeof import('./apiFacade'));
const loadAttachments = lazyModule(
    () => require('./attachments') as typeof import('./attachments'),
);
const loadPolling = lazyModule(
    () => require('../Base/polling') as typeof import('../Base/polling'),
);

/** Адрес Bot API (токен дописывается следом). */
const TELEGRAM_API_URL = 'https://api.telegram.org/bot';

/** Сколько секунд Telegram держит запрос getUpdates, если обновлений нет. */
const TELEGRAM_POLLING_TIMEOUT = 25;

/**
 * Ответы getUpdates, после которых повтор бесполезен: 401/404 — неверный токен,
 * 409 — у бота активен вебхук или обновления читает другой процесс.
 */
const TELEGRAM_POLLING_FATAL_STATUSES = new Set([401, 404, 409]);

type ITelegramRequestData = Record<string, unknown> & {
    callbackQueryId?: string;
    callbackAnswered?: boolean;
    chatId?: number | string;
    inlineQueryId?: string;
};

/**
 * Параметр ссылки `t.me/<бот>?start=<параметр>`: Telegram присылает его текстом
 * «/start <параметр>» (в группах — «/start@бот <параметр>»).
 * @param text Текст сообщения
 * @param botUsername Username этого бота (без @), если известен
 * @returns Параметр с исходным регистром или null, если это не переход по ссылке с параметром
 */
function getStartParam(text: string | undefined, botUsername?: string | null): string | null {
    if (!text?.startsWith('/start')) {
        return null;
    }
    const space = text.indexOf(' ');
    const command = space === -1 ? '' : text.slice(0, space);
    if (command !== '/start' && !command.startsWith('/start@')) {
        return null;
    }
    if (command.startsWith('/start@') && botUsername) {
        // Бот с отключённой приватностью видит в группе и команды других ботов:
        // чужой deep link не должен запускать наш сценарий start.
        const mention = command.slice('/start@'.length);
        if (mention.toLowerCase() !== botUsername.toLowerCase()) {
            return null;
        }
    }
    return text.slice(space + 1).trim() || null;
}

/**
 * Адаптер Telegram: принимает апдейт (вебхук или long polling), заполняет
 * `BotController` и отправляет ответ через Bot API. Бизнес-логика остаётся
 * общей с другими платформами.
 *
 * Настройка:
 * - токен получите у [@BotFather](https://t.me/BotFather) и положите в `TELEGRAM_TOKEN`
 *   (или передайте в конструктор);
 * - вебхук: `bot.start()` и `npx umbot webhook telegram <https-url>`;
 * - локально без HTTPS: `bot.startPolling()`.
 *
 * Опции конструктора:
 * - `telegram_parse_mode` — `'HTML'` или `'MarkdownV2'` для текста;
 * - `telegram_webhook_reply` — отвечать телом вебхука вместо `sendMessage`;
 * - `telegram_delete_webhook` — снять вебхук перед запуском polling;
 * - `telegram_bot_username` — username бота для распознавания `/start@бот` в группах.
 *
 * Поддерживает текст, callback- и inline-запросы, reply/inline-клавиатуры,
 * фото и медиагруппы, голос, события сообщений.
 *
 * @see https://core.telegram.org/bots/api
 * @example
 * ```ts
 * // Простейший бот для Telegram, который отвечает на приветствие
 * import { Bot } from 'umbot';
 * import { TelegramAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(new TelegramAdapter('YOUR_BOT_TOKEN'))
 *     .addCommand('start', ['привет'], (_text, ctx) => {
 *         ctx.text = 'Привет! Я твой первый бот для Telegram';
 *     });
 *
 * bot.start('localhost', 3000); // локально; для вебхука нужен публичный HTTPS-URL
 * // или bot.startPolling() — без публичного адреса
 * ```
 *
 * @see Bot
 * @see BotController
 * @see BasePlatform
 *
 * @group Адаптеры платформ
 */
export class TelegramAdapter extends BasePlatform<string | ITelegramContent> {
    /**
     * Идентификатор платформы Telegram.
     */
    platformName = T_TELEGRAM;
    /**
     * Универсальные события, выставляемые адаптером Telegram (для валидации addEvent).
     */
    supportedEvents: readonly TEventType[] = [
        'message',
        'photo',
        'voice',
        'video',
        'document',
        'location',
        'contact',
        'sticker',
        'callback',
        'inline',
        'message_edited',
        'channel_post',
        'start',
    ];
    /**
     * Известные опции адаптера (для предупреждения о неизвестных ключах — см. BasePlatform).
     */
    protected _knownPlatformOptions: readonly string[] = [
        'telegram_webhook_reply',
        'telegram_delete_webhook',
        'telegram_bot_username',
        'telegram_parse_mode',
    ];
    /**
     * Telegram — чат-платформа (не голосовая).
     */
    isVoice = false;
    /**
     * Лимит запросов/сек для входящего rateLimiter (лимит Telegram Bot API).
     */
    limit = 30;
    /**
     * Рассылка через `bot.send()`: Telegram допускает около 30 сообщений в секунду разным
     * пользователям (Bots FAQ), при превышении отвечает 429.
     */
    sendLimit = 30;
    signatureName = 'x-telegram-bot-api-secret-token';

    /**
     * `update_id`, с которого запрашивать обновления long polling; `null` — с начала очереди.
     */
    #pollingOffset: number | null = null;

    /**
     * Обновления приходят через long polling: ответ телом вебхука (webhook-reply)
     * доставить некому, поэтому всё отправляется через API.
     */
    #isPolling = false;

    /**
     * Сигнал текущего сеанса polling: по его остановке адаптер возвращается к ответам вебхука.
     */
    #pollingSignal: AbortSignal | null = null;

    /**
     * Вебхук уже снят опцией `telegram_delete_webhook` — снимается один раз, при первом запросе.
     */
    #webhookDeleted = false;

    /**
     * Username бота, полученный через getMe при старте polling: по нему команда
     * `/start@<бот>` в группе отличается от команды, адресованной другому боту.
     */
    #botUsername: string | null = null;

    /**
     * Username бота уже запрашивался в этом сеансе polling (успешно или нет).
     */
    #botUsernameResolved = false;

    /** @inheritDoc */
    getAttachments(controller: BotController): IAttachment[] {
        return loadAttachments().telegramAttachments(controller);
    }

    /**
     * API-фасад Telegram для `controller.api` (отправка медиа, ответ на
     * callback-кнопку). Подключается ядром через контракт `IPlatformAdapter`.
     * @param controller - Контроллер текущего запроса
     */
    createApi(controller: BotController): IControllerApi | null {
        return loadApiFacade().makeTelegramApi(controller);
    }

    /**
     * Извлекает идентификатор отправленного сообщения из ответа Bot API
     * (`{ok, result: {message_id}}`) — источник ссылки для `bot.sendTo()`.
     * Медиагруппа отвечает массивом сообщений: берём первое.
     * @param result Ответ API Telegram из запроса отправки
     * @returns `message_id` или `null`, если ответ его не содержит
     */
    getSentMessageId(result: unknown): string | number | null {
        const payload = (result as { result?: unknown } | null)?.result;
        const first = Array.isArray(payload) ? payload[0] : payload;
        const id = (first as { message_id?: unknown } | null | undefined)?.message_id;
        // У скрытого (ephemeral) сообщения message_id = 0: обычная ссылка на
        // него не работает (`editEphemeralMessage*`/`deleteEphemeralMessage`),
        // поэтому честный null, а не «валидный» id 0 в MessageHistory.
        return typeof id === 'number' && id > 0 ? id : null;
    }

    /**
     * Предел текста одного сообщения для разбиения длинного ответа.
     * При включённом `telegram_parse_mode` возвращает `0`: разрез ломает
     * HTML/Markdown-сущность, и Telegram отклоняет сообщение целиком.
     * @returns 4096 без разметки или `0`, если делить нельзя
     */
    getMessageTextLimit(): number {
        return this._platformOptions?.telegram_parse_mode ? 0 : TELEGRAM_MESSAGE_MAX_LENGTH;
    }

    /**
     * Изменяет ранее отправленное сообщение (`editMessageText`): новый текст и,
     * если заданы кнопки, inline-клавиатура. Медиа (фото/карточки) редактирование
     * текста не затрагивает.
     * @param ref Ссылка на сообщение
     * @param controller Контроллер с новым текстом и кнопками
     * @param outcome Необязательный результат: ошибка платформы при отказе API
     * @returns Та же ссылка при успехе; `null` при отказе API
     */
    async editMessage(
        ref: IMessageRef,
        controller: BotController,
        outcome?: IPlatformOperationOutcome,
    ): Promise<IMessageRef | null> {
        const telegramApi = new TelegramRequest(controller.appContext);
        const chatId = (ref.chatId ?? ref.userId ?? null) as TTelegramChatId;
        const params: Record<string, unknown> = { message_id: ref.messageId };
        const text = getChatText(controller.text, controller.tts, controller);
        const hasButtons = controller.isButtonsInit() && controller.buttons.buttons.length > 0;
        const keyboard = hasButtons
            ? buttonProcessing(controller.buttons.buttons, this.appContext)
            : null;
        if (!text) {
            // editMessageText требует text: без него API отклоняет запрос, и
            // перерисовать одну inline-клавиатуру было нельзя. Для смены только
            // разметки у Bot API есть отдельный метод.
            if (!keyboard) {
                controller.appContext.logWarn(
                    'TelegramAdapter.editMessage(): не заданы ни текст, ни годные кнопки — менять нечего.',
                );
                return null;
            }
            params.reply_markup = JSON.stringify(keyboard);
            const markup = await telegramApi.call('editMessageReplyMarkup', chatId, params);
            if (!markup) {
                const error = telegramApi.getPlatformError();
                if (error && outcome) {
                    outcome.error = error;
                }
                return null;
            }
            return ref;
        }
        const { text: safeText, parseMode } = prepareTelegramMessageText(
            text,
            this._platformOptions?.telegram_parse_mode as string | undefined,
            this.appContext ?? null,
        );
        params.text = safeText;
        if (parseMode !== undefined) {
            params.parse_mode = parseMode;
        }
        if (keyboard) {
            params.reply_markup = JSON.stringify(keyboard);
        }
        const res = await telegramApi.call('editMessageText', chatId, params);
        if (!res) {
            const error = telegramApi.getPlatformError();
            if (error && outcome) {
                outcome.error = error;
            }
            return null;
        }
        return ref;
    }

    /**
     * Удаляет ранее отправленное сообщение (`deleteMessage`).
     * @param ref Ссылка на сообщение
     * @returns `true`, если Telegram подтвердил удаление
     */
    async deleteMessage(ref: IMessageRef): Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        const telegramApi = new TelegramRequest(this.appContext);
        const res = await telegramApi.call(
            'deleteMessage',
            (ref.chatId ?? ref.userId ?? null) as TTelegramChatId,
            { message_id: ref.messageId },
        );
        return res !== null;
    }

    /**
     * Показывает «печатает» в чате (`sendChatAction` с `action: 'typing'`).
     * Действие живёт ~5 с или до следующего сообщения бота: обновление
     * индикатора на потоке берёт на себя ядро (`Bot.streaming`).
     * @param controller Контроллер с адресом чата (`chatId`/`userId`)
     * @returns `true`, если Telegram подтвердил показ
     */
    async sendTyping(controller: BotController): Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        const chatId = controller.chatId ?? controller.userId;
        if (chatId == null) {
            return false;
        }
        const telegramApi = new TelegramRequest(this.appContext);
        // «Печатает» должен появляться в той же теме форума, что и ответ:
        // без message_thread_id индикатор показывался в General.
        const threadId = getMessageAddressParams(controller)?.message_thread_id;
        const res = await telegramApi.call('sendChatAction', chatId as TTelegramChatId, {
            action: 'typing',
            ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
        });
        return res !== null;
    }

    /**
     * Отправляет скрытое (ephemeral) сообщение: его видит только получатель
     * (Bot API 10.2+, поле `ephemeral_message_parameters` — с 10.3). В отличие от карточек и альбомов, `sendMessage` с
     * `ephemeral_message_parameters` доступен и в группах.
     * @param userId Получатель (числовой id пользователя)
     * @param controllerOrText Контроллер с текстом/кнопками или готовая строка
     * @returns `true`, если Telegram принял сообщение
     */
    async sendEphemeral(
        userId: string | number,
        controllerOrText: BotController | string,
    ): Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        const receiver = Number(userId);
        if (!Number.isSafeInteger(receiver) || receiver <= 0) {
            this.appContext.logWarn(
                'TelegramAdapter.sendEphemeral(): получатель должен быть числовым id пользователя — скрытое сообщение не отправлено.',
            );
            return false;
        }
        const controller = typeof controllerOrText === 'string' ? null : controllerOrText;
        this.#warnEphemeralMedia(controller);
        const text = getChatText(
            typeof controllerOrText === 'string' ? controllerOrText : controllerOrText.text,
            controller?.tts ?? null,
            controller ?? undefined,
        );
        if (!text) {
            this.appContext.logWarn(
                'TelegramAdapter.sendEphemeral(): пустой текст — скрытое сообщение не отправлено.',
            );
            return false;
        }
        // Через platformOptions передаётся адрес проактивной отправки.
        const chatId = controller?.platformOptions.chatId ?? controller?.chatId ?? userId;
        const params = this.#buildEphemeralParams(controller, receiver);
        const res = await new TelegramRequest(this.appContext).sendMessage(
            chatId as TTelegramChatId,
            text,
            params,
        );
        return res !== null;
    }

    /**
     * Параметры скрытого сообщения: адрес, получатель, разметка и клавиатура.
     * @param controller Контроллер или null для простого текста
     * @param receiver Числовой id получателя
     * @returns Параметры sendMessage
     */
    #buildEphemeralParams(controller: BotController | null, receiver: number): ITelegramParams {
        const params: ITelegramParams = {
            ...(controller ? (getMessageAddressParams(controller) ?? {}) : {}),
            ephemeral_message_parameters: { receiver_user_id: receiver },
        };
        const parseMode = this._platformOptions?.telegram_parse_mode as string | undefined;
        if (parseMode) {
            params.parse_mode = parseMode;
        }
        if (controller && controller.isButtonsInit() && controller.buttons.buttons.length > 0) {
            const keyboard = buttonProcessing(controller.buttons.buttons, this.appContext);
            if (keyboard) {
                params.reply_markup = JSON.stringify(keyboard);
            }
        }
        return params;
    }

    /**
     * Предупреждает, что скрытое сообщение не умеет карточки и звуки: в этом
     * вызове они не отправляются (и не уходят публично).
     * @param controller Контроллер скрытого сообщения
     */
    #warnEphemeralMedia(controller: BotController | null): void {
        if (!controller || !this.appContext) {
            return;
        }
        const hasCards = controller.isCardInit() && controller.card.images.length > 0;
        if (!hasCards && !shouldProcessChatSound(controller, this.platformName)) {
            return;
        }
        this.appContext.logWarn(
            'TelegramAdapter.sendEphemeral(): карточки и звуки скрыто не отправляются — уходит только текст с кнопками.',
        );
    }

    /**
     * Параметры скрытого ответа `sendMessage` для флага
     * `platformOptions.ephemeral`. `null` — получатель неизвестен или не
     * пользователь (канал): скрыто отправить нельзя.
     * @param controller Контроллер запроса
     * @returns Параметры получателя или `null`
     */
    #ephemeralMessageParams(controller: BotController): ITelegramEphemeralMessageParameters | null {
        if (controller.platformOptions.ephemeral !== true) {
            return null;
        }
        const receiver = Number(controller.userId);
        return Number.isSafeInteger(receiver) && receiver > 0
            ? { receiver_user_id: receiver }
            : null;
    }

    /**
     * Инициализирует адаптер: вызывает базовую инициализацию и пробрасывает
     * переданный в конструкторе токен в конфигурацию платформы.
     * @param appContext Контекст приложения (конфиги, токены, логгер)
     */
    init(appContext: AppContext): void {
        super.init(appContext);
        if (this._token) {
            const platformToken = appContext.appConfig.tokens[this.platformName];
            if (platformToken) {
                platformToken.token = this._token;
            }
        }
    }

    /**
     * Проверяет, что входящий webhook-запрос принадлежит Telegram.
     * Опознаёт запрос по подписи `x-telegram-bot-api-secret-token` или по
     * наличию числового `update_id`.
     * @param query Входящий webhook-запрос (update)
     * @param headers Заголовки HTTP-запроса (проверяется подпись webhook)
     * @returns `true`, если запрос относится к платформе Telegram
     */
    isPlatformOnQuery(query: ITelegramContent, headers?: Record<string, unknown>): boolean {
        if (headers?.['x-telegram-bot-api-secret-token']) {
            return true;
        }
        if (!query) {
            this.appContext?.logWarn(`TelegramAdapter.isPlatformOnQuery(): ${EMPTY_QUERY_ERROR}`);
            return false;
        }
        // Telegram помечает update_id'ом любой апдейт. Набор известных полей не
        // проверяем: иначе my_chat_member, poll_answer, message_reaction и т.п.
        // получали бы 500, а Telegram ретраил бы их и блокировал очередь обновлений.
        return typeof query.update_id === 'number';
    }

    /**
     * Проверка webhook-запроса от Telegram.
     *
     * Telegram шлёт webhook secret как обычную строку в заголовке
     * `x-telegram-bot-api-secret-token`. Этот secret НЕ совпадает с bot token —
     * он задаётся отдельно при вызове setWebhook(..., {secret_token: 'your-secret'}).
     *
     * Поэтому для проверки используется отдельное поле
     * `appConfig.tokens.telegram.webhookSecret`. Если оно не задано — проверка
     * пропускается (обратная совместимость и webhook без secret).
     *
     * @param query Тело запроса
     * @param headers HTTP-заголовки запроса
     * @returns `true`, если подпись совпадает (или проверка не настроена), иначе `false`
     */
    isCorrectQuery(query: string | ITelegramContent, headers?: Record<string, unknown>): boolean {
        const webhookSecret = this.appContext?.appConfig.tokens[this.platformName]?.webhookSecret;
        // Проверка активна ТОЛЬКО если webhookSecret задан явно — иначе пропускаем
        // (не ломаем polling и webhook без secret_token).
        if (webhookSecret && this.signatureName) {
            return verifyPlainSecret(String(webhookSecret), headers?.[this.signatureName]);
        }
        return true;
    }

    /**
     * Telegram проверяет именно `webhookSecret`, а не токен бота:
     * токен в конструкторе не включает проверку подписи.
     */
    isSignatureCheckEnabled(): boolean {
        return Boolean(
            this.appContext?.appConfig.tokens[this.platformName]?.webhookSecret &&
            this.signatureName,
        );
    }

    /**
     * ID доставки для дедупликации повторов вебхука — `update_id`.
     * В режиме `telegram_webhook_reply` ответ передаётся телом вебхука, но ядро
     * сохраняет его и воспроизводит повтору — дедупликация работает и там.
     * @param query Входящий update
     * @returns `update_id` строкой или `null`
     */
    getDeliveryId(query: ITelegramContent): string | null {
        return typeof query?.update_id === 'number' ? String(query.update_id) : null;
    }

    /**
     * Long polling: запрашивает новые обновления методом `getUpdates`.
     * Telegram держит запрос до 25 секунд, если обновлений нет. Следующий вызов
     * передаёт `offset` — так Telegram считает прежние обновления полученными.
     *
     * Пока у бота есть вебхук, Telegram отвечает 409 и polling останавливается: вебхук
     * не снимается молча, ведь токен может принадлежать production-боту. Снять его при
     * первом запросе можно явно — опцией адаптера `telegram_delete_webhook: true`.
     * @param signal Сигнал остановки polling
     * @returns Обновления, `null` — polling невозможен (нет токена, неверный токен,
     *   активен вебхук или обновления читает другой процесс)
     * @example
     * ```ts
     * bot.use(new TelegramAdapter(process.env.TELEGRAM_TOKEN));
     * await bot.startPolling(); // ядро вызывает getUpdates в цикле
     *
     * // Снять вебхук перед polling (только для бота разработки!)
     * bot.use(new TelegramAdapter(process.env.TELEGRAM_TOKEN, { telegram_delete_webhook: true }));
     * ```
     */
    async getUpdates(signal: AbortSignal): Promise<unknown[] | null> {
        const appContext = this.appContext;
        const token = appContext?.appConfig.tokens[this.platformName]?.token;
        if (!appContext || !token) {
            appContext?.logError(
                'TelegramAdapter.getUpdates(): не задан токен бота (TELEGRAM_TOKEN) — long polling невозможен.',
            );
            return null;
        }
        this.#trackPollingSession(signal);
        if (this._platformOptions?.telegram_delete_webhook === true && !this.#webhookDeleted) {
            const deleted = await this.#deleteWebhook(appContext, token, signal);
            if (!deleted) {
                return null;
            }
        }
        // Повторные вызовы отсекаются внутри метода
        await this.#resolveBotUsername(appContext, token, signal);
        const { POLLING_REQUEST_MARGIN, describePollingError } = loadPolling();
        const request = new Request(appContext);
        request.maxTimeQuery = TELEGRAM_POLLING_TIMEOUT * 1000 + POLLING_REQUEST_MARGIN;
        request.signal = signal;
        request.header = Request.HEADER_JSON;
        request.post = {
            timeout: TELEGRAM_POLLING_TIMEOUT,
            ...(this.#pollingOffset === null ? {} : { offset: this.#pollingOffset }),
        };
        const res = await request.send<{ ok?: boolean; result?: ITelegramContent[] }>(
            `${TELEGRAM_API_URL}${token}/getUpdates`,
        );
        if (!res.status || res.data?.ok !== true) {
            const reason = describePollingError(res);
            if (
                res.httpStatus !== undefined &&
                TELEGRAM_POLLING_FATAL_STATUSES.has(res.httpStatus)
            ) {
                appContext.logError(
                    `TelegramAdapter.getUpdates(): Telegram отклонил getUpdates (${reason}). ` +
                        (res.httpStatus === 409
                            ? 'Polling не работает, пока у бота есть вебхук: удалите его (deleteWebhook или опция адаптера telegram_delete_webhook) либо возьмите для разработки другой токен. ' +
                              'Та же ошибка бывает, когда обновления уже читает другой запущенный экземпляр бота.'
                            : 'Проверьте токен бота (TELEGRAM_TOKEN).'),
                );
                return null;
            }
            throw new Error(reason);
        }
        const updates = Array.isArray(res.data.result) ? res.data.result : [];
        const lastId = updates[updates.length - 1]?.update_id;
        if (typeof lastId === 'number') {
            this.#pollingOffset = lastId + 1;
        }
        return updates;
    }

    /**
     * Отмечает сеанс polling: пока он идёт, webhook-reply выключен. Подписка на сигнал —
     * одна на сеанс, а не на каждый запрос обновлений.
     * @param signal Сигнал сеанса polling
     */
    #trackPollingSession(signal: AbortSignal): void {
        if (this.#pollingSignal === signal) {
            return;
        }
        this.#pollingSignal = signal;
        this.#isPolling = true;
        signal.addEventListener(
            'abort',
            () => {
                if (this.#pollingSignal === signal) {
                    this.#pollingSignal = null;
                    this.#isPolling = false;
                }
            },
            { once: true },
        );
    }

    /**
     * Снимает вебхук бота перед long polling (опция `telegram_delete_webhook`).
     * @param appContext Контекст приложения
     * @param token Токен бота
     * @param signal Сигнал остановки polling
     * @returns `true` — вебхук снят; `false` — токен отклонён (причина в логе)
     */
    async #deleteWebhook(
        appContext: AppContext,
        token: string,
        signal: AbortSignal,
    ): Promise<boolean> {
        const { POLLING_REQUEST_MARGIN, describePollingError } = loadPolling();
        const request = new Request(appContext);
        request.maxTimeQuery = POLLING_REQUEST_MARGIN;
        request.signal = signal;
        const res = await request.send<{ ok?: boolean }>(
            `${TELEGRAM_API_URL}${token}/deleteWebhook`,
        );
        if (!res.status || res.data?.ok !== true) {
            const reason = describePollingError(res);
            if (res.httpStatus === 401 || res.httpStatus === 404) {
                appContext.logError(
                    `TelegramAdapter.getUpdates(): Telegram отклонил deleteWebhook (${reason}). Проверьте токен бота (TELEGRAM_TOKEN).`,
                );
                return false;
            }
            throw new Error(reason);
        }
        this.#webhookDeleted = true;
        appContext.logWarn(
            'TelegramAdapter.getUpdates(): вебхук бота снят (опция telegram_delete_webhook). ' +
                'Чтобы вернуть его, зарегистрируйте заново: npx umbot webhook telegram <https-url>.',
        );
        return true;
    }

    /**
     * Запрашивает username бота методом getMe (один раз за сеанс polling): по нему команда
     * `/start@<бот>` в группе отличается от команды, адресованной другому боту. Сетевая
     * ошибка не считается результатом — попытка повторится на следующем тике polling.
     * @param appContext Контекст приложения
     * @param token Токен бота
     * @param signal Сигнал остановки polling
     */
    async #resolveBotUsername(
        appContext: AppContext,
        token: string,
        signal: AbortSignal,
    ): Promise<void> {
        if (this.#botUsernameResolved) {
            return;
        }
        const { POLLING_REQUEST_MARGIN, describePollingError } = loadPolling();
        const request = new Request(appContext);
        request.maxTimeQuery = POLLING_REQUEST_MARGIN;
        request.signal = signal;
        const res = await request.send<{ ok?: boolean; result?: { username?: string } }>(
            `${TELEGRAM_API_URL}${token}/getMe`,
        );
        if (!res.status) {
            return;
        }
        this.#botUsernameResolved = true;
        const username = res.data?.result?.username;
        if (res.data?.ok === true && username) {
            this.#botUsername = username;
            return;
        }
        appContext.logWarn(
            `TelegramAdapter.getUpdates(): getMe не вернул username (${describePollingError(res)}) — ` +
                'команда /start@<бот> в группах распознаётся по любому имени. Задать его явно можно опцией telegram_bot_username.',
        );
    }

    /**
     * Username этого бота (без @): опция `telegram_bot_username` либо результат getMe
     * при старте polling; `null` — неизвестен, `/start@...` принимается по любому имени.
     * @returns Username бота без символа @ либо `null`
     */
    #getBotUsername(): string | null {
        const option = this._platformOptions?.telegram_bot_username;
        if (typeof option === 'string' && option) {
            return option.replace(/^@/, '');
        }
        return this.#botUsername;
    }

    #setCallbackQuery(query: ITelegramContent, controller: BotController): boolean {
        const cb = query.callback_query;
        if (cb) {
            // `from` обязателен по протоколу Telegram, но в интерфейсе опционален:
            // без него пользователь анонимен — честный null вместо ложного undefined.
            const fromId = cb.from?.id;
            controller.userId =
                typeof fromId === 'number' || typeof fromId === 'string' ? fromId : null;
            controller.eventType = 'callback';
            // callback_data может быть строкой или JSON-строкой. Нормализуем
            // «именную» кнопку: payload 'buy' или {"command":"buy"} превращается
            // в userCommand='buy', чтобы сработал addAction/addCommand (см. Base/utils).
            // Текстовая inline-кнопка с длинным текстом присылает токен — нажатие
            // обрабатываем как ввод текста кнопки. Нестроковые поля из сети
            // считаем пустыми: иначе toLowerCase/JSON.parse роняют запрос в 500.
            const data = typeof cb.data === 'string' ? cb.data : '';
            const buttonTitle = getTextButtonTitle(data, cb.message?.reply_markup);
            if (buttonTitle !== null) {
                controller.userCommand = buttonTitle.toLowerCase().trim();
                controller.originalUserCommand = buttonTitle;
                controller.payload = null;
            } else {
                const rawData = decodeCallbackData(data);
                controller.userCommand = normalizeActionPayload(rawData) || '';
                controller.originalUserCommand = rawData;
                controller.payload = tryParse(rawData || null);
            }
            controller.messageId = cb.message?.message_id ?? null;
            // Сохраняем ID callback-запроса, чтобы потом ответить.
            if (typeof cb.id === 'string' && cb.id) {
                getPlatformRequestData<ITelegramRequestData>(
                    controller,
                    this.platformName,
                ).callbackQueryId = cb.id;
            }
            // В группах отправитель callback и чат, где находится исходное сообщение,
            // различаются. Ответ должен вернуться именно в этот чат.
            const chatId = cb.message?.chat?.id;
            if (chatId !== undefined) {
                getPlatformRequestData<ITelegramRequestData>(controller, this.platformName).chatId =
                    chatId;
                controller.chatId = chatId;
            }
            // Тема исходного сообщения делает ключ разговорной сессии полным:
            // нажатие кнопки в форуме попадает в ту же очередь и состояние, что и текст темы
            controller.threadId = cb.message?.message_thread_id ?? null;
            return true;
        }
        return false;
    }

    #setInlineQuery(query: ITelegramContent, controller: BotController): boolean {
        const iq = query.inline_query;
        if (iq) {
            const fromId = iq.from?.id;
            controller.userId =
                typeof fromId === 'number' || typeof fromId === 'string' ? fromId : null;
            controller.eventType = 'inline';
            const rawQuery = typeof iq.query === 'string' ? iq.query : '';
            controller.userCommand = rawQuery.toLowerCase().trim();
            controller.originalUserCommand = rawQuery;
            if (typeof iq.id === 'string' && iq.id) {
                getPlatformRequestData<ITelegramRequestData>(
                    controller,
                    this.platformName,
                ).inlineQueryId = iq.id;
            }
            return true;
        }
        return false;
    }

    /**
     * Подтверждает уведомление о выборе inline-результата без запуска команд.
     */
    #setChosenInlineResult(query: ITelegramContent, controller: BotController): boolean {
        const result = query.chosen_inline_result;
        if (!result) {
            return false;
        }
        const fromId = result.from?.id;
        controller.userId =
            typeof fromId === 'number' || typeof fromId === 'string' ? fromId : null;
        controller.skipAutoReply = true;
        controller.platformOptions.sendInInit = 'ok';
        return true;
    }

    /**
     * Заполняет контроллер данными из обычного сообщения (query.message).
     */
    #setMessage(
        message: NonNullable<ITelegramContent['message']>,
        controller: BotController,
    ): boolean {
        // Апдейт без chat (или с message:null) — некорректный, отвечаем 200, чтобы
        // Telegram не крутил его повторной доставкой: исключение здесь превращается
        // в 500 и вечный цикл доставки.
        if (!message?.chat) {
            this.appContext?.logWarn(
                'TelegramAdapter.setQueryData(): апдейт message без объекта chat пропущен как некорректный.',
            );
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            return true;
        }
        controller.userId = message.from?.id ?? message.chat.id;
        getPlatformRequestData<ITelegramRequestData>(controller, this.platformName).chatId =
            message.chat.id;
        // Адрес разговора — first-class поле контроллера: из пары «пользователь + чат»
        // ядро строит ключ разговорной сессии, а message_thread_id делает темы
        // форума независимыми разговорами.
        controller.chatId = message.chat.id;
        controller.threadId = message.message_thread_id ?? null;
        // Для медиа текст приходит в caption: команда в подписи к фото должна
        // находиться так же, как обычный текст. Нестроковое поле — битый апдейт:
        // подтверждаем его, но логику не запускаем, иначе Telegram повторяет доставку.
        const rawMessageText = message.text ?? message.caption;
        if (
            rawMessageText !== undefined &&
            rawMessageText !== null &&
            typeof rawMessageText !== 'string'
        ) {
            this.appContext?.logWarn(
                'TelegramAdapter.setQueryData(): у message поле text/caption не строка, апдейт пропущен как некорректный.',
            );
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            return true;
        }
        const messageText = rawMessageText ?? '';
        controller.userCommand = messageText.toLowerCase().trim();
        // || '' — для сообщений без текста (стикер, фото), чтобы поле всегда было строкой.
        controller.originalUserCommand = messageText;
        controller.messageId = message.message_id;
        controller.eventType = telegramMessageEvent(message);
        // Как у MAX: переход по ссылке с параметром — событие start, параметр в payload.
        const startParam = getStartParam(messageText, this.#getBotUsername());
        if (startParam) {
            controller.eventType = 'start';
            controller.payload = startParam;
        }

        // Данные пользователя берём у отправителя (from), а не у чата: в группах
        // chat.username — это публичный юзернейм группы, а не человека.
        const sender = message.from ?? message.chat;
        // Пустого thisUser не записываем — иначе каждый запрос аллоцировал бы
        // объект Nlu без пользы (см. setThisUserToNlu).
        setThisUserToNlu(controller, {
            username: sender.username || null,
            first_name: sender.first_name || null,
            last_name: sender.last_name || null,
        });
        return true;
    }

    /**
     * Заполняет контроллер данными из поста в канале (channel_post / edited_channel_post).
     * Для каналов «пользователь» — сам канал, поэтому `userId = chat.id`.
     */
    #setPost(
        post: NonNullable<ITelegramContent['channel_post']>,
        controller: BotController,
    ): boolean {
        // Апдейт без chat или с нестроковым текстом — битый: подтверждаем 200
        // без логики, иначе Telegram повторяет его бесконечно.
        if (!post?.chat) {
            this.appContext?.logWarn(
                'TelegramAdapter.setQueryData(): channel_post без объекта chat пропущен как некорректный.',
            );
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            return true;
        }
        const rawText = post.text ?? post.caption;
        if (rawText !== undefined && rawText !== null && typeof rawText !== 'string') {
            this.appContext?.logWarn(
                'TelegramAdapter.setQueryData(): у channel_post поле text/caption не строка, апдейт пропущен как некорректный.',
            );
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            return true;
        }
        controller.userId = post.chat.id;
        controller.chatId = post.chat.id ?? null;
        controller.threadId = post.message_thread_id ?? null;
        // В канале текст поста с медиа тоже приходит в caption.
        const postText = rawText ?? '';
        controller.userCommand = postText.toLowerCase().trim();
        controller.originalUserCommand = postText;
        controller.messageId = post.message_id;
        controller.eventType = 'channel_post';
        return true;
    }

    /**
     * Разбирает update Telegram и наполняет контроллер данными: сообщение,
     * callback-запрос, пост канала, редактирование, inline-запрос и т.д.
     * @param query Входящий webhook-запрос (update)
     * @param controller Контроллер приложения
     * @returns `true`, если запрос успешно разобран
     */
    setQueryData(query: ITelegramContent, controller: BotController): boolean {
        if (!this.appContext) {
            return false;
        }
        if (!query) {
            controller.platformOptions.error = `TelegramAdapter.setQueryData(): ${EMPTY_QUERY_ERROR}`;
            return false;
        }
        controller.requestObject = query;

        // Кейс 1: обычное сообщение
        if (query.message !== undefined) {
            return this.#setMessage(query.message, controller);
        }
        // Кейс 2: callback_query (нажатие на inline-кнопку)
        if (query.callback_query) {
            return this.#setCallbackQuery(query, controller);
        }
        // Кейс 3: сообщение в канале
        if (query.channel_post) {
            return this.#setPost(query.channel_post, controller);
        }

        // Кейс 4: отредактированное сообщение. Идёт через #setMessage, а не #setPost:
        // это действие того же человека в том же чате, и userId должен совпадать
        // с исходным сообщением (иначе в группе редактирование уходило под ID группы).
        if (query.edited_message) {
            const res = this.#setMessage(query.edited_message, controller);
            // Редактирование — отдельное событие поверх содержимого сообщения:
            // 'message_edited' важнее 'photo'/'voice'/... для обработчиков addEvent.
            controller.eventType = 'message_edited';
            return res;
        }

        // Кейс 5: отредактированный пост в канале
        if (query.edited_channel_post) {
            const res = this.#setPost(query.edited_channel_post, controller);
            controller.eventType = 'message_edited';
            return res;
        }

        // Кейс 6: inline query
        if (query.inline_query) {
            return this.#setInlineQuery(query, controller);
        }
        if (query.chosen_inline_result) {
            return this.#setChosenInlineResult(query, controller);
        }

        // Кейс 7: остальные типы апдейтов (my_chat_member, chat_member, poll_answer,
        // message_reaction, my_chat_join_request и др.). Отвечать на них нечем, но
        // и ошибкой это не является: вернув false, мы отдавали Telegram 500, а он
        // повторял тот же апдейт снова и снова.
        // sendInInit подтверждает апдейт сразу, до бизнес-логики: иначе на каждый
        // служебный апдейт срабатывали бы middleware и fallback-команда
        // (skipAutoReply глушит только отправку ответа, но не сам запуск логики).
        controller.skipAutoReply = true;
        controller.platformOptions.sendInInit = 'ok';
        this.appContext?.log(
            `TelegramAdapter.setQueryData(): апдейт update_id=${escapeLogText(query.update_id)} не содержит поддерживаемого события. Ответ не отправляется.`,
        );
        return true;
    }

    /**
     * Отвечает на inline-запрос одной безопасной текстовой статьёй.
     */
    async #answerInlineQuery(
        telegramApi: TelegramRequest,
        inlineQueryId: string,
        text: string,
    ): Promise<void> {
        if (!text) {
            this.appContext?.logWarn(
                'TelegramAdapter.getContent(): inline-ответ не содержит текста. Результаты не будут добавлены.',
            );
            await telegramApi.answerInlineQuery(inlineQueryId, []);
            return;
        }
        const responseText = Text.resize(text, 4096);
        await telegramApi.answerInlineQuery(inlineQueryId, [
            {
                type: 'article',
                id: 'umbot-response',
                title: Text.resize(text, 64),
                input_message_content: { message_text: responseText },
            },
        ]);
    }

    /**
     * Собирает адрес темы, `reply_markup` и режим разметки для исходящего сообщения.
     *
     * @param controller Контроллер текущего запроса
     * @returns Параметры сообщения Telegram
     */
    #buildMessageParams(controller: BotController): ITelegramParams {
        const params: ITelegramParams = getMessageAddressParams(controller) ?? {};
        const hasButtons = controller.isButtonsInit() && controller.buttons.buttons.length > 0;
        const keyboard = hasButtons
            ? buttonProcessing(controller.buttons.buttons, this.appContext)
            : null;
        if (keyboard) {
            params.reply_markup = JSON.stringify(keyboard);
        } else if (controller.isButtonsInit() && controller.buttons.isRemove) {
            // Reply-клавиатура Telegram «прилипает» к чату и живёт до явного снятия.
            // Пустой список кнопок платформе не отправляется, поэтому без remove()
            // убрать её было нечем — она висела у пользователя навсегда.
            params.reply_markup = JSON.stringify({ remove_keyboard: true });
        }
        // Разметка выключена по умолчанию: пользовательский текст с символами
        // HTML иначе приводит к ошибке Telegram "can't parse entities".
        const parseMode = this._platformOptions?.telegram_parse_mode as string | undefined;
        if (parseMode) {
            params.parse_mode = parseMode;
        }
        return params;
    }

    /**
     * Отвечает на callback-кнопку (снимает «часики» в клиенте Telegram).
     */
    async #answerCallback(
        controller: BotController,
        telegramApi: TelegramRequest,
        requestData: ITelegramRequestData,
    ): Promise<void> {
        if (controller.platformOptions.isProactive === true || requestData.callbackAnswered) {
            return;
        }
        const callbackQueryId =
            requestData.callbackQueryId ?? controller.platformOptions.callbackQueryId;
        if (!callbackQueryId) {
            return;
        }
        const notificationText = controller.platformOptions.callbackNotificationText
            ? Text.resize(controller.platformOptions.callbackNotificationText, 200)
            : undefined;
        const res = await telegramApi.answerCallbackQuery(
            callbackQueryId,
            notificationText,
            false,
            undefined,
            0,
        );
        if (res) {
            // Флаг монотонный: выставляется только в true после успешного ответа.
            // eslint-disable-next-line require-atomic-updates
            requestData.callbackAnswered = true;
        }
    }

    /**
     * Отправляет текст сообщения, если он есть; в противном случае предупреждает,
     * что Telegram не принимает пустое сообщение — и текст, и клавиатура не уйдут.
     *
     * @param controller Контроллер приложения
     * @param telegramApi Клиент Telegram API
     * @param chatId Идентификатор чата
     * @param params Параметры сообщения (reply_markup, parse_mode)
     * @param hasOtherContent Что ещё задано в ответе: кнопки, карточки, звуки
     */
    async #sendText(
        controller: BotController,
        telegramApi: TelegramRequest,
        chatId: TTelegramChatId,
        params: ITelegramParams,
        hasOtherContent: { buttons: boolean; cards: boolean; sounds: boolean },
    ): Promise<void> {
        // Если заполнен только tts (общая логика писалась под голосовую платформу),
        // используем его как текст: иначе Telegram не получал вообще ничего.
        const text = getChatText(controller.text, controller.tts, controller);
        const ephemeral = this.#ephemeralMessageParams(controller);
        // Флаг скрытости без числового получателя (канал, битый id) — отправлять
        // публично нельзя: деградация видимости была бы утечкой, поэтому отказ.
        if (controller.platformOptions.ephemeral === true && !ephemeral) {
            this.appContext?.logError(
                'TelegramAdapter.getContent(): запрошен скрытый ответ, но получатель неизвестен или не является пользователем — сообщение не отправлено (публично не отправляется).',
            );
            controller.platformOptions.sendFailed = true;
            return;
        }
        if (text) {
            this.checkSendResult(
                controller,
                await telegramApi.sendMessage(chatId, text, {
                    ...params,
                    ...(ephemeral ? { ephemeral_message_parameters: ephemeral } : {}),
                }),
            );
            return;
        }
        const hasKeyboard = hasOtherContent.buttons || params.reply_markup;
        if (hasKeyboard || (!hasOtherContent.cards && !hasOtherContent.sounds)) {
            const isRemove = controller.isButtonsInit() && controller.buttons.isRemove;
            if (!this.appContext?.diagnostics) {
                this.appContext?.logWarn(
                    'TelegramAdapter.getContent(): ответ не содержит ни текста, ни tts. ' +
                        'Telegram не принимает пустое сообщение, поэтому ни текст, ни клавиатура отправлены не будут.' +
                        (isRemove
                            ? ' Для снятия клавиатуры через buttons.remove() ответ должен содержать текст.'
                            : ''),
                );
            }
        }
        if (!hasOtherContent.cards && !hasOtherContent.sounds) {
            // Карточек и звуков не будет — пользователю не уходит ничего. Отмечаем
            // недоставку: send()/broadcast() обязаны видеть это как failure, а не «ok».
            this.markEmptyResponse(controller);
            this.checkSendResult(controller, null);
        }
    }

    /**
     * Отправляет карточки media group'ой, если они заданы.
     */
    async #sendCards(
        controller: BotController,
        telegramApi: TelegramRequest,
        chatId: TTelegramChatId,
        hasCards: boolean,
    ): Promise<void> {
        // Проверяем isCardInit(), чтобы не инстанцировать Card (и вложенный Buttons)
        // на каждый запрос, когда карточки не используются — как и в остальных адаптерах.
        if (!hasCards) {
            return;
        }
        const media: ITelegramMedia[] | null = await controller.card.getCards(
            cardProcessing,
            controller,
        );
        if (media) {
            this.checkSendResult(
                controller,
                await telegramApi.sendMediaGroup(
                    chatId,
                    media,
                    getMessageAddressParams(controller),
                ),
            );
        }
    }

    /**
     * Отправляет звуки. Не создаём экземпляр Sound через геттер, если звуки не
     * использовались. Сбой слоя звука (исключение БД при getSoundInDB, API
     * SpeechKit) не должен ронять весь ответ — текст и карточки уже отправлены;
     * деградируем с warn. Недоставка отмечается: ответ из одного звука при сбое
     * не должен считаться доставленным (результаты API-отправок проверяет
     * soundProcessing).
     */
    async #sendSounds(controller: BotController, hasSounds: boolean): Promise<void> {
        if (!hasSounds) {
            return;
        }
        try {
            await controller.sound.getSounds(controller.tts, soundProcessing, controller);
        } catch (e) {
            this.appContext?.logError(
                `TelegramAdapter.getContent(): ошибка обработки звука, звук не отправлен. Текст ошибки: "${e instanceof Error ? e.message : String(e)}"`,
                { error: e },
            );
            // eslint-disable-next-line require-atomic-updates -- флаг монотонный: выставляется только в true
            controller.platformOptions.sendFailed = true;
        }
    }

    /**
     * Отправляет обычный ответ Telegram с текстом, карточками, звуками и кнопками.
     */
    async #sendChatContent(
        controller: BotController,
        telegramApi: TelegramRequest,
        requestData: ITelegramRequestData,
    ): Promise<void> {
        const params = this.#buildMessageParams(controller);
        // Адресат проактивной отправки — аргумент send()/sendTo() (в options.chatId,
        // его ставит sendTo и ручная отправка): chatId входящего запроса принадлежит
        // чату этого запроса, а не получателю, и для рассылки сбрасывается.
        const chatId = (
            controller.platformOptions.isProactive
                ? (controller.platformOptions.chatId ?? controller.userId)
                : (requestData.chatId ?? controller.userId)
        ) as TTelegramChatId;

        await this.#answerCallback(controller, telegramApi, requestData);

        // Проверяем isCardInit()/isSoundInit(), чтобы не инстанцировать Card и Sound
        // (и вложенный Buttons) на каждый запрос, когда они не используются —
        // как и в остальных адаптерах.
        const hasCards = controller.isCardInit() && controller.card.images.length > 0;
        const hasSounds = shouldProcessChatSound(controller, this.platformName);
        const hasButtons = controller.isButtonsInit() && controller.buttons.buttons.length > 0;

        // BasePlatform.send() резервирует один слот лимита на вызов send();
        // текст, карточка и звуки — отдельные обращения к Bot API, поэтому
        // остальные части заранее занимают следующие слоты рассылки.
        if (controller.platformOptions.isProactive === true) {
            const hasText = Boolean(getChatText(controller.text, controller.tts, controller));
            const apiCalls = [hasText, hasCards, hasSounds].filter(Boolean).length;
            if (apiCalls > 1) {
                this.consumeSendLimit(apiCalls - 1);
            }
        }

        await this.#sendText(controller, telegramApi, chatId, params, {
            buttons: hasButtons,
            cards: hasCards,
            sounds: hasSounds,
        });
        // Скрытый ответ поддержан только для текста (sendMessage с
        // ephemeral_message_parameters): альбомы и звуки Bot API так отправить
        // нельзя, а публичная отправка скрытого ответа была бы утечкой.
        if (controller.platformOptions.ephemeral === true) {
            if (hasCards || hasSounds) {
                this.appContext?.logError(
                    'TelegramAdapter.getContent(): скрытый (ephemeral) ответ не поддерживает карточки и звуки — они не отправлены (публично не отправляются).',
                );
                controller.platformOptions.sendFailed = true;
            }
            return;
        }
        await this.#sendCards(controller, telegramApi, chatId, hasCards);
        await this.#sendSounds(controller, hasSounds);
    }

    /**
     * Формирует и отправляет ответ Telegram: текст, карточки (media group),
     * звуки, кнопки; при необходимости — inline-ответ или webhook-reply.
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook ('ok' либо конверт webhook-reply)
     */
    getContent(
        controller: BotController,
    ): string | Record<string, unknown> | Promise<string | Record<string, unknown>> {
        // Без автоответа отвечать нечем — без промиса и без async-кадра.
        return controller.skipAutoReply ? 'ok' : this.#sendContent(controller);
    }

    /**
     * Отправляет ответ в API платформы (часть {@link getContent}).
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook ('ok' либо конверт webhook-reply)
     */
    async #sendContent(controller: BotController): Promise<string | Record<string, unknown>> {
        const telegramApi = new TelegramRequest(controller.appContext);
        const requestData = getPlatformRequestData<ITelegramRequestData>(
            controller,
            this.platformName,
        );
        if (requestData.inlineQueryId && !controller.platformOptions.isProactive) {
            // Как и обычный ответ: если заполнен только tts, отдаём его текстом,
            // иначе inline-результат уходил пустым.
            await this.#answerInlineQuery(
                telegramApi,
                requestData.inlineQueryId,
                getChatText(controller.text, controller.tts, controller),
            );
            return 'ok';
        }
        // Webhook-reply (opt-in: `new TelegramAdapter(token, { telegram_webhook_reply: true })`):
        // Telegram может выполнить ОДИН метод сам по телу webhook-ответа
        // ({method: 'sendMessage', ...}) — экономит исходящий POST. Механика
        // grammy-style: включается явно, срабатывает один раз на запрос и только
        // для простого текстового ответа без карточек/звуков/callback/inline —
        // всё сложное уходит штатным POST-путём.
        const webhookReply = this.#buildWebhookReply(controller, requestData);
        if (webhookReply) {
            return webhookReply;
        }
        await this.#sendChatContent(controller, telegramApi, requestData);
        return 'ok';
    }

    /**
     * Собирает тело webhook-reply для Telegram, если режим включён и ответ простой.
     *
     * Возвращает JSON-конверт `{method: 'sendMessage', ...}` для тела webhook-ответа
     * либо null (ответ уйдёт обычным POST к Bot API). Текст проходит ту же
     * обрезку по лимиту 4096 (со снятием parse_mode при сокращении), что и
     * `TelegramRequest.sendMessage`: webhook-ответ не получает ответа API,
     * и отклонённое из-за длины сообщение пропало бы молча.
     */
    #buildWebhookReply(
        controller: BotController,
        requestData: ITelegramRequestData,
    ): Record<string, unknown> | null {
        if (
            this._platformOptions?.telegram_webhook_reply !== true ||
            this.#isPolling ||
            controller.platformOptions.isProactive ||
            // Скрытый ответ собирается только обычным POST: конверт webhook-reply
            // не несёт ephemeral_message_parameters — ответ ушёл бы публично.
            controller.platformOptions.ephemeral === true
        ) {
            return null;
        }
        // Callback-запросы требуют answerCallbackQuery — Telegram сам их не
        // исполняет через webhook-тело (нужен отдельный ответ на сам callback).
        // Сверяем по обоим источникам ID, как это делает #sendChatContent:
        // иначе ID из platformOptions пропускал webhook-путь, спиннер кнопки
        // оставался висеть без answerCallbackQuery.
        if (requestData.callbackQueryId ?? controller.platformOptions.callbackQueryId) {
            return null;
        }
        const hasCards = controller.isCardInit() && controller.card.images.length > 0;
        const hasSounds = shouldProcessChatSound(controller, this.platformName);
        if (hasCards || hasSounds) {
            return null;
        }
        const text = getChatText(controller.text, controller.tts, controller);
        if (!text) {
            return null;
        }
        const params = this.#buildMessageParams(controller);
        const { text: safeText, parseMode } = prepareTelegramMessageText(
            text,
            params.parse_mode,
            this.appContext ?? null,
        );
        if (parseMode === undefined) {
            delete params.parse_mode;
        } else {
            params.parse_mode = parseMode;
        }
        return {
            method: 'sendMessage',
            chat_id: requestData.chatId ?? controller.userId,
            text: safeText,
            ...(params as Record<string, unknown>),
        };
    }

    /**
     * @deprecated Совместимый legacy-шим; классификация идёт по полю `isVoice` экземпляра.
     */
    static isVoice(): boolean {
        return false;
    }

    /**
     * Формирует пример webhook-запроса Telegram для локального тестирования (BotTest).
     * @param query Текст команды пользователя
     * @param userId Идентификатор пользователя (`chat.id`)
     * @param count Номер сообщения (подставляется в update_id и message_id)
     * @returns Заготовка update-запроса в формате webhook Telegram
     */
    getQueryExample(query: string, userId: string, count: number): Record<string, unknown> {
        return {
            // update_id обязателен: isPlatformOnQuery распознаёт Telegram по этому полю
            update_id: count,
            message: {
                chat: {
                    id: queryExampleUserId(userId, this.platformName, (m) =>
                        this.appContext?.logWarn(m),
                    ),
                },
                text: query,
                message_id: count,
            },
        };
    }
}
