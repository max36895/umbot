// middleware/permissionGuard.ts
import { BotController } from '../controller';
import { AppContext, MiddlewareNext } from '../core';

/**
 * Источник разрешений пользователя: возвращает права, которыми пользователь
 * реально обладает в текущей области. Роли и идентичность берутся из доверенного
 * источника приложения (своя БД, корпоративный каталог) — не из payload запроса:
 * всё в payload приходит от платформы без подписи и подделывается.
 */
export type TPermissionResolver = (ctx: BotController) => string[] | Promise<string[]>;

/**
 * Разрешения, требуемые запросу: одна строка или список — при списке должны
 * быть выданы все. Область (workspace) кодируется в самой строке разрешения
 * (`'ws-a:billing.write'`), поэтому сравнение точным совпадением не теряет её.
 */
export type TPermissionRequirement = string | readonly string[];

/** Что требуется запросу: `null`/`undefined` — запрос не ограничен. */
export type TPermissionRequirementFn = (
    ctx: BotController,
) => TPermissionRequirement | null | undefined | Promise<TPermissionRequirement | null | undefined>;

/**
 * Опции middleware permissionGuard.
 */
export interface IPermissionGuardOptions {
    /**
     * Откуда брать разрешения пользователя в текущей области.
     * Ошибка в функции — это отказ в доступе (fail-closed): обработчик не выполняется.
     */
    getPermissions: TPermissionResolver;
    /**
     * Что требуется текущему запросу: разрешение, список разрешений или `null`
     * для запросов без ограничения (по умолчанию — ничего не требуется и всё
     * пропускается: включение guard'а само по себе ничего не запрещает).
     */
    required?: TPermissionRequirementFn;
    /**
     * Текст ответа пользователю, не прошедшему проверку.
     * @defaultValue 'Недостаточно прав.'
     */
    deniedText?: string;
}

/**
 * Middleware проверки прав на команду/ресурс — scoped-политика поверх authGuard.
 *
 * Каждый запрос сравнивает «что требуется» (`required`) с «чем обладает»
 * (`getPermissions`): все требуемые разрешения должны быть выданы. Отказ —
 * обработчик не выполняется (`next` не вызывается), пользователь получает
 * `deniedText`; ошибки резолверов тоже считаются отказом и пишутся в лог.
 *
 * Область действия (workspace) не теряется: разрешения — строки с областью
 * в имени (`'ws-a:admin'`), а `getPermissions` получает `ctx` и сам решает,
 * разрешения какого чата/команды вернуть. Сами роли берите из доверенного
 * источника — `payload` и `user_id` в запросе платформы подделываются.
 *
 * Для статической карты «команда → разрешения» есть {@link permissionMap}.
 *
 * @param options Резолвер разрешений, требуемые разрешения, текст отказа.
 * @returns Middleware для `bot.use(...)`.
 *
 * @example
 * ```ts
 * import { permissionGuard, permissionMap } from 'umbot/middleware';
 *
 * bot.use(permissionGuard({
 *     // Роли пользователя в workspace этого чата — из своей БД, не из payload
 *     getPermissions: async (ctx) => {
 *         const workspace = await workspaces.of(ctx.userId, ctx.chatId);
 *         return rolesOf(ctx.userId).in(workspace);
 *     },
 *     required: permissionMap({
 *         'stats': 'stats:read',
 *         'billing': ['billing:read', 'billing:write'], // все перечисленные
 *         'admin': 'admin',
 *     }),
 *     deniedText: 'Команда доступна не всем.',
 * }));
 * ```
 */
export function permissionGuard(
    options: IPermissionGuardOptions,
): (ctx: BotController, next: MiddlewareNext) => Promise<void> {
    const deniedText = options.deniedText ?? 'Недостаточно прав.';
    return async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        let missing: readonly string[];
        try {
            const required = options.required ? await options.required(ctx) : null;
            const requiredList =
                required === null || required === undefined
                    ? []
                    : typeof required === 'string'
                      ? [required]
                      : required;
            if (requiredList.length === 0) {
                missing = [];
            } else {
                const granted = await options.getPermissions(ctx);
                // Неверная форма результата (не массив) — та же ошибка резолвера:
                // fail-closed, а не TypeError посреди пайплайна.
                missing = requiredList.filter(
                    (permission) => !Array.isArray(granted) || !granted.includes(permission),
                );
            }
        } catch (e) {
            // Fail-closed: ошибка вычисления требований или прав — отказ, не пропуск.
            ctx.appContext.logError('permissionGuard: ошибка проверки прав', {
                error: e instanceof Error ? e.message : String(e),
            });
            ctx.text = deniedText;
            return;
        }
        if (missing.length > 0) {
            // Отказ в аудите: без данных пользователя — только что недостаётся.
            ctx.appContext.logWarn('permissionGuard: доступ запрещён', { missing });
            ctx.text = deniedText;
            return;
        }
        await next();
    };
}

/**
 * Строит функцию `required` для {@link permissionGuard} из статической карты
 * «имя команды/действия → требуемые разрешения». Имя — как зарегистрировано в
 * `bot.addCommand`/`bot.addAction`: текст команды и payload callback-кнопки
 * приводятся ядром к одному виду, поэтому правило работает и для текста,
 * и для кнопки. Запросы без точного совпадения (свободный текст, медиа)
 * не ограничиваются — проверяйте их отдельно, если нужно.
 *
 * При первом запросе карта сверяется с реестром команд: ключ, который не совпал
 * ни с одной командой (опечатка), и команда, находимая только регуляркой или
 * подстрокой, дают предупреждение в лог — иначе правило молча не срабатывало бы.
 *
 * @param map Карта разрешений; значение — разрешение или список (все обязательны).
 *
 * @example
 * ```ts
 * permissionMap({ stats: 'stats:read', admin: 'admin' })
 * ```
 */
export function permissionMap(
    map: Record<string, TPermissionRequirement>,
): TPermissionRequirementFn {
    const keys = Object.keys(map);
    let validated = false;
    return (ctx: BotController): TPermissionRequirement | null => {
        if (!validated) {
            // Карта статична, регистрация команд завершена до первого запроса:
            // повторять проверку на каждом запросе незачем.
            validated = true;
            validatePermissionMap(ctx.appContext, keys);
        }
        const command = ctx.appContext.command.getExactMatchCommand(
            (ctx.userCommand ?? '').trim().toLowerCase(),
        );
        if (command === undefined || !Object.hasOwn(map, command)) {
            return null;
        }
        // ?? null — noUncheckedIndexedAccess: hasOwn гарантирует наличие, но не тип.
        return map[command] ?? null;
    };
}

/**
 * Сверяет ключи карты с реестром команд и предупреждает о правилах, которые
 * не могут сработать. Отказ в доступе остаётся за обработчиком: предупреждение
 * адресовано разработчику, а не пользователю.
 * @param appContext Контекст приложения (реестр команд и логгер)
 * @param keys Ключи карты разрешений
 */
function validatePermissionMap(appContext: AppContext, keys: readonly string[]): void {
    for (const key of keys) {
        const command = appContext.command.commands.get(key);
        if (command === undefined) {
            appContext.logWarn(
                `permissionMap: ключ "${key}" не совпадает ни с одной зарегистрированной ` +
                    'командой — правило не сработает. Укажите имя из bot.addCommand/addAction.',
            );
            continue;
        }
        // Точный индекс строится по литеральным слотам: если ни один слот не
        // приводит к этой команде, ограничение по ней не сработает ни разу.
        const reachable = (command.slots ?? []).some(
            (slot) =>
                typeof slot === 'string' &&
                slot !== '' &&
                appContext.command.getExactMatchCommand(slot) === key,
        );
        if (!reachable) {
            appContext.logWarn(
                `permissionMap: команда "${key}" находится только по регулярному выражению ` +
                    '(или слотам без точного совпадения) — правило для неё не сработает. ' +
                    'Проверяйте права внутри обработчика или добавьте точный слот.',
            );
        }
    }
}
