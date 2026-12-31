// middleware/permissionGuard.ts
import type { BotController } from '../controller/BotController';
import type { AppContext } from '../core/AppContext';
import type { MiddlewareNext } from '../core/Bot';
import type { TBeforeCommandCb } from '../core/interfaces/ICommandGuard';
import { isPromise } from '../utils/isPromise';

/**
 * Источник разрешений пользователя: возвращает права, которыми пользователь
 * реально обладает в текущей области. Роли и workspace берите из доверенного источника
 * приложения (своя БД, корпоративный каталог), а не из полей запроса: подпись платформы
 * подтверждает отправителя, но не права пользователя. У Алисы и SmartApp подписи нет,
 * поэтому идентичность из их payload не аутентифицирована.
 */
export type TPermissionResolver = (ctx: BotController) => string[] | Promise<string[]>;

/**
 * Разрешения, требуемые запросу: одна строка или список — при списке должны
 * быть выданы все. Область (workspace) кодируется в самой строке разрешения
 * (`'ws-a:billing.write'`), поэтому сравнение точным совпадением не теряет её.
 */
export type TPermissionRequirement = string | readonly string[];

/**
 * Вычисляет требуемые разрешения; `null`, `undefined` и пустой список не ограничивают
 * выполнение. Пустая строка `''` — разрешение с пустым именем, а не отсутствие требований.
 * @param ctx Контроллер текущего запроса
 * @param commandName Выбранное имя, только на стадии beforeCommand
 * @returns Разрешение или список обязательных разрешений, возможно асинхронно
 * @example
 * ```ts
 * const required: TPermissionRequirementFn = (_ctx, name) => name === 'admin' ? 'admin' : null;
 * ```
 */
export type TPermissionRequirementFn = (
    ctx: BotController,
    commandName?: string,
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
     * Что требуется запросу или выбранной команде: разрешение, список или `null`
     * для запросов без ограничения (по умолчанию — ничего не требуется и всё
     * пропускается: включение guard'а само по себе ничего не запрещает).
     * Пустая строка считается разрешением с пустым именем и запрос отклоняет.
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
 * разрешения какого чата/команды вернуть. Роли загружайте по подтверждённой учётной записи
 * из доверенного источника приложения. Для платформенного ID учитывайте также платформу.
 *
 * Для команд используйте {@link commandPermissionGuard} и {@link permissionMap}:
 * middleware выполняется до выбора команды и не знает её имени.
 *
 * @param options Резолвер разрешений, требуемые разрешения, текст отказа.
 * @returns Middleware для `bot.use(...)`.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { permissionGuard } from 'umbot/middleware';
 *
 * const bot = new Bot();
 * bot.use(permissionGuard({
 *     // Подпись вебхука подтверждает отправителя; права храните в userData или БД.
 *     getPermissions: async (ctx) => (ctx.userData.permissions as string[] | undefined) ?? [],
 *     required: () => 'workspace:read',
 *     deniedText: 'Команда доступна не всем.',
 * }));
 * ```
 */
export function permissionGuard(
    options: IPermissionGuardOptions,
): (ctx: BotController, next: MiddlewareNext) => Promise<void> {
    const deniedText = options.deniedText ?? 'Недостаточно прав.';
    return async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        if (await checkPermissions(options, deniedText, ctx)) {
            await next();
        }
    };
}

/**
 * Создаёт проверку прав на уже выбранную команду для `bot.beforeCommand`.
 * Имя передаёт ядро: аргументы, регулярки и кастомный резолвер не обходят карту.
 * Ошибки требований и источника прав запрещают запуск. Без асинхронных резолверов
 * проверка возвращает boolean и не создаёт промис.
 * @param options Источник прав, требования и текст отказа
 * @returns Проверка выбранной команды
 * @example
 * ```ts
 * bot.beforeCommand(commandPermissionGuard({
 *     // Подпись вебхука подтверждает отправителя; права храните в userData или БД.
 *     getPermissions: (ctx) => (ctx.userData.permissions as string[] | undefined) ?? [],
 *     required: permissionMap({ admin: 'admin' }),
 * }));
 * ```
 */
export function commandPermissionGuard(options: IPermissionGuardOptions): TBeforeCommandCb {
    const deniedText = options.deniedText ?? 'Недостаточно прав.';
    return (ctx, commandName) => checkPermissions(options, deniedText, ctx, commandName);
}

/** Вычисляет требования и обрабатывает ошибки синхронных и асинхронных резолверов. */
function checkPermissions(
    options: IPermissionGuardOptions,
    deniedText: string,
    ctx: BotController,
    commandName?: string,
): boolean | Promise<boolean> {
    try {
        const required = options.required?.(ctx, commandName);
        if (isPromise(required)) {
            return required
                .then((value) => checkRequired(options, deniedText, ctx, value))
                .catch((error: unknown) => denyError(ctx, deniedText, error));
        }
        const result = checkRequired(options, deniedText, ctx, required);
        return isPromise(result)
            ? result.catch((error: unknown) => denyError(ctx, deniedText, error))
            : result;
    } catch (error) {
        return denyError(ctx, deniedText, error);
    }
}

/** Не обращается к источнику прав, если требования отсутствуют. */
function checkRequired(
    options: IPermissionGuardOptions,
    deniedText: string,
    ctx: BotController,
    required: TPermissionRequirement | null | undefined,
): boolean | Promise<boolean> {
    if (required == null || (Array.isArray(required) && required.length === 0)) {
        return true;
    }
    const granted = options.getPermissions(ctx);
    return isPromise(granted)
        ? granted.then((value) => checkGranted(ctx, deniedText, required, value))
        : checkGranted(ctx, deniedText, required, granted);
}

/** Список недостающих прав создаётся только при отказе. */
function checkGranted(
    ctx: BotController,
    deniedText: string,
    required: TPermissionRequirement,
    granted: readonly string[],
): boolean {
    const valid = Array.isArray(granted);
    if (valid) {
        if (typeof required === 'string') {
            if (granted.includes(required)) {
                return true;
            }
        } else {
            let all = true;
            for (const permission of required) {
                if (!granted.includes(permission)) {
                    all = false;
                    break;
                }
            }
            if (all) {
                return true;
            }
        }
    }
    const missing =
        typeof required === 'string'
            ? [required]
            : required.filter((permission) => !valid || !granted.includes(permission));
    ctx.text = deniedText;
    ctx.appContext.logWarn('permissionGuard: доступ запрещён', { missing });
    return false;
}

/** Ошибка политики запрещает выполнение и оставляет пользователю текст отказа. */
function denyError(ctx: BotController, deniedText: string, error: unknown): false {
    ctx.text = deniedText;
    ctx.appContext.logError('permissionGuard: ошибка проверки прав', {
        error: error instanceof Error ? error.message : String(error),
    });
    return false;
}

/**
 * Создаёт требования по имени выбранной команды для {@link commandPermissionGuard}.
 * Поиск текста здесь не выполняется: имя передаёт стадия `beforeCommand`.
 * Ранний вызов без имени команды бросает ошибку, чтобы не пропустить защищённую команду;
 * guard ловит её и запрещает запрос, записывая ошибку в лог.
 * @param map Карта «имя команды → разрешение или список обязательных разрешений»
 * @returns Резолвер требований; команда без правила не ограничивается
 * @example
 * ```ts
 * bot.beforeCommand(commandPermissionGuard({
 *     // Вход проверяет секрет вебхука Telegram.
 *     getPermissions: (ctx) => ctx.appType === 'telegram' ? rolesOf('telegram', ctx.userId) : [],
 *     required: permissionMap({ stats: 'stats:read', admin: 'admin' }),
 * }));
 * ```
 */
export function permissionMap(
    map: Record<string, TPermissionRequirement>,
): TPermissionRequirementFn {
    const keys = Object.keys(map);
    const validated = new WeakSet<AppContext>();
    return (ctx, commandName): TPermissionRequirement | null => {
        if (commandName === undefined) {
            throw new Error(
                'permissionMap требует выбранную команду: используйте ' +
                    'bot.beforeCommand(commandPermissionGuard(...)) вместо middleware permissionGuard.',
            );
        }
        if (!validated.has(ctx.appContext)) {
            validated.add(ctx.appContext);
            validatePermissionMap(ctx.appContext, keys);
        }
        return Object.hasOwn(map, commandName) ? (map[commandName] ?? null) : null;
    };
}

/** Предупреждает об опечатках; способ поиска команды не ограничивает политику. */
function validatePermissionMap(appContext: AppContext, keys: readonly string[]): void {
    for (const key of keys) {
        if (!appContext.command.commands.has(key)) {
            appContext.logWarn(
                `permissionMap: ключ "${key}" не совпадает ни с одной зарегистрированной ` +
                    'командой — правило не сработает. Укажите имя из bot.addCommand/addAction.',
            );
        }
    }
}
