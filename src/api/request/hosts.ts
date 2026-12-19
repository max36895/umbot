/**
 * Проверка хостов URL на приватные и зарезервированные адреса.
 *
 * Ссылки на файлы приходят из payload вебхука, который на платформах без подписи
 * контролирует отправитель: без проверки бот по команде атакующего выполняет
 * GET на внутренние адреса (метаданные облака, локальные сервисы). Проверка
 * синтаксическая (без DNS-запросов): IPv4 и IPv6-литералы разбираются целиком,
 * включая IPv4-в-IPv6 (mapped, compatible, translated), NAT64 и 6to4; всё вне
 * публичного `2000::/3` и специальные диапазоны запрещены. Зарезервированные
 * имена проверяются отдельно. Загрузчик применяет эту же проверку к адресам,
 * которые сетевой клиент получает перед соединением.
 * @internal Модуль внутренний: используется загрузчиком вложений, в публичный
 * API не входит.
 */

/** Приватные и зарезервированные диапазоны IPv4: [начало, конец] числом. */
const BLOCKED_IPV4_RANGES: readonly (readonly [number, number])[] = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8 — «этот хост»
    [0x0a000000, 0x0affffff], // 10.0.0.0/8 — приватная
    [0x64400000, 0x647fffff], // 100.64.0.0/10 — CGNAT
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 — loopback
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 — link-local и метаданные облака
    [0xac100000, 0xac1fffff], // 172.16.0.0/12 — приватная
    [0xc0000000, 0xc00000ff], // 192.0.0.0/24 — специальные назначения IETF
    [0xc0000200, 0xc00002ff], // 192.0.2.0/24 — TEST-NET-1
    [0xc0586300, 0xc05863ff], // 192.88.99.0/24 — зарезервирован
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 — приватная
    [0xc6120000, 0xc613ffff], // 198.18.0.0/15 — бенчмарки
    [0xc6336400, 0xc63364ff], // 198.51.100.0/24 — TEST-NET-2
    [0xcb007100, 0xcb0071ff], // 203.0.113.0/24 — TEST-NET-3
    [0xe0000000, 0xefffffff], // 224.0.0.0/4 — multicast
    [0xf0000000, 0xffffffff], // 240.0.0.0/4 — зарезервирована, включая broadcast
];

/** Имена хостов, зарезервированные для частного использования. */
const BLOCKED_NAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * Разбирает половину IPv6-литерала (до или после `::`) в hextets.
 * Последняя группа может быть IPv4-хвостом (`::ffff:169.254.169.254`).
 * @param part Часть адреса без `::`
 * @returns Hextets или `null`, если запись некорректна
 */
function parseIpv6Part(part: string): number[] | null {
    if (part === '') {
        return [];
    }
    const groups = part.split(':');
    const result: number[] = [];
    for (let index = 0; index < groups.length; index++) {
        const group = groups[index];
        if (group === undefined || group === '') {
            return null;
        }
        if (group.includes('.')) {
            if (index !== groups.length - 1) {
                return null;
            }
            const octets = group.split('.');
            const [o0, o1, o2, o3] = octets;
            if (
                octets.length !== 4 ||
                o0 === undefined ||
                o1 === undefined ||
                o2 === undefined ||
                o3 === undefined
            ) {
                return null;
            }
            if (
                !/^\d{1,3}$/u.test(o0) ||
                !/^\d{1,3}$/u.test(o1) ||
                !/^\d{1,3}$/u.test(o2) ||
                !/^\d{1,3}$/u.test(o3)
            ) {
                return null;
            }
            const v0 = Number(o0);
            const v1 = Number(o1);
            const v2 = Number(o2);
            const v3 = Number(o3);
            if ([v0, v1, v2, v3].some((value) => value > 255)) {
                return null;
            }
            result.push(v0 * 256 + v1, v2 * 256 + v3);
            continue;
        }
        if (!/^[0-9a-f]{1,4}$/iu.test(group)) {
            return null;
        }
        result.push(parseInt(group, 16));
    }
    return result;
}

/**
 * Разбирает IPv6-литерал (без скобок и зоны) в восемь hextets.
 * @param host IPv6 без скобок
 * @returns Восемь hextets или `null`, если запись некорректна
 */
function parseIpv6(host: string): number[] | null {
    // Максимальная длина полного литерала с IPv4-хвостом — 45 символов.
    if (host.length === 0 || host.length > 45) {
        return null;
    }
    const parts = host.split('::');
    if (parts.length > 2) {
        return null;
    }
    const left = parseIpv6Part(parts[0] ?? '');
    const right = parts.length === 2 ? parseIpv6Part(parts[1] ?? '') : [];
    if (left === null || right === null) {
        return null;
    }
    if (parts.length === 1) {
        return left.length === 8 ? left : null;
    }
    if (left.length + right.length > 8) {
        return null;
    }
    return left.concat(new Array<number>(8 - left.length - right.length).fill(0), right);
}

/**
 * Проверяет IPv4-значение (32 бита) на приватные и зарезервированные диапазоны.
 * @param value Адрес числом
 * @returns true — адрес запрещён
 */
function isBlockedIpv4Value(value: number): boolean {
    for (const [start, end] of BLOCKED_IPV4_RANGES) {
        if (value >= start && value <= end) {
            return true;
        }
    }
    return false;
}

/**
 * Проверяет переходные IPv6-формы со встроенным IPv4.
 * @param address Разобранный адрес
 * @returns true/false — форма распознана и IPv4 проверен; `null` — форма обычная
 */
function blockedIpv4Transition(address: readonly number[]): boolean | null {
    const [h0, h1, h2, h3, h4, h5, h6, h7] = address;
    if (
        h0 === undefined ||
        h1 === undefined ||
        h2 === undefined ||
        h3 === undefined ||
        h4 === undefined ||
        h5 === undefined ||
        h6 === undefined ||
        h7 === undefined
    ) {
        return true;
    }
    const zeros = (from: number, to: number): boolean => {
        for (let index = from; index < to; index++) {
            if (address[index] !== 0) {
                return false;
            }
        }
        return true;
    };
    // Старшие bits IPv4-хвоста; умножение, а не `<<`: битовые операции дают
    // знаковый int32, и адреса ≥ 128.0.0.0 становились отрицательными.
    const ipv4 = h6 * 65536 + h7;
    if (zeros(0, 6)) {
        return isBlockedIpv4Value(ipv4); // ::/96 — IPv4-compatible, включая :: и ::1
    }
    if (zeros(0, 5) && h5 === 0xffff) {
        return isBlockedIpv4Value(ipv4); // ::ffff:0:0/96 — IPv4-mapped
    }
    if (zeros(0, 4) && h4 === 0xffff && h5 === 0) {
        return isBlockedIpv4Value(ipv4); // ::ffff:0:0/96 — IPv4-translated
    }
    if (h0 === 0x0064 && h1 === 0xff9b) {
        if (h2 === 0x0001) {
            return true; // 64:ff9b:1::/48 — NAT64 local-use
        }
        return zeros(2, 6) ? isBlockedIpv4Value(ipv4) : true; // WKP или иной 64:ff9b
    }
    if (h0 === 0x2002) {
        return isBlockedIpv4Value(h1 * 65536 + h2); // 2002::/16 — 6to4
    }
    return null;
}

/**
 * Проверяет специальные IPv6-диапазоны публичного unicast.
 * @param h0 Первый hextet
 * @param h1 Второй hextet
 * @param h2 Третий hextet
 * @returns true — диапазон зарезервирован
 */
function isBlockedSpecialIpv6(h0: number, h1: number, h2: number): boolean {
    if ((h0 & 0xe000) !== 0x2000) {
        return true; // не глобальный unicast: ULA, link-local, multicast и т.п.
    }
    if (h0 === 0x2001 && h1 <= 0x01ff) {
        return true; // 2001::/23 — IETF protocol assignments (Teredo и др.)
    }
    if (h0 === 0x2001 && h1 === 0x0db8) {
        return true; // 2001:db8::/32 — документация
    }
    if (h0 === 0x2620 && h1 === 0x004f && h2 === 0x8000) {
        return true; // 2620:4f:8000::/48 — AS112
    }
    if (h0 === 0x3fff && h1 <= 0x0fff) {
        return true; // 3fff::/20 — документация
    }
    return h0 === 0x5f00; // 5f00::/16 — SRv6 SIDs
}

/**
 * Проверяет IPv6-литерал (без скобок) на приватные и зарезервированные адреса.
 *
 * Разбирается весь адрес, а не отдельные формы записи: IPv4-в-IPv6 (mapped,
 * compatible, translated), NAT64 и 6to4 проверяются по встроенному IPv4; всё
 * вне публичного `2000::/3` и специальные диапазоны запрещены. Некорректный
 * литерал тоже запрещён (fail-closed): пропускать неразобранный адрес нельзя.
 *
 * @param host IPv6 или IPv4 в записи внутри скобок
 * @returns true — хост запрещён
 */
function isBlockedIpv6(host: string): boolean {
    const address = parseIpv6(host);
    if (address === null) {
        return true;
    }
    const transition = blockedIpv4Transition(address);
    if (transition !== null) {
        return transition;
    }
    const [h0, h1, h2] = address;
    if (h0 === undefined || h1 === undefined || h2 === undefined) {
        return true;
    }
    return isBlockedSpecialIpv6(h0, h1, h2);
}

/**
 * Проверяет IPv4 (точечно-цифровая запись, WHATWG URL нормализует восьмеричные
 * и шестнадцатеричные формы) на приватные и зарезервированные диапазоны.
 * @param host Четыре числа через точку
 * @returns true — хост запрещён
 */
function isBlockedIpv4(host: string): boolean {
    const parts = host.split('.');
    if (parts.length !== 4) {
        return true; // числовой хост странной формы — запрещаем (fail-closed)
    }
    let value = 0;
    for (const part of parts) {
        const octet = Number(part);
        if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
            return true;
        }
        value = value * 256 + octet;
    }
    return isBlockedIpv4Value(value);
}

/**
 * Определяет, указывает ли хост на приватный или зарезервированный адрес:
 * IP-литералы (IPv4 и IPv6, включая IPv4-в-IPv6), loopback-имена и
 * зарезервированные суффиксы (`.localhost`, `.local`, `.internal`, `.home.arpa`).
 *
 * Обычные доменные имена (включая CDN платформ) проходят проверку: функция разбирает
 * только запись хоста, а адреса из ответа DNS проверяет загрузчик перед соединением.
 *
 * @param hostname Хост из URL или IP из DNS. IPv6 допускается со скобками и без.
 * @returns true — хост запрещён к загрузке
 *
 * @example
 * ```ts
 * isPrivateOrReservedHost('169.254.169.254'); // true — метаданные облака
 * isPrivateOrReservedHost('[64:ff9b::a9fe:a9fe]'); // true — NAT64 на link-local
 * isPrivateOrReservedHost('cdn.platform.example'); // false
 * ```
 */
export function isPrivateOrReservedHost(hostname: string): boolean {
    // Несколько точек в конце (`localhost..`) — та же loopback-запись для части резолверов.
    const host = hostname.toLowerCase().replace(/\.+$/, '');
    if (
        host === 'localhost' ||
        host === 'localhost.localdomain' ||
        BLOCKED_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
        return true;
    }
    if (host.startsWith('[') && host.endsWith(']')) {
        return isBlockedIpv6(host.slice(1, -1));
    }
    if (host.includes(':')) {
        return isBlockedIpv6(host);
    }
    // После нормализации WHATWG URL числовой хост — либо валидный IPv4, либо
    // экзотика (например, целое число без точек): запрещаем всё не-IPv4 цифровое.
    // Странные формы вроде «1..2» отсечёт сам isBlockedIpv4 (fail-closed).
    if (/^\d[\d.]*$/.test(host)) {
        return isBlockedIpv4(host);
    }
    return false;
}
