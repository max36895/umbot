import type { BotController } from '../../controller/BotController';

/**
 * Проверка перед запуском выбранной команды: только `true` разрешает выполнение.
 * Отказ останавливает и callback, и `action()`, без перехода к fallback.
 * @param controller Контроллер текущего запроса
 * @param commandName Имя выбранной команды из реестра
 * @returns Разрешение запуска, синхронное или асинхронное
 * @example
 * ```ts
 * const check: TBeforeCommandCb = (ctx, name) => {
 *     if (name === 'admin' && !ctx.userData.isAdmin) {
 *         ctx.text = 'Недостаточно прав.';
 *         return false;
 *     }
 *     return true;
 * };
 * const off = bot.beforeCommand(check);
 * ```
 * @group Основное
 */
export type TBeforeCommandCb = (
    controller: BotController,
    commandName: string,
) => boolean | Promise<boolean>;
