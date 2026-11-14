/**
 * Ошибка «запрос платформы не может быть обработан».
 * Webhook отвечает на неё 400: проблема в самом запросе, а не в сервере. Повтор
 * такой доставки не спасает, но Telegram и MAX повторяют любой ответ, кроме 2xx,
 * поэтому адаптеры мессенджеров не возвращают `false` для служебных событий,
 * а подтверждают их через `skipAutoReply`.
 * @internal
 */
export class BotBadRequestError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BotBadRequestError';
    }
}

/**
 * Ошибка «операция не поддерживается платформой».
 *
 * Бросается операциями `Bot.sendTo`/`editMessage`/`deleteMessage`/`replyTo`, когда
 * у адаптера нет соответствующей capability (`editMessage`, `deleteMessage` или
 * поддержки reply): молчаливого успеха нет — вызывающий код обязан обработать
 * отказ. Отличать её нужно от `null`-результата: `null` означает, что платформа
 * попыталась выполнить операцию, но отказала (сеть, отказ API).
 *
 * @example
 * ```ts
 * try {
 *     await bot.editMessage(ref, 'Готово');
 * } catch (e) {
 *     if (e instanceof BotUnsupportedError) {
 *         // Платформа не умеет редактировать сообщения — отправим новое
 *         await bot.sendTo(ref, 'Готово (новым сообщением)');
 *     }
 * }
 * ```
 */
export class BotUnsupportedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BotUnsupportedError';
    }
}
