// middleware/ipFilter.ts
import { BotController } from '../controller';
import { MiddlewareNext } from '../core';

/**
 * Опции ipFilter middleware.
 */
export interface IIpFilterOptions {
    /**
     * Белый список IP/CIDR. Если задан — разрешены только эти адреса. Пустой массив —
     * тоже заданный фильтр: разрешённых адресов нет, блокируются все. Невалидные CIDR
     * пропускаются; whitelist без валидных правил блокирует всех (fail-closed) и один
     * раз пишет предупреждение в лог.
     * Поддерживаются IPv4 и IPv6.
     * Примеры: `'10.0.0.1'`, `'192.168.0.0/24'`, `'127.0.0.1'`, `'2001:db8::/32'`, `'::1'`.
     *
     * Клиенты с обычными IPv6-адресами блокируются, если в списке только IPv4-правила.
     */
    whitelist?: string[];

    /**
     * Чёрный список IP/CIDR. Если задан — перечисленные запрещены. Невалидные CIDR
     * пропускаются без предупреждения: опечатка в правиле не блокирует адрес.
     * Поддерживаются IPv4 и IPv6.
     * Игнорируется, если задан `whitelist`.
     *
     * Для блокировки обычных IPv6-адресов укажите IPv6-правила явно.
     */
    blacklist?: string[];

    /**
     * Текст ответа, который получит пользователь из заблокированного IP.
     * @defaultValue '' (пустой ответ — молчим)
     */
    deniedText?: string;

    /**
     * Отклонять запросы, у которых IP клиента неизвестен.
     *
     * IP неизвестен, если бот вызван через `bot.run()` без `clientIp`, через
     * `bot.webhookEvent()` без `clientIp` (serverless-обработчик, не передавший IP
     * из события) или через `bot.startPolling()` — у long polling IP клиента нет.
     * По умолчанию такие запросы пропускаются без фильтрации — чтобы не ломать
     * локальную разработку. Включите опцию в продакшене с `whitelist`: иначе
     * забытый `clientIp` молча отключает фильтр. С `rejectWithoutIp: true`
     * long polling отклоняется целиком — для polling фильтр по IP не подключайте.
     * @defaultValue false
     *
     * @example
     * ```ts
     * bot.use(ipFilter({ whitelist: ['10.0.0.0/8'], rejectWithoutIp: true }));
     * ```
     */
    rejectWithoutIp?: boolean;
}

/**
 * Разобранный IP-адрес: версия и числовое представление (для IPv6 — BigInt).
 */
interface IParsedIp {
    version: 4 | 6;
    value: bigint;
}

const IPV4_MAX_VALUE = 0xffffffffn;
const IPV4_MAPPED_PREFIX = '::ffff:';

/**
 * Разбирает dotted-quad IPv4 в число. Возвращает null для некорректных строк.
 */
function parseIpv4(ip: string): bigint | null {
    const parts = ip.trim().split('.');
    if (parts.length !== 4) {
        return null;
    }
    let value = 0n;
    for (const part of parts) {
        // Строгая проверка: parseInt принимал "1e2" и "0x1A" как валидные октеты
        if (!/^\d{1,3}$/.test(part)) {
            return null;
        }
        const n = Number(part);
        if (n > 255) {
            return null;
        }
        value = (value << 8n) | BigInt(n);
    }
    return value;
}

/**
 * Разбирает IPv6 (включая `::`-сжатие и IPv4-хвост) в 128-битное число.
 */
function parseIpv6(ip: string): bigint | null {
    let addr = ip.trim().replace(/^\[/, '').replace(/\]$/, '');
    const zoneIndex = addr.indexOf('%');
    if (zoneIndex !== -1) {
        addr = addr.slice(0, zoneIndex);
    }
    const halves = addr.split('::');
    if (halves.length > 2) {
        return null;
    }
    const parseGroups = (part: string): bigint[] | null => {
        if (part === '') {
            return [];
        }
        const groups = part.split(':');
        const values: bigint[] = [];
        for (let i = 0; i < groups.length; i++) {
            const group = groups[i];
            if (!group) {
                return null;
            }
            // IPv4-хвост допустим только в конце (::ffff:192.168.0.1)
            if (group.includes('.')) {
                if (i !== groups.length - 1) {
                    return null;
                }
                const v4 = parseIpv4(group);
                if (v4 === null) {
                    return null;
                }
                values.push(v4 >> 16n, v4 & 0xffffn);
                continue;
            }
            if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
                return null;
            }
            values.push(BigInt(parseInt(group, 16)));
        }
        return values;
    };
    // split всегда возвращает минимум один элемент; пустая строка в parseGroups
    // корректно даст [] (guard на undefined нужен только для type narrowing).
    const head = parseGroups(halves[0] ?? '');
    const tail = parseGroups(halves[1] ?? '');
    if (!head || !tail) {
        return null;
    }
    const missing = 8 - head.length - tail.length;
    // `::` обязан ровно один раз компенсировать недостающие группы;
    // без `::` адрес должен содержать ровно 8 групп
    if (missing < 0 || (halves.length === 1 && missing !== 0)) {
        return null;
    }
    const groups = [...head, ...new Array(missing).fill(0n), ...tail];
    let value = 0n;
    for (const group of groups) {
        value = (value << 16n) | group;
    }
    return value;
}

/**
 * Разбирает IP-адрес любой версии.
 * IPv4-mapped адреса приводятся к IPv4. Остальные IPv6-адреса сохраняют
 * исходную версию, чтобы при разборе CIDR использовать 128-битную маску.
 */
function parseIp(ip: string): IParsedIp | null {
    if (ip.includes(':')) {
        // Dual-stack сокет обычно отдаёт IPv4 в этой форме. Полный разбор IPv6
        // нужен для hex-формы, скобок и зоны интерфейса.
        if (ip.startsWith(IPV4_MAPPED_PREFIX) && ip.includes('.', IPV4_MAPPED_PREFIX.length)) {
            const ipv4 = parseIpv4(ip.slice(IPV4_MAPPED_PREFIX.length));
            if (ipv4 !== null) {
                return { version: 4, value: ipv4 };
            }
        }
        const value = parseIpv6(ip);
        if (value === null) {
            return null;
        }
        if (value >> 32n === 0xffffn) {
            return { version: 4, value: value & IPV4_MAX_VALUE };
        }
        return { version: 6, value };
    }
    const value = parseIpv4(ip);
    return value === null ? null : { version: 4, value };
}

/**
 * Разбирает CIDR-нотацию для IPv4 ("192.168.0.0/24") и IPv6 ("2001:db8::/32").
 */
function parseCidr(cidr: string): { version: 4 | 6; value: bigint; prefix: number } | null {
    const [ipStr, prefixStr] = cidr.split('/');
    if (!ipStr) {
        return null;
    }
    const parsed = parseIp(ipStr.trim());
    if (!parsed) {
        return null;
    }
    const maxPrefix = parsed.version === 4 ? 32 : 128;
    let prefix = maxPrefix;
    if (prefixStr !== undefined) {
        if (!/^\d{1,3}$/.test(prefixStr.trim())) {
            return null;
        }
        prefix = Number(prefixStr);
        if (prefix > maxPrefix) {
            return null;
        }
    }
    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(maxPrefix - prefix);
    return { version: parsed.version, value: parsed.value & mask, prefix };
}

/**
 * Правило фильтра, разобранное один раз при создании middleware: маска
 * предвычислена, чтобы на каждый запрос не пересобирать CIDR-правила
 * (парсинг BigInt-маски на запрос стоил больше самого запроса).
 */
interface IParsedRule {
    version: 4 | 6;
    value: bigint;
    mask: bigint;
}

/** IPv4-compatible клиент проверяется по обеим версиям правил. */
function ipInRules(ip: IParsedIp, rules: IParsedRule[]): boolean {
    // :: и ::1 остаются IPv6 при любой записи адреса.
    const compatible = ip.version === 6 && ip.value > 1n && ip.value <= IPV4_MAX_VALUE;
    return rules.some(
        (rule) =>
            (rule.version === ip.version || (compatible && rule.version === 4)) &&
            (ip.value & rule.mask) === rule.value,
    );
}

/** Компилирует CIDR один раз при создании фильтра, без разбора правил на запросе. */
function parseIpRules(list: string[]): IParsedRule[] {
    const rules: IParsedRule[] = [];
    for (const cidr of list) {
        const parsed = parseCidr(cidr);
        if (!parsed) {
            continue;
        }
        const maxPrefix = parsed.version === 4 ? 32 : 128;
        const mask =
            parsed.prefix === 0
                ? 0n
                : ((1n << BigInt(parsed.prefix)) - 1n) << BigInt(maxPrefix - parsed.prefix);
        rules.push({ version: parsed.version, value: parsed.value & mask, mask });
    }
    return rules;
}

/**
 * Middleware для фильтрации входящих запросов по IP-адресу клиента.
 *
 * IPv4-mapped адреса проверяются по IPv4. Для IPv4-compatible адресов
 * действуют и IPv6-правила, и правила для вложенного IPv4-адреса.
 *
 * IP клиента фреймворк берёт из сокета в `bot.start()` / `bot.webhookHandle()`.
 * В serverless его нужно передать явно: `bot.webhookEvent(body, headers, clientIp)`
 * (обработчик, сгенерированный CLI для Yandex Cloud Functions, берёт IP из
 * `event.requestContext.identity.sourceIp`). Если IP неизвестен (например,
 * `bot.run(...)` напрямую), запрос пропускается — либо отклоняется при `rejectWithoutIp: true`.
 *
 * За reverse proxy (nginx и т.п.) все запросы будут иметь IP самого прокси:
 * IP берётся из сокета, а не из `X-Forwarded-For` (его подделывает клиент).
 * За прокси ограничивайте доступ на уровне самого прокси.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { ipFilter } from 'umbot/middleware';
 *
 * const bot = new Bot();
 * // Только адреса из доверенных сетей (например, диапазоны IP платформы);
 * // запрос без известного IP клиента тоже отклоняется
 * bot.use(ipFilter({
 *   whitelist: ['203.0.113.0/24', '198.51.100.0/24'],
 *   deniedText: 'Forbidden',
 *   rejectWithoutIp: true,
 * }));
 *
 * // Запретить спам-IP
 * bot.use(ipFilter({ blacklist: ['203.0.113.42', '198.51.100.0/24'] }));
 * ```
 *
 * @param options Конфигурация фильтра (whitelist или blacklist).
 * @returns Middleware для `bot.use(...)`.
 */
export function ipFilter(
    options: IIpFilterOptions,
): (ctx: BotController, next: MiddlewareNext) => Promise<void> {
    const blacklist = options.blacklist ?? null;
    const deniedText = options.deniedText ?? '';
    const rejectWithoutIp = options.rejectWithoutIp === true;
    // Предупреждение о пропуске запросов без IP достаточно вывести один раз
    // на инстанс middleware — иначе консольные приложения замусорят лог.
    let warnedNoIp = false;
    let warnedEmptyWhitelist = false;
    // Пустой массив — это явно настроенный whitelist, а не его отсутствие: иначе
    // опечатка в env отключала бы фильтр целиком (fail-open).
    const whitelistConfigured = options.whitelist !== undefined && options.whitelist !== null;
    const whitelistRules = whitelistConfigured ? parseIpRules(options.whitelist ?? []) : null;
    const blacklistRules = blacklist ? parseIpRules(blacklist) : null;

    return async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        // IP клиента заполняется фреймворком в webhookHandle из сокета HTTP-запроса.
        // requestObject здесь не подходит — это распарсенное JSON-тело платформы.
        const remoteIp = ctx.platformOptions.clientIp;

        // Нет IP (bot.run() или webhookEvent() без clientIp). По умолчанию не
        // блокируем, чтобы не ломать локальную разработку; с rejectWithoutIp —
        // отклоняем: иначе забытый clientIp в serverless молча отключал whitelist.
        if (!remoteIp) {
            if (rejectWithoutIp) {
                ctx.appContext.logWarn('ipFilter: блокирован запрос без IP клиента.');
                ctx.text = deniedText;
                return;
            }
            if (!warnedNoIp) {
                warnedNoIp = true;
                ctx.appContext.logWarn(
                    'ipFilter: запрос без IP клиента пропущен без фильтрации ' +
                        '(bot.run() или webhookEvent() без аргумента clientIp). В serverless ' +
                        'передайте IP из события в webhookEvent(body, headers, clientIp); ' +
                        'чтобы отклонять такие запросы, включите rejectWithoutIp.',
                );
            }
            await next();
            return;
        }

        // Если задан whitelist — должен быть match
        if (whitelistRules) {
            // Все записи whitelist невалидны: молча пропустить значило бы открыть
            // доступ каждому IP из-за опечатки в конфиге — блокируем всех.
            if (!whitelistRules.length) {
                if (!warnedEmptyWhitelist) {
                    warnedEmptyWhitelist = true;
                    ctx.appContext.logWarn(
                        'ipFilter: whitelist задан, но не содержит валидных CIDR — все запросы блокированы.',
                    );
                }
                ctx.text = deniedText;
                return;
            }
            const ipParsed = parseIp(remoteIp);
            const matched = ipParsed !== null && ipInRules(ipParsed, whitelistRules);
            if (!matched) {
                ctx.appContext.logWarn(`ipFilter: блокирован запрос с небелого IP=${remoteIp}`);
                ctx.text = deniedText;
                return;
            }
            await next();
            return;
        }

        // Если задан blacklist — должен НЕ быть match
        if (blacklistRules && blacklistRules.length) {
            const ipParsed = parseIp(remoteIp);
            if (ipParsed !== null && ipInRules(ipParsed, blacklistRules)) {
                ctx.appContext.logWarn(`ipFilter: блокирован запрос с чёрного IP=${remoteIp}`);
                ctx.text = deniedText;
                return;
            }
        }

        await next();
    };
}
