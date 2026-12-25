import type { AppContext } from '../AppContext';
import type { BotController } from '../../controller';
import type { TAppType } from '../interfaces/IAppContext';
import type {
    IBroadcastOptions,
    IBroadcastResult,
    IMessageDestination,
    IMessageRef,
    IPlatformOperationOutcome,
    ISendMessage,
    ISendToOptions,
} from '../interfaces/IBot';
import { BotBadRequestError, BotUnsupportedError } from './errors';
import { escapeLogText } from './logText';
import { StreamingReply, IStreamingReplyOptions } from './StreamingReply';

/**
 * Сколько отправок bot.broadcast ведёт одновременно: темп задаёт лимит адаптера (sendLimit),
 * а параллельность нужна, чтобы задержка сети не снижала его.
 */
const BROADCAST_CONCURRENCY = 10;

/**
 * Поля `platformOptions`, которые перезаписывает проактивная отправка. После
 * `bot.send(userId, ctx)`/`bot.sendTo(..., ctx)` контроллер текущего запроса
 * должен вернуться к прежнему состоянию: иначе ответ turn'а не захватывает свой
 * `sentMessageId` (`checkSendResult` не перезаписывает занятое поле), а
 * `sendFailed` проактивной отправки красит ответ пользователю как недоставленный.
 */
interface IOutboundStateSnapshot {
    sentMessageId: string | number | undefined;
    sentMessageRef: Partial<IMessageRef> | undefined;
    sendFailed: boolean | undefined;
    emptyResponse: boolean | undefined;
    responseSent: boolean | undefined;
}

/**
 * Внутренний признак результата проактивной отправки. Ссылка на сообщение
 * возвращается отдельно: `failed` отличает отказ платформы от успешной
 * доставки без ID сообщения — последняя даёт `null` как ref, но не ошибку.
 */
export interface ISendToOutcome {
    /** Признак отказа: адаптера нет, получатель не задан или `send` вернул `false`. */
    failed: boolean;
}

/**
 * Запоминает состояние отправки контроллера перед проактивной отправкой.
 * @param controller Контроллер сообщения
 * @returns Снимок полей
 */
function snapshotOutboundState(controller: BotController): IOutboundStateSnapshot {
    const options = controller.platformOptions;
    return {
        sentMessageId: options.sentMessageId,
        sentMessageRef: options.sentMessageRef,
        sendFailed: options.sendFailed,
        emptyResponse: options.emptyResponse,
        responseSent: options.responseSent,
    };
}

/**
 * Возвращает контроллеру состояние, бывшее до проактивной отправки.
 * @param controller Контроллер сообщения
 * @param snapshot Снимок из {@link snapshotOutboundState}
 */
function restoreOutboundState(controller: BotController, snapshot: IOutboundStateSnapshot): void {
    const options = controller.platformOptions;
    if (snapshot.sentMessageId === undefined) {
        delete options.sentMessageId;
    } else {
        options.sentMessageId = snapshot.sentMessageId;
    }
    if (snapshot.sentMessageRef === undefined) {
        delete options.sentMessageRef;
    } else {
        options.sentMessageRef = snapshot.sentMessageRef;
    }
    if (snapshot.sendFailed === undefined) {
        delete options.sendFailed;
    } else {
        options.sendFailed = snapshot.sendFailed;
    }
    if (snapshot.emptyResponse === undefined) {
        delete options.emptyResponse;
    } else {
        options.emptyResponse = snapshot.emptyResponse;
    }
    if (snapshot.responseSent === undefined) {
        delete options.responseSent;
    } else {
        options.responseSent = snapshot.responseSent;
    }
}

/** Прежние поля адресации replyTo в `platformOptions`. */
interface IReplyToOptionsState {
    readonly replyToMessageId: string | number | undefined;
    readonly replyToMessageIdScope: 'platform' | 'conversation' | undefined;
}

/**
 * Применяет цель `replyTo` к временным полям отправки и возвращает прежние.
 * @param options Поля отправки контроллера
 * @param replyTo Цель ответа или undefined
 * @returns Прежние `replyToMessageId` и `replyToMessageIdScope`
 */
function applyReplyToOptions(
    options: BotController['platformOptions'],
    replyTo: IMessageRef | undefined,
): IReplyToOptionsState {
    const previous = {
        replyToMessageId: options.replyToMessageId,
        replyToMessageIdScope: options.replyToMessageIdScope,
    };
    if (replyTo === undefined) {
        delete options.replyToMessageId;
        delete options.replyToMessageIdScope;
        return previous;
    }
    options.replyToMessageId = replyTo.messageId;
    if (replyTo.messageIdScope === undefined) {
        delete options.replyToMessageIdScope;
    } else {
        options.replyToMessageIdScope = replyTo.messageIdScope;
    }
    return previous;
}

/**
 * Возвращает поля `replyTo` после отправки.
 * @param options Поля отправки контроллера
 * @param previous Прежние значения из {@link applyReplyToOptions}
 */
function restoreReplyToOptions(
    options: BotController['platformOptions'],
    previous: IReplyToOptionsState,
): void {
    if (previous.replyToMessageId === undefined) {
        delete options.replyToMessageId;
    } else {
        options.replyToMessageId = previous.replyToMessageId;
    }
    if (previous.replyToMessageIdScope === undefined) {
        delete options.replyToMessageIdScope;
    } else {
        options.replyToMessageIdScope = previous.replyToMessageIdScope;
    }
}

/**
 * Колбек создания контроллера: класс контроллера приложения (`Bot.#getBotController`,
 * с учётом `initBotController`) известен только `Bot`, поэтому создание приходит снаружи.
 */
export interface IOutboundSenderHooks {
    /** Создаёт контроллер для сборки сообщения `ISendMessage` */
    createController: () => BotController;
}

/**
 * Проактивные исходящие сообщения: отправка пользователю (`Bot.send`) и рассылка
 * (`Bot.broadcast`) через адаптер платформы с учётом её лимита отправок (sendLimit).
 *
 * Внутренний класс ядра: создаётся только `Bot` и передаётся в `StreamingReply`,
 * поэтому его тип виден в публичных декларациях.
 */
export class OutboundSender {
    readonly #appContext: AppContext;
    readonly #hooks: IOutboundSenderHooks;

    constructor(appContext: AppContext, hooks: IOutboundSenderHooks) {
        this.#appContext = appContext;
        this.#hooks = hooks;
    }

    /** Сообщает об отказе до вызова адаптера, сохраняя исходный return/throw. */
    #reportFailure(
        platform: string,
        recipient: string | number | undefined,
        error: unknown,
        legacy = false,
    ): void {
        const diagnostics = this.#appContext.diagnostics;
        if (diagnostics) {
            const host = diagnostics.create(platform, 'outbound');
            if (recipient !== undefined) {
                host.recipient = recipient;
            }
            diagnostics.error(host, 'outbound', error, 'outbound.failed', legacy);
        }
    }

    /**
     * Отправляет сообщение пользователю через адаптер платформы — см. `Bot.send`.
     * Адресат — личный диалог: тема (`threadId`) контроллера текущего запроса не
     * наследуется, явная тема задаётся только через `sendTo`.
     * @param userId ID пользователя, которому нужно отправить сообщение
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }` или контроллер
     * @param platform Платформа, на которую необходимо отправить запрос
     * @returns `'ok'` у встроенных чат-платформ либо `false`
     */
    async send(
        userId: string | number,
        controllerOrText: BotController | string | ISendMessage,
        platform: TAppType,
    ): Promise<unknown | boolean> {
        const adapter = this.#appContext.platforms?.[platform];
        if (!adapter) {
            this.#reportFailure(
                platform,
                userId,
                new BotUnsupportedError('Адаптер не подключён'),
                true,
            );
            // Молчаливый false здесь превращал бы рассылки «в никуда»: опечатка
            // в имени платформы оставалась бы незамеченной ни в логе, ни в результате.
            this.#appContext.logWarn(
                `Bot.send(): адаптер платформы "${platform}" не подключён — сообщение не отправлено.`,
            );
            return false;
        }
        const message =
            typeof controllerOrText === 'object' && !('platformOptions' in controllerOrText)
                ? this.#buildMessage(controllerOrText)
                : controllerOrText;
        // Контроллер текущего запроса после send() продолжает turn: его поля
        // отправки (sentMessageId, sendFailed) не должны описывать проактивную
        // отправку — их читает ответ turn'а и MessageHistory.
        const controller =
            typeof message === 'object' && message !== null && 'platformOptions' in message
                ? (message as BotController)
                : null;
        const snapshot = controller ? snapshotOutboundState(controller) : null;
        const diagnostics = this.#appContext.diagnostics;
        try {
            if (diagnostics) {
                return await diagnostics.operation(
                    platform,
                    userId,
                    () => adapter.send(userId, message),
                    typeof message === 'object' ? diagnostics.host(message) : undefined,
                );
            }
            return await adapter.send(userId, message);
        } finally {
            if (controller && snapshot) {
                restoreOutboundState(controller, snapshot);
            }
        }
    }

    /**
     * Рассылка одного сообщения многим пользователям через {@link send} — см. `Bot.broadcast`.
     * @param userIds Получатели
     * @param message Текст или фабрика сообщения
     * @param platform Платформа
     * @param options `onResult(userId, ok)` — вызывается после каждой отправки
     * @returns Кому доставлено (`sent`) и кому нет (`failed`)
     */
    async broadcast(
        userIds: readonly (string | number)[],
        message:
            | string
            | ISendMessage
            | ((userId: string | number) => BotController | string | ISendMessage),
        platform: TAppType,
        options: IBroadcastOptions = {},
    ): Promise<IBroadcastResult> {
        const diagnostics = this.#appContext.diagnostics;
        const broadcastHost = diagnostics?.create(platform, 'outbound');
        const result: IBroadcastResult = { sent: [], failed: [] };
        // При отсутствии адаптера предупреждаем один раз за рассылку.
        const hasAdapter = !!this.#appContext.platforms?.[platform];
        if (!hasAdapter && userIds.length > 0) {
            this.#appContext.logWarn(
                `Bot.broadcast(): адаптер платформы "${platform}" не подключён — рассылка не отправлена.`,
            );
        }
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < userIds.length) {
                const userId = userIds[next++] as string | number;
                let ok = false;
                try {
                    const content = typeof message === 'function' ? message(userId) : message;
                    if (hasAdapter || this.#appContext.platforms?.[platform]) {
                        ok =
                            (await (diagnostics && broadcastHost
                                ? diagnostics.run(broadcastHost, () =>
                                      this.send(userId, content, platform),
                                  )
                                : this.send(userId, content, platform))) !== false;
                    }
                } catch (e) {
                    this.#appContext.logError(
                        // Идентификатор из payload: перенос строки не должен подменять строки лога.
                        `Bot.broadcast(): не удалось отправить сообщение пользователю "${escapeLogText(userId)}": ${(e as Error).message}`,
                        { error: e },
                    );
                }
                (ok ? result.sent : result.failed).push(userId);
                try {
                    await options.onResult?.(userId, ok);
                } catch (e) {
                    this.#appContext.logError(
                        // Идентификатор из внешнего списка: перенос строки не должен подменять строки лога.
                        `Bot.broadcast(): ошибка в onResult для пользователя "${escapeLogText(userId)}": ${(e as Error).message}`,
                        { error: e },
                    );
                }
            }
        };
        const workers = Math.min(BROADCAST_CONCURRENCY, userIds.length);
        await Promise.all(Array.from({ length: workers }, worker));
        if (broadcastHost) {
            diagnostics?.emit(broadcastHost, 'broadcast.end', {
                sent: result.sent.length,
                failed: result.failed.length,
            });
        }
        return result;
    }

    /**
     * Собирает ссылку на доставленное сообщение из адреса `sendTo()` и уточнений
     * адаптера (`sentMessageId`, `sentMessageRef`). Уточнённый адрес главнее:
     * фактический `chatId` важнее `userId`, по которому платформа открыла DM.
     * @param destination Адрес отправки
     * @param controller Контроллер отправленного сообщения
     * @returns Ссылка или `null`, если адаптер не вернул идентификатор
     */
    #buildSentRef(destination: IMessageDestination, controller: BotController): IMessageRef | null {
        const options = controller.platformOptions;
        const sentRef = options.sentMessageRef;
        // getSentMessageRef может вернуть messageId вместо getSentMessageId:
        // адаптер, уточняющий адрес, часто уже разобрал ответ API.
        const messageId = options.sentMessageId ?? sentRef?.messageId;
        if (messageId === undefined) {
            return null;
        }
        const ref: IMessageRef = { platform: destination.platform, messageId };
        if (destination.userId !== undefined) {
            ref.userId = destination.userId;
        }
        if (destination.chatId !== undefined) {
            ref.chatId = destination.chatId;
        }
        if (destination.threadId !== undefined) {
            ref.threadId = destination.threadId;
        }
        if (sentRef) {
            if (sentRef.userId !== undefined) {
                ref.userId = sentRef.userId;
            }
            if (sentRef.chatId !== undefined) {
                ref.chatId = sentRef.chatId;
            }
            if (sentRef.threadId !== undefined) {
                ref.threadId = sentRef.threadId;
            }
            if (sentRef.messageIdScope !== undefined) {
                ref.messageIdScope = sentRef.messageIdScope;
            }
        }
        return ref;
    }

    /**
     * Отправляет сообщение по адресу — см. `Bot.sendTo`. Ссылку на доставленное
     * сообщение собирает из `platformOptions.sentMessageId`, который адаптер
     * записывает через `checkSendResult` (`getSentMessageId`).
     *
     * @param destinationOrController Адрес (платформа и получатель) или контроллер
     *   текущего запроса — адрес берётся из него (чат диалога, не отправитель)
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }` или контроллер
     * @param options `replyTo` — сообщение, на которое отвечаем
     * @returns Ссылка на доставленное сообщение; `null`, если адаптера нет,
     *   платформа отклонила отправку или адаптер не вернул идентификатор сообщения
     */
    async sendTo(
        destinationOrController: IMessageDestination | BotController,
        controllerOrText: BotController | string | ISendMessage,
        options: ISendToOptions = {},
    ): Promise<IMessageRef | null> {
        return this.#sendTo(destinationOrController, controllerOrText, options);
    }

    /**
     * То же, что {@link sendTo}, но заполняет `outcome.failed`: `StreamingReply`
     * по нему отличает отказ платформы от успешной доставки без ID сообщения.
     * @param destinationOrController Адрес или контроллер текущего запроса
     * @param controllerOrText Текст, сообщение или контроллер
     * @param outcome Результат отправки: `failed` — платформа отказала
     * @param options `replyTo` — сообщение, на которое отвечаем
     * @returns Ссылка на доставленное сообщение или `null`
     */
    async sendToWithOutcome(
        destinationOrController: IMessageDestination | BotController,
        controllerOrText: BotController | string | ISendMessage,
        outcome: ISendToOutcome,
        options: ISendToOptions = {},
    ): Promise<IMessageRef | null> {
        outcome.failed = false;
        return this.#sendTo(destinationOrController, controllerOrText, options, outcome);
    }

    /**
     * Общая реализация `sendTo`: при переданном `outcome` отмечает отказ платформы.
     * @param destinationOrController Адрес или контроллер текущего запроса
     * @param controllerOrText Текст, сообщение или контроллер
     * @param options `replyTo` — сообщение, на которое отвечаем
     * @param outcome Необязательный результат отправки
     * @returns Ссылка на доставленное сообщение или `null`
     */
    async #sendTo(
        destinationOrController: IMessageDestination | BotController,
        controllerOrText: BotController | string | ISendMessage,
        options: ISendToOptions,
        outcome?: ISendToOutcome,
    ): Promise<IMessageRef | null> {
        const destination = this.#destinationOf(destinationOrController);
        const adapter = this.#appContext.platforms?.[destination.platform];
        if (!adapter) {
            if (outcome) {
                outcome.failed = true;
            }
            this.#reportFailure(
                destination.platform,
                destination.userId ?? destination.chatId,
                new BotUnsupportedError('Адаптер не подключён'),
                true,
            );
            this.#appContext.logError(
                `Bot.sendTo(): адаптер платформы "${destination.platform}" не подключён — сообщение не отправлено.`,
            );
            return null;
        }
        const recipient = destination.userId ?? destination.chatId;
        if (recipient === undefined) {
            if (outcome) {
                outcome.failed = true;
            }
            this.#reportFailure(
                destination.platform,
                undefined,
                new BotBadRequestError('Не указан получатель'),
                true,
            );
            this.#appContext.logError(
                `Bot.sendTo(): в адресе платформы "${destination.platform}" нет userId и chatId — отправить некому.`,
            );
            return null;
        }
        const controller = this.#buildMessage(controllerOrText);
        const platformOptions = controller.platformOptions;
        // sendTo — проактивная отправка на чужом/текущем контроллере: после неё
        // ответ исходного turn'а не должен видеть чужой sentMessageId/sendFailed.
        const snapshot = snapshotOutboundState(controller);
        const previousChatId = platformOptions.chatId;
        const previousThreadId = platformOptions.threadId;
        const previousReplyTo = applyReplyToOptions(platformOptions, options.replyTo);
        const previousControllerThreadId = controller.threadId;
        if (destination.chatId !== undefined) {
            platformOptions.chatId = destination.chatId;
        } else {
            delete platformOptions.chatId;
        }
        // Явная тема адреса: `BasePlatform.send()` сохраняет её и очищает тему
        // входящего запроса, если адрес темы не задан.
        if (destination.threadId !== undefined) {
            platformOptions.threadId = destination.threadId;
            controller.threadId = destination.threadId;
        } else {
            delete platformOptions.threadId;
            controller.threadId = null;
        }
        delete platformOptions.sentMessageId;
        delete platformOptions.sentMessageRef;
        try {
            const diagnostics = this.#appContext.diagnostics;
            const result = await (diagnostics
                ? diagnostics.operation(
                      destination.platform,
                      recipient,
                      () => adapter.send(recipient, controller),
                      'platformOptions' in destinationOrController
                          ? diagnostics.host(destinationOrController)
                          : diagnostics.addressHost(destinationOrController),
                  )
                : adapter.send(recipient, controller));
            return this.#acceptSentReference(destination, controller, result, outcome);
        } finally {
            Object.assign(controller, { threadId: previousControllerThreadId });
            restoreOutboundState(controller, snapshot);
            if (previousChatId === undefined) {
                delete platformOptions.chatId;
            } else {
                platformOptions.chatId = previousChatId;
            }
            if (previousThreadId === undefined) {
                delete platformOptions.threadId;
            } else {
                platformOptions.threadId = previousThreadId;
            }
            restoreReplyToOptions(platformOptions, previousReplyTo);
        }
    }

    /**
     * Обрабатывает отказ отправки и проверяет наличие ссылки в ответе адаптера.
     * @param destination Адрес отправки
     * @param controller Контроллер отправленного сообщения
     * @param result Результат адаптера
     * @param outcome Необязательный результат: `failed` выставляется при отказе
     * @returns Ссылка или `null`
     */
    #acceptSentReference(
        destination: IMessageDestination,
        controller: BotController,
        result: unknown,
        outcome?: ISendToOutcome,
    ): IMessageRef | null {
        if (result === false) {
            if (outcome) {
                outcome.failed = true;
            }
            this.#appContext.logWarn(
                `Bot.sendTo(): платформа "${destination.platform}" отклонила отправку ` +
                    `(адаптер выставил sendFailed).`,
            );
            return null;
        }
        const ref = this.#buildSentRef(destination, controller);
        if (!ref) {
            this.#appContext.logWarn(
                `Bot.sendTo(): адаптер "${destination.platform}" не вернул идентификатор ` +
                    'сообщения (реализуйте getSentMessageId/getSentMessageRef) — ' +
                    'ссылку вернуть нельзя.',
            );
            return null;
        }
        return ref;
    }

    /**
     * Отправляет сообщение с цитированием — см. `Bot.replyTo`.
     * @param ref Ссылка на сообщение, на которое отвечаем
     * @param controllerOrText Текст, сообщение или контроллер
     * @returns Ссылка на доставленное сообщение или `null` (см. {@link sendTo})
     */
    replyTo(
        ref: IMessageRef,
        controllerOrText: BotController | string | ISendMessage,
    ): Promise<IMessageRef | null> {
        return this.sendTo(ref, controllerOrText, { replyTo: ref });
    }

    /**
     * Изменяет доставленное сообщение — см. `Bot.editMessage`. Неподдерживающая
     * платформа получает исключение, а не `null`: молчаливого успеха нет.
     * @param ref Ссылка на сообщение
     * @param controllerOrText Новый текст, сообщение или контроллер
     * @param outcome Необязательный результат: адаптер пишет ошибку платформы
     *   при отказе API (использует `StreamingReply` для паузы `retryAfterMs`)
     * @returns Ссылка на изменённое сообщение; `null`, если платформа не смогла
     */
    async editMessage(
        ref: IMessageRef,
        controllerOrText: BotController | string | ISendMessage,
        outcome?: IPlatformOperationOutcome,
    ): Promise<IMessageRef | null> {
        const adapter = this.#appContext.platforms?.[ref.platform];
        if (!adapter || !adapter.editMessage) {
            const error = new BotUnsupportedError(
                `Bot.editMessage(): платформа "${ref.platform}" не поддерживает редактирование ` +
                    'сообщений (адаптер не реализовал editMessage).',
            );
            this.#reportFailure(ref.platform, ref.chatId ?? ref.userId, error);
            throw error;
        }
        if (ref.chatId === undefined && ref.userId === undefined) {
            const error = new BotBadRequestError(
                'Bot.editMessage(): в IMessageRef нет chatId и userId — адрес сообщения неизвестен.',
            );
            this.#reportFailure(ref.platform, ref.chatId ?? ref.userId, error);
            throw error;
        }
        const controller = this.#buildMessage(controllerOrText);
        if (outcome) {
            outcome.error = null;
        }
        const previousUserId = controller.userId;
        const previousChatId = controller.chatId;
        const previousThreadId = controller.threadId;
        try {
            if (ref.userId !== undefined) {
                controller.userId = ref.userId;
            }
            if (ref.chatId !== undefined) {
                controller.chatId = ref.chatId;
            }
            if (ref.threadId !== undefined) {
                controller.threadId = ref.threadId;
            }
            const diagnostics = this.#appContext.diagnostics;
            const updated = await (diagnostics
                ? diagnostics.operation(
                      ref.platform,
                      ref.chatId ?? ref.userId,
                      () => adapter.editMessage!(ref, controller, outcome),
                      diagnostics.host(controller),
                  )
                : adapter.editMessage(ref, controller, outcome));
            if (updated === null) {
                this.#appContext.logWarn(
                    `Bot.editMessage(): платформа "${ref.platform}" не смогла изменить сообщение ` +
                        `${String(ref.messageId)}.`,
                );
            }
            return updated;
        } finally {
            Object.assign(controller, {
                userId: previousUserId,
                chatId: previousChatId,
                threadId: previousThreadId,
            });
        }
    }

    /**
     * Удаляет доставленное сообщение — см. `Bot.deleteMessage`. Неподдерживающая
     * платформа получает исключение, а не `false`: молчаливого успеха нет.
     * @param ref Ссылка на сообщение
     * @returns `true`, если платформа подтвердила удаление
     */
    async deleteMessage(ref: IMessageRef): Promise<boolean> {
        const adapter = this.#appContext.platforms?.[ref.platform];
        if (!adapter || !adapter.deleteMessage) {
            const error = new BotUnsupportedError(
                `Bot.deleteMessage(): платформа "${ref.platform}" не поддерживает удаление ` +
                    'сообщений (адаптер не реализовал deleteMessage).',
            );
            this.#reportFailure(ref.platform, ref.chatId ?? ref.userId, error);
            throw error;
        }
        if (ref.chatId === undefined && ref.userId === undefined) {
            const error = new BotBadRequestError(
                'Bot.deleteMessage(): в IMessageRef нет chatId и userId — адрес сообщения неизвестен.',
            );
            this.#reportFailure(ref.platform, undefined, error);
            throw error;
        }
        const diagnostics = this.#appContext.diagnostics;
        return diagnostics
            ? diagnostics.operation(ref.platform, ref.chatId ?? ref.userId, () =>
                  adapter.deleteMessage!(ref),
              )
            : adapter.deleteMessage(ref);
    }

    /**
     * Отправляет сообщение, видимое только получателю, — см. `Bot.ephemeral`.
     * Платформа без capability `sendEphemeral` получает исключение, а не тихую
     * публичную отправку: деградация видимости была бы утечкой.
     * @param destinationOrController Адрес (платформа и получатель) или контроллер
     *   текущего запроса — адрес берётся из него
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }` или контроллер
     * @returns Ответ адаптера; `false` — платформа отклонила отправку
     */
    async ephemeral(
        destinationOrController: IMessageDestination | BotController,
        controllerOrText: BotController | string | ISendMessage,
    ): Promise<unknown | boolean> {
        const destination = this.#ephemeralAddress(destinationOrController);
        const adapter = this.#appContext.platforms?.[destination.platform];
        const sendEphemeral = adapter?.sendEphemeral;
        if (!adapter || typeof sendEphemeral !== 'function') {
            const error = new BotUnsupportedError(
                `Bot.ephemeral(): платформа "${destination.platform}" не поддерживает скрытые ` +
                    '(ephemeral) сообщения — адаптер не реализовал sendEphemeral. Скрытый ответ ' +
                    'сознательно не заменяется публичным: если публичная отправка допустима, ' +
                    'вызовите bot.sendTo() сами.',
            );
            this.#reportFailure(
                destination.platform,
                destination.userId ?? destination.chatId,
                error,
            );
            throw error;
        }
        const recipient = destination.userId ?? destination.chatId;
        if (recipient === undefined) {
            const error = new BotBadRequestError(
                'Bot.ephemeral(): в адресе нет userId и chatId — получатель скрытого сообщения неизвестен.',
            );
            this.#reportFailure(
                destination.platform,
                destination.userId ?? destination.chatId,
                error,
            );
            throw error;
        }
        const controller = this.#buildMessage(controllerOrText);
        const platformOptions = controller.platformOptions;
        const previousUserId = controller.userId;
        const previousChatId = platformOptions.chatId;
        const previousThreadId = controller.threadId;
        const previousEphemeral = platformOptions.ephemeral;
        // Флаг — тот же контракт, что адаптеры читают в getContent: контроллер
        // со скрытым сообщением помечен всегда, независимо от точки отправки.
        platformOptions.ephemeral = true;
        if (destination.userId !== undefined) {
            controller.userId = destination.userId;
        }
        if (destination.chatId !== undefined) {
            platformOptions.chatId = destination.chatId;
        }
        controller.threadId = destination.threadId ?? null;
        try {
            const diagnostics = this.#appContext.diagnostics;
            return await (diagnostics
                ? diagnostics.operation(
                      destination.platform,
                      recipient,
                      () => sendEphemeral.call(adapter, recipient, controller),
                      'platformOptions' in destinationOrController
                          ? diagnostics.host(destinationOrController)
                          : diagnostics.addressHost(destinationOrController),
                  )
                : sendEphemeral.call(adapter, recipient, controller));
        } finally {
            Object.assign(controller, { userId: previousUserId, threadId: previousThreadId });
            if (previousChatId === undefined) {
                delete platformOptions.chatId;
            } else {
                platformOptions.chatId = previousChatId;
            }
            if (previousEphemeral === undefined) {
                delete platformOptions.ephemeral;
            } else {
                platformOptions.ephemeral = previousEphemeral;
            }
        }
    }

    /**
     * Показывает индикатор «печатает» — см. `Bot.typing`. Платформа без
     * capability `sendTyping` или без адреса получателя отвечает `false`
     * молча: для вызывающего кода это «индикатора не будет», а не ошибка.
     * @param destinationOrController Адрес (платформа и получатель) или контроллер
     *   текущего запроса — адрес берётся из него
     * @returns `true`, если платформа показала индикатор
     */
    async typing(destinationOrController: IMessageDestination | BotController): Promise<boolean> {
        const destination = this.#destinationOf(destinationOrController);
        const adapter = this.#appContext.platforms?.[destination.platform];
        const recipient = destination.userId ?? destination.chatId;
        if (!adapter || typeof adapter.sendTyping !== 'function' || recipient === undefined) {
            return false;
        }
        const controller = this.#hooks.createController();
        if (destination.userId !== undefined) {
            controller.userId = destination.userId;
        }
        if (destination.chatId !== undefined) {
            controller.chatId = destination.chatId;
        }
        if (destination.threadId !== undefined) {
            controller.threadId = destination.threadId;
        }
        try {
            const diagnostics = this.#appContext.diagnostics;
            return (
                (diagnostics
                    ? await diagnostics.operation(
                          destination.platform,
                          recipient,
                          () => adapter.sendTyping!(controller),
                          undefined,
                          false,
                      )
                    : await adapter.sendTyping(controller)) === true
            );
        } catch (e) {
            // Индикатор — несущественный эффект: отказ не должен ломать ответ.
            this.#appContext.logWarn(
                `Bot.typing(): платформа "${destination.platform}" не смогла показать «печатает».`,
                { error: e },
            );
            return false;
        }
    }

    /**
     * Создаёт обновляемый ответ — см. `Bot.streaming`.
     * @param destinationOrController Адрес (платформа и получатель) или контроллер
     *   текущего запроса — адрес берётся из него
     * @param options Темп правок, «печатает» и сигнал отмены
     * @returns Движок потока: append/update копят текст, finish доставляет последний
     */
    streaming(
        destinationOrController: IMessageDestination | BotController,
        options: IStreamingReplyOptions = {},
    ): StreamingReply {
        const destination = this.#destinationOf(destinationOrController);
        const adapter = this.#appContext.platforms[destination.platform];
        const turnController =
            'platformOptions' in destinationOrController &&
            adapter?.isVoice &&
            typeof adapter.editMessage !== 'function'
                ? destinationOrController
                : undefined;
        const diagnostics = this.#appContext.diagnostics;
        diagnostics?.rememberAddress(
            destination,
            'platformOptions' in destinationOrController
                ? diagnostics.host(destinationOrController)
                : diagnostics.current,
        );
        return StreamingReply.create(this, this.#appContext, destination, options, turnController);
    }

    /**
     * Приводит адрес к `IMessageDestination`: контроллер текущего запроса
     * превращается в { platform, chatId/userId/threadId }. Признак контроллера —
     * `platformOptions` (тот же маркер, что в `#buildMessage`); вне обработки
     * запроса (`appType` неизвестен) адрес построить нельзя — ошибка программиста.
     * @param destinationOrController Адрес или контроллер запроса
     * @returns Адрес для отправки
     */
    #destinationOf(
        destinationOrController: IMessageDestination | BotController,
    ): IMessageDestination {
        if (
            typeof destinationOrController !== 'object' ||
            destinationOrController === null ||
            !('platformOptions' in destinationOrController)
        ) {
            return destinationOrController as IMessageDestination;
        }
        const controller = destinationOrController as BotController;
        if (!controller.appType) {
            throw new Error(
                'Bot: контроллер вне обработки запроса не знает свою платформу — ' +
                    'передайте адрес объектом { platform, chatId или userId }.',
            );
        }
        const destination: IMessageDestination = { platform: controller.appType };
        // Приоритет чата, а не отправителя: ответ должен прийти в чат диалога —
        // в группе userId указывает в личный диалог автора сообщения.
        if (controller.chatId !== null) {
            destination.chatId = controller.chatId;
        } else if (controller.userId !== null) {
            destination.userId = controller.userId;
        }
        if (controller.threadId !== null) {
            destination.threadId = controller.threadId;
        }
        return destination;
    }

    /**
     * Адрес скрытого сообщения для {@link ephemeral}: в отличие от
     * {@link #destinationOf}, пользователь не уступает чату —
     * скрытое сообщение адресовано человеку (`userId` в приоритете получателя),
     * а чат и тред остаются контекстом канала, в котором оно видно только ему.
     * @param destinationOrController Адрес или контроллер запроса
     * @returns Адрес для отправки
     */
    #ephemeralAddress(
        destinationOrController: IMessageDestination | BotController,
    ): IMessageDestination {
        if (
            typeof destinationOrController !== 'object' ||
            destinationOrController === null ||
            !('platformOptions' in destinationOrController)
        ) {
            return destinationOrController as IMessageDestination;
        }
        const controller = destinationOrController as BotController;
        if (!controller.appType) {
            throw new Error(
                'Bot: контроллер вне обработки запроса не знает свою платформу — ' +
                    'передайте адрес объектом { platform, chatId или userId }.',
            );
        }
        const destination: IMessageDestination = { platform: controller.appType };
        if (controller.userId !== null) {
            destination.userId = controller.userId;
        }
        if (controller.chatId !== null) {
            destination.chatId = controller.chatId;
        }
        if (controller.threadId !== null) {
            destination.threadId = controller.threadId;
        }
        return destination;
    }

    /**
     * Собирает контроллер из сообщения: строка — просто текст; контроллер
     * передаётся как есть (адресация поверх него всё равно применится);
     * {@link ISendMessage} — текст, TTS и кнопки.
     * @param controllerOrText Текст, сообщение или контроллер
     * @returns Контроллер для отправки
     */
    #buildMessage(controllerOrText: BotController | string | ISendMessage): BotController {
        if (
            typeof controllerOrText === 'object' &&
            controllerOrText !== null &&
            'platformOptions' in controllerOrText
        ) {
            return controllerOrText;
        }
        const controller = this.#hooks.createController();
        if (typeof controllerOrText === 'string') {
            controller.text = controllerOrText;
            return controller;
        }
        controller.text = controllerOrText.text;
        if (controllerOrText.tts) {
            controller.tts = controllerOrText.tts;
        }
        for (const button of controllerOrText.buttons ?? []) {
            if (typeof button === 'string') {
                controller.buttons.addBtn(button);
            } else {
                controller.buttons.addBtn(
                    button.title,
                    button.url ?? '',
                    button.payload ?? '',
                    button.options ?? {},
                );
            }
        }
        return controller;
    }
}
