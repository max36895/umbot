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
     * пропускаются: опечатка в правиле не блокирует адрес. О недопустимом
     * префиксе IPv4-mapped фильтр предупреждает один раз.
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

const IPV4_MAX_VALUE = 0xffffffffn;
const IPV4_MAPPED_PREFIX = '::ffff:';
const ASCII_DOT = 46;
const ASCII_ZERO = 48;
const ASCII_NINE = 57;

/**
 * Читает четыре десятичных октета IPv4 без промежуточных строк.
 */
function parseIpv4(ip: string): number | null {
    const address = ip.trim();
    let value = 0;
    let octet = 0;
    let digits = 0;
    let separators = 0;
    for (let i = 0; i < address.length; i++) {
        const code = address.charCodeAt(i);
        if (code === ASCII_DOT) {
            if (digits === 0 || separators === 3) {
                return null;
            }
            separators++;
            value = (value << 8) | octet;
            octet = 0;
            digits = 0;
            continue;
        }
        if (code < ASCII_ZERO || code > ASCII_NINE || digits === 3) {
            return null;
        }
        octet = octet * 10 + code - ASCII_ZERO;
        if (octet > 255) {
            return null;
        }
        digits++;
    }
    return digits > 0 && separators === 3 ? ((value << 8) | octet) >>> 0 : null;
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
                values.push(BigInt(v4 >>> 16), BigInt(v4 & 0xffff));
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
 * Возвращает IPv4 (включая IPv4-mapped) как number, IPv6 — как bigint.
 */
function parseIp(ip: string): number | bigint | null {
    if (!ip.includes(':')) {
        return parseIpv4(ip);
    }
    // У dual-stack сокета обычно dotted-quad. Скобки, зону и hex-форму разбирает IPv6.
    if (ip.startsWith(IPV4_MAPPED_PREFIX) && ip.includes('.', IPV4_MAPPED_PREFIX.length)) {
        const ipv4 = parseIpv4(ip.slice(IPV4_MAPPED_PREFIX.length));
        if (ipv4 !== null) {
            return ipv4;
        }
    }
    const ipv6 = parseIpv6(ip);
    return ipv6 !== null && ipv6 >> 32n === 0xffffn ? Number(ipv6 & IPV4_MAX_VALUE) : ipv6;
}

/**
 * Разбирает длину префикса CIDR. У отдельного адреса учитываются все биты.
 */
function parsePrefix(prefixText: string | undefined, width: number): number | null {
    if (prefixText === undefined) {
        return width;
    }
    if (!/^\d{1,3}$/.test(prefixText.trim())) {
        return null;
    }
    const prefix = Number(prefixText);
    return prefix <= width ? prefix : null;
}

interface IIpRule<T extends number | bigint> {
    value: T;
    mask: T;
}

interface IParsedRules {
    ipv4: IIpRule<number>[];
    ipv6: IIpRule<bigint>[];
    invalidMappedPrefixes: number;
}

function matchesIpv4(ip: number, rules: readonly IIpRule<number>[]): boolean {
    for (const rule of rules) {
        if ((ip & rule.mask) === rule.value) {
            return true;
        }
    }
    return false;
}

/** IPv4-compatible клиент проверяется по обеим версиям правил. */
function ipInRules(address: string, rules: IParsedRules): boolean {
    const ip = parseIp(address);
    if (ip === null) {
        return false;
    }
    if (typeof ip === 'number') {
        return matchesIpv4(ip, rules.ipv4);
    }
    for (const rule of rules.ipv6) {
        if ((ip & rule.mask) === rule.value) {
            return true;
        }
    }
    // :: и ::1 остаются IPv6 при любой записи адреса.
    return ip > 1n && ip <= IPV4_MAX_VALUE && matchesIpv4(Number(ip), rules.ipv4);
}

/** Компилирует CIDR один раз при создании фильтра, без разбора правил на запросе. */
function parseIpRules(list: string[]): IParsedRules {
    const rules: IParsedRules = { ipv4: [], ipv6: [], invalidMappedPrefixes: 0 };
    for (const cidr of list) {
        const [ipText, prefixText, ...extra] = cidr.split('/');
        const source = ipText?.trim() ?? '';
        const ip = parseIp(source);
        if (ip === null) {
            continue;
        }
        if (typeof ip === 'number') {
            const mapped = source.includes(':');
            let prefix = extra.length === 0 ? parsePrefix(prefixText, mapped ? 128 : 32) : null;
            // У mapped-адреса старшие 96 бит фиксированы. Сохраняем короткие /0…/32
            // как прежний IPv4-синтаксис, а /96…/128 переводим в его CIDR.
            if (mapped && prefix !== null && prefix > 32) {
                prefix = prefix >= 96 ? prefix - 96 : null;
            }
            if (mapped && prefix === null) {
                rules.invalidMappedPrefixes++;
            }
            if (prefix !== null) {
                // Сдвиг JS на 32 бита равен сдвигу на ноль, маску /0 задаём отдельно.
                const mask = prefix === 0 ? 0 : -1 << (32 - prefix);
                rules.ipv4.push({ value: ip & mask, mask });
            }
        } else {
            const prefix = extra.length === 0 ? parsePrefix(prefixText, 128) : null;
            if (prefix !== null) {
                const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
                rules.ipv6.push({ value: ip & mask, mask });
            }
        }
    }
    return rules;
}

/**
 * Middleware для фильтрации входящих запросов по IP-адресу клиента.
 *
 * IPv4-mapped адреса проверяются по IPv4. В обоих списках mapped-префиксы
 * /96–/128 преобразуются в IPv4 /0–/32, а короткие /0–/32 остаются
 * IPv4-псевдонимами. Остальные mapped-префиксы пропускаются с предупреждением.
 * Для IPv4-compatible адресов действуют и IPv6-правила, и правила для вложенного IPv4-адреса.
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
    const activeBlacklist =
        blacklistRules && (blacklistRules.ipv4.length || blacklistRules.ipv6.length)
            ? blacklistRules
            : null;

    let invalidMappedPrefixes = (whitelistRules ?? blacklistRules)?.invalidMappedPrefixes ?? 0;

    return async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        if (invalidMappedPrefixes > 0) {
            ctx.appContext.logWarn(
                'ipFilter: пропущены IPv4-mapped CIDR с недопустимым префиксом. ' +
                    'Используйте обычный IPv4 или mapped-префикс от 96 до 128 (IPv4-псевдонимы от 0 до 32 также поддерживаются).',
            );
            invalidMappedPrefixes = 0;
        }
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
            if (!whitelistRules.ipv4.length && !whitelistRules.ipv6.length) {
                if (!warnedEmptyWhitelist) {
                    warnedEmptyWhitelist = true;
                    ctx.appContext.logWarn(
                        'ipFilter: whitelist задан, но не содержит валидных CIDR — все запросы блокированы.',
                    );
                }
                ctx.text = deniedText;
                return;
            }
            if (!ipInRules(remoteIp, whitelistRules)) {
                ctx.appContext.logWarn(`ipFilter: блокирован запрос с небелого IP=${remoteIp}`);
                ctx.text = deniedText;
                return;
            }
            await next();
            return;
        }

        // Если задан blacklist — должен НЕ быть match
        if (activeBlacklist && ipInRules(remoteIp, activeBlacklist)) {
            ctx.appContext.logWarn(`ipFilter: блокирован запрос с чёрного IP=${remoteIp}`);
            ctx.text = deniedText;
            return;
        }

        await next();
    };
}
