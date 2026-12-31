'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { resolveProjectEnv } = require(path.join(__dirname, 'WebhookController.js'));
const { KNOWN_ENV_NAMES } = require(path.join(__dirname, '..', 'envTemplate.js'));
const { utils } = require(path.join(__dirname, '..', 'utils.js'));

/** Таймаут одного запроса к API платформы, мс. */
const REQUEST_TIMEOUT = 10_000;

/** Метки строк отчёта. */
const MARK = { ok: '✓', warn: '⚠', error: '✗', info: 'ℹ' };

/**
 * Делает текст из ответа платформы безопасным для терминала: экранирует
 * управляющие символы, маскирует секреты в query и ограничивает длину.
 * @param {unknown} value Текст строки отчёта
 * @returns {string} Однострочный безопасный текст
 */
function sanitizeReportText(value) {
    return utils.sanitizeCliText(value);
}

/**
 * Выполняет запрос к API платформы и разбирает JSON-ответ. Не бросает исключений:
 * сетевая ошибка возвращается полем `error`. Текст ошибки не содержит URL — в адресе
 * Telegram API есть токен бота.
 * @param {typeof fetch} fetchImpl HTTP-клиент
 * @param {string} url Адрес метода
 * @param {RequestInit} [init] Параметры запроса
 * @returns {Promise<{ok: boolean, status: number, body: Record<string, any>, error?: string}>}
 */
async function requestJson(fetchImpl, url, init = {}) {
    let response;
    try {
        response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    } catch (e) {
        const reason = e && e.name === 'TimeoutError' ? 'нет ответа за 10 с' : e && e.message;
        return { ok: false, status: 0, body: {}, error: reason || String(e) };
    }
    let body = {};
    try {
        body = (await response.json()) || {};
    } catch {
        // Не JSON — ниже сработает проверка статуса.
    }
    return { ok: response.ok, status: response.status, body };
}

/**
 * Причина неудачного ответа платформы для отчёта.
 * @param {{status: number, body: Record<string, any>, error?: string}} res Ответ
 * @returns {string} Причина
 */
function describeFailure(res) {
    if (res.error) {
        return res.error;
    }
    const detail =
        res.body.description ||
        res.body.message ||
        res.body.status_message ||
        (res.body.error && res.body.error.error_msg);
    return detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`;
}

/**
 * Проверки Telegram: токен (getMe) и состояние вебхука (getWebhookInfo).
 * @param {{token: string, env: (name: string) => string, fetchImpl: typeof fetch}} ctx Контекст
 * @returns {Promise<Array<[string, string]>>} Строки отчёта [метка, текст]
 */
async function checkTelegram({ token, env, fetchImpl }) {
    const base = `https://api.telegram.org/bot${token}/`;
    const me = await requestJson(fetchImpl, base + 'getMe');
    if (!me.ok || me.body.ok !== true) {
        return [['error', `токен не принят: ${describeFailure(me)}`]];
    }
    const lines = [['ok', `токен рабочий (@${me.body.result && me.body.result.username})`]];
    const info = await requestJson(fetchImpl, base + 'getWebhookInfo');
    if (!info.ok || info.body.ok !== true) {
        lines.push(['warn', `не удалось получить состояние вебхука: ${describeFailure(info)}`]);
        return lines;
    }
    const webhook = info.body.result || {};
    if (!webhook.url) {
        lines.push([
            'info',
            'вебхук не зарегистрирован: получайте обновления через bot.startPolling() ' +
                'или зарегистрируйте вебхук: npx umbot webhook telegram <https-url>',
        ]);
        return lines;
    }
    lines.push(['ok', `вебхук: ${webhook.url}`]);
    if (webhook.pending_update_count > 0) {
        lines.push(['warn', `ждут доставки обновлений: ${webhook.pending_update_count}`]);
    }
    if (webhook.last_error_message) {
        const when = webhook.last_error_date
            ? ` (${new Date(webhook.last_error_date * 1000).toLocaleString('ru-RU')})`
            : '';
        lines.push(['warn', `последняя ошибка доставки${when}: ${webhook.last_error_message}`]);
    }
    if (!env('TELEGRAM_WEBHOOK_SECRET')) {
        lines.push([
            'warn',
            'TELEGRAM_WEBHOOK_SECRET не задан — вебхук принимает запросы без проверки подписи. ' +
                'Перерегистрируйте его: npx umbot webhook telegram <https-url>',
        ]);
    }
    return lines;
}

/**
 * Проверки MAX: токен (GET /me) и подписки на вебхук (GET /subscriptions).
 * @param {{token: string, env: (name: string) => string, fetchImpl: typeof fetch}} ctx Контекст
 * @returns {Promise<Array<[string, string]>>} Строки отчёта
 */
async function checkMax({ token, env, fetchImpl }) {
    const init = { headers: { Authorization: token } };
    const me = await requestJson(fetchImpl, 'https://platform-api2.max.ru/me', init);
    if (!me.ok) {
        return [['error', `токен не принят: ${describeFailure(me)}`]];
    }
    const name = me.body.username ? `@${me.body.username}` : me.body.first_name;
    const lines = [['ok', `токен рабочий (${name})`]];
    const subs = await requestJson(fetchImpl, 'https://platform-api2.max.ru/subscriptions', init);
    if (!subs.ok) {
        lines.push(['warn', `не удалось получить подписки: ${describeFailure(subs)}`]);
        return lines;
    }
    const urls = (subs.body.subscriptions || []).map((s) => s && s.url).filter(Boolean);
    if (urls.length === 0) {
        lines.push([
            'info',
            'вебхук не зарегистрирован: получайте обновления через bot.startPolling() ' +
                'или зарегистрируйте вебхук: npx umbot webhook max <https-url>',
        ]);
        return lines;
    }
    lines.push(['ok', `вебхук: ${urls.join(', ')}`]);
    if (!env('MAX_WEBHOOK_SECRET')) {
        lines.push([
            'warn',
            'MAX_WEBHOOK_SECRET не задан — вебхук принимает запросы без проверки подписи. ' +
                'Перерегистрируйте его: npx umbot webhook max <https-url>',
        ]);
    }
    return lines;
}

/**
 * Проверки VK: токен сообщества (groups.getById) и настройки Callback API в .env.
 * @param {{token: string, env: (name: string) => string, fetchImpl: typeof fetch}} ctx Контекст
 * @returns {Promise<Array<[string, string]>>} Строки отчёта
 */
async function checkVk({ token, env, fetchImpl }) {
    const res = await requestJson(fetchImpl, 'https://api.vk.ru/method/groups.getById', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: token, v: '5.199' }).toString(),
    });
    if (!res.ok || res.body.error) {
        return [['error', `токен не принят: ${describeFailure(res)}`]];
    }
    const response = res.body.response;
    const group = Array.isArray(response)
        ? response[0]
        : response && response.groups && response.groups[0];
    if (!group) {
        return [['error', 'токен не относится к сообществу: нужен токен сообщества (VK_TOKEN)']];
    }
    const lines = [['ok', `токен рабочий (сообщество «${group.name}»)`]];
    if (!env('VK_SECRET_KEY')) {
        lines.push([
            'warn',
            'VK_SECRET_KEY не задан — Callback API принимает запросы без проверки секрета ' +
                '(для bot.startPolling() не нужен)',
        ]);
    }
    if (!env('VK_CONFIRMATION_TOKEN')) {
        lines.push([
            'info',
            'VK_CONFIRMATION_TOKEN не задан — он нужен, чтобы подтвердить сервер Callback API',
        ]);
    }
    return lines;
}

/**
 * Проверки Viber: токен и адрес вебхука (get_account_info).
 * @param {{token: string, fetchImpl: typeof fetch}} ctx Контекст
 * @returns {Promise<Array<[string, string]>>} Строки отчёта
 */
async function checkViber({ token, fetchImpl }) {
    const res = await requestJson(fetchImpl, 'https://chatapi.viber.com/pa/get_account_info', {
        method: 'POST',
        headers: { 'X-Viber-Auth-Token': token, 'Content-Type': 'application/json' },
        body: '{}',
    });
    if (!res.ok || res.body.status !== 0) {
        return [['error', `токен не принят: ${describeFailure(res)}`]];
    }
    const lines = [['ok', `токен рабочий (${res.body.name})`]];
    lines.push(
        res.body.webhook
            ? ['ok', `вебхук: ${res.body.webhook}`]
            : [
                  'warn',
                  'вебхук не зарегистрирован — Viber работает только через вебхук (set_webhook)',
              ],
    );
    return lines;
}

/**
 * Проверка токена Алисы: квота загрузки картинок и звуков (GET /api/v1/status).
 * @param {{token: string, fetchImpl: typeof fetch}} ctx Контекст
 * @returns {Promise<Array<[string, string]>>} Строки отчёта
 */
async function checkAlisa({ token, fetchImpl }) {
    const res = await requestJson(fetchImpl, 'https://dialogs.yandex.net/api/v1/status', {
        headers: { Authorization: `OAuth ${token}` },
    });
    if (!res.ok) {
        return [['error', `токен не принят: ${describeFailure(res)}`]];
    }
    const mb = (bytes) => `${Math.round((Number(bytes) || 0) / 1024 / 1024)} МБ`;
    const images = (res.body.images && res.body.images.quota) || {};
    const sounds = (res.body.sounds && res.body.sounds.quota) || {};
    return [
        [
            'ok',
            `токен рабочий (картинки: ${mb(images.used)} из ${mb(images.total)}, ` +
                `звуки: ${mb(sounds.used)} из ${mb(sounds.total)})`,
        ],
    ];
}

/**
 * Платформы: переменная токена (`legacyEnv` — устаревшее имя, которое фреймворк тоже читает)
 * и проверка по API (без проверки — только наличие токена).
 */
const PLATFORMS = [
    { title: 'Telegram', tokenEnv: 'TELEGRAM_TOKEN', check: checkTelegram },
    { title: 'MAX', tokenEnv: 'MAX_TOKEN', check: checkMax },
    { title: 'VK', tokenEnv: 'VK_TOKEN', check: checkVk },
    { title: 'Viber', tokenEnv: 'VIBER_TOKEN', check: checkViber },
    { title: 'Алиса', tokenEnv: 'ALISA_TOKEN', legacyEnv: 'YANDEX_TOKEN', check: checkAlisa },
    { title: 'Сбер Салют', tokenEnv: 'SMARTAPP_TOKEN', check: null },
    { title: 'Маруся', tokenEnv: 'MARUSIA_TOKEN', check: null },
];

/**
 * Разбирает версию `major[.minor[.patch]]` (допускаются префикс `v` и суффикс prerelease).
 * @param {string} value Строка версии
 * @returns {[number, number, number] | null} Компоненты версии или null
 */
function parseVersion(value) {
    let text = String(value || '').trim();
    if (text.startsWith('v')) {
        text = text.slice(1);
    }
    const suffix = text.search(/[-+]/);
    if (suffix >= 0) {
        text = text.slice(0, suffix);
    }
    const parts = text.split('.');
    if (parts.length < 1 || parts.length > 3 || parts.some((part) => !/^\d+$/.test(part))) {
        return null;
    }
    const numbers = parts.map(Number);
    return [numbers[0] ?? 0, numbers[1] ?? 0, numbers[2] ?? 0];
}

/**
 * Сравнивает две версии по компонентам major/minor/patch.
 * @param {[number, number, number]} left Версия слева
 * @param {[number, number, number]} right Версия справа
 * @returns {number} -1, 0 или 1
 */
function compareVersions(left, right) {
    for (let i = 0; i < 3; i++) {
        if (left[i] !== right[i]) {
            return left[i] > right[i] ? 1 : -1;
        }
    }
    return 0;
}

/**
 * Проверяет одно ограничение (`>=20`, `^20.19.0`, `~20.19`).
 * @param {[number, number, number]} have Текущая версия
 * @param {string} token Одно ограничение
 * @returns {boolean | null} Результат или null, если ограничение не разобрано
 */
function checkComparator(have, token) {
    const text = String(token || '').trim();
    const operators = ['>=', '<=', '>', '<', '=', '^', '~'];
    let operator = '';
    let rest = text;
    for (const candidate of operators) {
        if (text.startsWith(candidate)) {
            operator = candidate;
            rest = text.slice(candidate.length).trim();
            break;
        }
    }
    if (rest.startsWith('v')) {
        rest = rest.slice(1);
    }
    const suffix = rest.search(/[-+]/);
    if (suffix >= 0) {
        const versionPart = rest.slice(0, suffix);
        if (versionPart.split('.').length !== 3) {
            return null;
        }
        rest = versionPart;
    }
    const parts = rest.split('.');
    if (parts.length < 1 || parts.length > 3 || parts.some((part) => !/^\d+$/.test(part))) {
        return null;
    }
    const major = Number(parts[0]);
    const hasMinor = parts.length > 1;
    const hasPatch = parts.length > 2;
    const minor = hasMinor ? Number(parts[1]) : 0;
    const patch = hasPatch ? Number(parts[2]) : 0;
    const base = [major, minor, patch];
    const cmp = compareVersions(have, base);
    const nextBoundary = hasMinor ? [major, minor + 1, 0] : [major + 1, 0, 0];
    switch (operator) {
        case '>=':
            return cmp >= 0;
        case '>':
            // `>20` в semver — начиная со следующей мажорной версии, не с 20.0.1.
            return hasPatch ? cmp > 0 : compareVersions(have, nextBoundary) >= 0;
        case '<=':
            // `<=20` включает весь минор 20.x, то есть строго меньше 21.0.0.
            return hasPatch ? cmp <= 0 : compareVersions(have, nextBoundary) < 0;
        case '<':
            return cmp < 0;
        case '^': {
            if (cmp < 0) {
                return false;
            }
            let upper;
            if (major > 0 || !hasMinor) {
                upper = [major + 1, 0, 0];
            } else if (minor > 0 || !hasPatch) {
                upper = [0, minor + 1, 0];
            } else {
                upper = [0, 0, patch + 1];
            }
            return compareVersions(have, upper) < 0;
        }
        case '~': {
            if (cmp < 0) {
                return false;
            }
            return compareVersions(have, nextBoundary) < 0;
        }
        default: {
            if (!hasMinor) {
                return compareVersions(have, [major, 0, 0]) >= 0 && have[0] === major;
            }
            if (!hasPatch) {
                return (
                    compareVersions(have, [major, minor, 0]) >= 0 &&
                    have[0] === major &&
                    have[1] === minor
                );
            }
            return cmp === 0;
        }
    }
}

/**
 * Проверяет требование `engines.node` (`>=20.19.0`, `^20`, `>=20 <24`, альтернативы `||`).
 * @param {string} version Текущая версия (`process.versions.node`)
 * @param {string} requirement Требование из `engines.node`
 * @returns {boolean | null} Результат или null, если требование не разобрано
 */
function checkRequirement(version, requirement) {
    const text = String(requirement || '').trim();
    if (!text) {
        return true;
    }
    const have = parseVersion(version);
    if (!have) {
        return null;
    }
    const alternatives = text
        .split('||')
        .map((part) => part.trim())
        .filter(Boolean);
    let parsedAny = false;
    let hadUnparsed = false;
    for (const alternative of alternatives) {
        let alternativeOk = true;
        let alternativeParsed = true;
        const tokens = alternative.split(/\s+/);
        for (let i = 0; i < tokens.length; i++) {
            let token = tokens[i];
            // В semver допускается пробел между оператором и версией: `>= 20.19.0`.
            if (/^(>=|<=|>|<|=|\^|~)$/.test(token) && tokens[i + 1] !== undefined) {
                token += tokens[++i];
            }
            const result = checkComparator(have, token);
            if (result === null) {
                alternativeParsed = false;
                break;
            }
            if (!result) {
                alternativeOk = false;
            }
        }
        if (!alternativeParsed) {
            hadUnparsed = true;
            continue;
        }
        parsedAny = true;
        if (alternativeOk) {
            return true;
        }
    }
    return hadUnparsed || !parsedAny ? null : false;
}

/**
 * Сравнивает версию Node.js с требованием вида `>=20.19.0`, `^20.19.0` или `>=20 <24`.
 * @param {string} version Текущая версия (`process.versions.node`)
 * @param {string} requirement Требование из `engines.node`
 * @returns {boolean} true, если версия подходит (или требование не разобрано)
 */
function satisfiesMinVersion(version, requirement) {
    return checkRequirement(version, requirement) !== false;
}

/** Проверка .env в .gitignore — общий хелпер cli/utils.js. */
const isEnvIgnored = utils.isEnvIgnored;

/**
 * Диагностика проекта umbot: версия Node.js, установленный umbot, .env и его место
 * в .gitignore, токены платформ (запросом к API), состояние вебхуков Telegram, MAX
 * и Viber. Токены в вывод не попадают. Сетевые проверки отключаются `offline`.
 *
 * @param {object} [options] Параметры
 * @param {string} [options.cwd=process.cwd()] Каталог проекта
 * @param {string} [options.envPath] Путь к .env (по умолчанию `<cwd>/.env`)
 * @param {boolean} [options.offline=false] Не обращаться к API платформ
 * @param {typeof fetch} [options.fetchImpl=fetch] HTTP-клиент (подменяется в тестах)
 * @param {(line: string) => void} [options.print=console.log] Вывод строки отчёта
 * @returns {Promise<{errors: number, warnings: number}>} Число ошибок и предупреждений
 */
async function runDoctor({
    cwd = process.cwd(),
    envPath,
    offline = false,
    fetchImpl = fetch,
    print = console.log,
} = {}) {
    const counters = { errors: 0, warnings: 0 };
    const report = (mark, text, indent = '  ') => {
        if (mark === 'error') counters.errors++;
        if (mark === 'warn') counters.warnings++;
        print(`${indent}${MARK[mark]} ${sanitizeReportText(text)}`);
    };

    print('Окружение');
    const cliEngines = require(path.join(__dirname, '..', '..', 'package.json')).engines || {};
    const requirements = [];
    if (cliEngines.node) {
        requirements.push({ owner: 'umbot', requirement: cliEngines.node });
    }
    const projectPackage = path.join(cwd, 'package.json');
    if (fs.existsSync(projectPackage)) {
        try {
            const projectEngines = JSON.parse(fs.readFileSync(projectPackage, 'utf8')).engines;
            if (projectEngines && typeof projectEngines.node === 'string') {
                requirements.unshift({ owner: 'проект', requirement: projectEngines.node });
            }
        } catch {
            report(
                'warn',
                'не удалось прочитать package.json проекта — проверка Node по требованиям umbot',
            );
        }
    }
    const nodeVersion = process.versions.node;
    const failedRequirements = [];
    const unresolvedRequirements = [];
    for (const requirement of requirements) {
        const result = checkRequirement(nodeVersion, requirement.requirement);
        if (result === false) {
            failedRequirements.push(requirement);
        } else if (result === null) {
            unresolvedRequirements.push(requirement);
        }
    }
    for (const { owner, requirement } of failedRequirements) {
        report('error', `Node.js ${nodeVersion}, а ${owner} требует ${requirement}`);
    }
    for (const { owner, requirement } of unresolvedRequirements) {
        report(
            'warn',
            `Node.js ${nodeVersion}: требование ${owner} «${requirement}» не разобрано — проверьте его вручную`,
        );
    }
    if (failedRequirements.length === 0) {
        if (requirements.length === 0) {
            report('warn', 'требование к версии Node.js не задано ни в проекте, ни в umbot');
        } else if (unresolvedRequirements.length === 0) {
            report('ok', `Node.js ${nodeVersion}`);
        }
    }

    const installed = path.join(cwd, 'node_modules', 'umbot', 'package.json');
    if (fs.existsSync(installed)) {
        report('ok', `umbot ${JSON.parse(fs.readFileSync(installed, 'utf8')).version} установлен`);
    } else {
        report('warn', 'umbot не найден в node_modules — выполните npm install');
    }

    const resolvedEnv = envPath ? path.resolve(cwd, envPath) : path.join(cwd, '.env');
    const hasEnv = fs.existsSync(resolvedEnv);
    if (hasEnv) {
        report('ok', `.env найден (${path.relative(cwd, resolvedEnv) || '.env'})`);
        if (!isEnvIgnored(resolvedEnv, cwd)) {
            const envLabel = path.relative(cwd, resolvedEnv) || '.env';
            report('error', `${envLabel} не указан в .gitignore — токены попадут в git`);
        }
    } else {
        report('warn', '.env не найден — создайте его: npx umbot add env');
    }

    const { env: fileEnv, fromFile } = resolveProjectEnv(resolvedEnv);
    const env = (name) => fileEnv[name] || '';
    if (fromFile) {
        const ignored = KNOWN_ENV_NAMES.filter((name) => !fileEnv[name] && process.env[name]);
        if (ignored.length) {
            const envLabel = path.relative(cwd, resolvedEnv) || '.env';
            report(
                'warn',
                `Переменные окружения ${ignored.join(', ')} не будут прочитаны: найден ${envLabel}, он единственный источник. Перенесите значения в файл или задайте env: 'local'.`,
            );
        }
    }

    print('');
    print('Платформы');
    const skipped = [];
    for (const platform of PLATFORMS) {
        const token = env(platform.tokenEnv) || (platform.legacyEnv ? env(platform.legacyEnv) : '');
        if (!token) {
            skipped.push(platform.title);
            continue;
        }
        print(`  ${platform.title} (${platform.tokenEnv})`);
        if (!platform.check) {
            report('info', 'токен задан; проверки по API для платформы нет', '    ');
        } else if (offline) {
            report('info', 'токен задан; проверка по API пропущена (--offline)', '    ');
        } else {
            for (const [mark, text] of await platform.check({ token, env, fetchImpl })) {
                // Текст ошибки fetch может содержать URL, а в адресе Telegram API — токен.
                report(mark, text.split(token).join('***'), '    ');
            }
        }
    }
    if (skipped.length === PLATFORMS.length) {
        report('warn', 'не задан ни один токен платформы — заполните .env');
    } else if (skipped.length) {
        report('info', `без токена: ${skipped.join(', ')}`);
    }

    print('');
    print(
        counters.errors || counters.warnings
            ? `Итог: ошибок — ${counters.errors}, предупреждений — ${counters.warnings}.`
            : 'Итог: проблем не найдено.',
    );
    return counters;
}

module.exports = { runDoctor, satisfiesMinVersion };
