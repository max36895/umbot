'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { utils } = require(path.join(__dirname, '..', 'utils.js'));
const parseEnvValue = utils.loadParseEnvValue();
const { KNOWN_ENV_NAMES } = require(path.join(__dirname, '..', 'envTemplate.js'));

/** Таймаут запроса к API платформы при регистрации вебхука, мс. */
const REQUEST_TIMEOUT = 10_000;

/**
 * Платформы, у которых вебхук регистрируется через API вместе с секретом.
 * VK в списке нет: секретный ключ задаётся в настройках Callback API сообщества.
 */
const PLATFORMS = {
    telegram: {
        title: 'Telegram',
        tokenEnv: 'TELEGRAM_TOKEN',
        secretEnv: 'TELEGRAM_WEBHOOK_SECRET',
        /**
         * @param {string} token Токен бота
         * @param {string} url Адрес вебхука
         * @param {string} secret Секрет вебхука
         */
        request(token, url, secret) {
            return {
                url: `https://api.telegram.org/bot${token}/setWebhook`,
                init: {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url, secret_token: secret }),
                },
            };
        },
        /** @param {Record<string, unknown>} body */
        isSuccess(body) {
            return body.ok === true;
        },
    },
    max: {
        title: 'MAX',
        tokenEnv: 'MAX_TOKEN',
        secretEnv: 'MAX_WEBHOOK_SECRET',
        /**
         * @param {string} token Токен бота
         * @param {string} url Адрес вебхука
         * @param {string} secret Секрет вебхука
         */
        request(token, url, secret) {
            return {
                url: 'https://platform-api2.max.ru/subscriptions',
                init: {
                    method: 'POST',
                    headers: { Authorization: token, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url, secret }),
                },
            };
        },
        /** @param {Record<string, unknown>} body */
        isSuccess(body) {
            return body.success === true;
        },
    },
};

/**
 * Читает переменные из .env так же, как `loadEnvFile` фреймворка: строки с `#` —
 * комментарии, « #» вне кавычек начинает комментарий в конце строки, кавычки вокруг
 * значения снимаются. Иначе CLI видел бы другой токен, чем запущенный бот.
 * @param {string} envPath Путь к .env
 * @returns {Record<string, string>} Переменные файла (пусто, если файла нет)
 */
function readEnv(envPath) {
    return parseEnv(readEnvContents(envPath) ?? '');
}

/**
 * Возвращает переменные окружения проекта так же, как их читает рантайм:
 * существующий `.env` — единственный источник, без него — `process.env`.
 * @param {string} envPath Путь к .env
 * @returns {{env: Record<string, string>, snapshot: string|null, fromFile: boolean}}
 */
function resolveProjectEnv(envPath) {
    const snapshot = readEnvContents(envPath);
    if (snapshot !== null) {
        return { env: parseEnv(snapshot), snapshot, fromFile: true };
    }
    const env = {};
    for (const [name, value] of Object.entries(process.env)) {
        if (typeof value === 'string') {
            env[name] = value;
        }
    }
    return { env, snapshot: null, fromFile: false };
}

/** Снимок нужен и для проверки, что токен относится к той же версии файла. */
function readEnvContents(envPath) {
    return fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null;
}

/** Разбирает переменные из снимка .env. */
function parseEnv(content) {
    const result = {};
    for (const rawLine of content.split(/\r?\n/)) {
        // `export NAME=value` — такой же формат .env, как у shell/loadEnvFile;
        // без снятия export токен искался бы под именем «export NAME».
        const trimmed = rawLine.trim().replace(/^export\s+/, '');
        const eq = trimmed.indexOf('=');
        if (!trimmed || trimmed.startsWith('#') || eq === -1) {
            continue;
        }
        const value = parseEnvValue(trimmed.slice(eq + 1));
        if (value !== undefined && eq > 0) {
            result[trimmed.slice(0, eq).trim()] = value;
        }
    }
    return result;
}

/**
 * Возвращает отступ и префикс `export ` строки .env, чтобы заменить значение,
 * сохранив формат файла.
 * @param {string} line Исходная строка
 * @returns {string} Префикс строки
 */
function getEnvLinePrefix(line) {
    let i = 0;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) {
        i++;
    }
    const indent = line.slice(0, i);
    const rest = line.slice(i);
    if (!rest.startsWith('export')) {
        return indent;
    }
    let j = 6;
    while (j < rest.length && (rest[j] === ' ' || rest[j] === '\t')) {
        j++;
    }
    return j > 6 && j < rest.length ? `${indent}${rest.slice(0, j)}` : indent;
}

/**
 * Готовит .env с заполненной переменной и сохраняет формат строк.
 * Переводы строк файла (CRLF на Windows) сохраняются, чтобы не менять весь файл в git.
 * @param {string} content Снимок .env
 * @param {string} name Имя переменной
 * @param {string} value Значение
 * @returns {string} Новое содержимое файла
 */
function renderEnvValue(content, name, value) {
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content ? content.split(/\r?\n/) : [];
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    const index = lines.findLastIndex((line) => {
        const trimmed = line.trim().replace(/^export\s+/, '');
        const eq = trimmed.indexOf('=');
        return eq >= 0 && trimmed.slice(0, eq).trim() === name;
    });
    if (index === -1) {
        lines.push(`${name}=${value}`);
    } else {
        const prefix = getEnvLinePrefix(lines[index]);
        lines[index] = `${prefix}${name}=${value}`;
    }
    return lines.join(eol) + eol;
}

/**
 * Регистрирует вебхук Telegram или MAX сразу с секретом и сохраняет секрет в .env.
 *
 * Секрет берётся из .env/окружения или генерируется (32 случайных байта в base64url —
 * подходит и Telegram, и MAX). Обновление готовится до вызова API, а рабочий .env
 * заменяется после подтверждения платформы, чтобы бот включил проверку в нужный момент.
 * Токен и секрет в вывод не попадают.
 *
 * @param {object} options Параметры
 * @param {string} options.platform `telegram` или `max`
 * @param {string} options.url Публичный HTTPS-адрес вебхука
 * @param {string} [options.envPath='.env'] Путь к .env проекта
 * @param {typeof fetch} [options.fetchImpl=fetch] HTTP-клиент (подменяется в тестах)
 * @returns {Promise<{secretCreated: boolean}>} Создан ли новый секрет
 */
async function setupWebhook({ platform, url, envPath = '.env', fetchImpl = fetch }) {
    // Только собственные ключи: ключ __proto__ иначе проходил как «известная
    // платформа» через унаследованное Object.prototype
    const platformKey = String(platform || '').toLowerCase();
    const config = Object.hasOwn(PLATFORMS, platformKey) ? PLATFORMS[platformKey] : undefined;
    if (!config) {
        throw new Error(
            'Укажите платформу: telegram или max. Для VK секретный ключ задаётся в настройках ' +
                'Callback API сообщества и прописывается в .env как VK_SECRET_KEY.',
        );
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    } catch {
        throw new Error(`Некорректный адрес вебхука: "${url}".`);
    }
    if (parsedUrl.protocol !== 'https:') {
        throw new Error(`${config.title} принимает вебхук только по HTTPS.`);
    }
    if (config === PLATFORMS.max && parsedUrl.port && parsedUrl.port !== '443') {
        throw new Error('MAX принимает вебхук только на порту 443 — уберите порт из адреса.');
    }

    const { env, snapshot, fromFile } = resolveProjectEnv(envPath);
    const token = env[config.tokenEnv];
    if (!token) {
        if (fromFile && process.env[config.tokenEnv]) {
            throw new Error(
                `${config.tokenEnv} найден только в окружении, но ${envPath} существует: рантайм ` +
                    `читает токены только из .env. Добавьте ${config.tokenEnv} в ${envPath} ` +
                    "или используйте env: 'local'.",
            );
        }
        throw new Error(`Не найден ${config.tokenEnv} ни в ${envPath}, ни в окружении.`);
    }
    const fileSecret = fromFile ? env[config.secretEnv] : '';
    const existingSecret = fileSecret || process.env[config.secretEnv] || '';
    const secret = existingSecret || crypto.randomBytes(32).toString('base64url');
    let prepared = null;
    // Секрет должен оказаться в том источнике, который читает рантайм: при
    // существующем .env значение только из process.env он игнорирует.
    const needsFileUpdate = fromFile ? !fileSecret : !existingSecret;
    if (needsFileUpdate) {
        if (!utils.isEnvIgnored(envPath)) {
            console.warn(
                'ВНИМАНИЕ: .env не найден в .gitignore — секрет вебхука может попасть в коммит. Добавьте ".env" в .gitignore.',
            );
        }
        prepared = utils.prepareEnvUpdate(envPath, (current) => {
            if (current !== snapshot) {
                throw new Error('Файл .env изменился. Повторите настройку вебхука.');
            }
            let content = current ?? '';
            if (!fromFile) {
                // Создаваемый .env станет единственным источником для env: './.env',
                // поэтому переносим в него переменные окружения, прочитанные рантаймом.
                for (const name of KNOWN_ENV_NAMES) {
                    const value = process.env[name];
                    if (name !== config.secretEnv && value) {
                        content = renderEnvValue(content, name, utils.formatEnvValue(value));
                    }
                }
            }
            return renderEnvValue(content, config.secretEnv, utils.formatEnvValue(secret));
        });
    }

    try {
        const failure = await registerWebhook(config, token, url, secret, fetchImpl);
        if (failure !== null) {
            throw new Error(failure);
        }
        try {
            prepared?.commit();
        } catch (error) {
            throw new Error(
                `${config.title} подтвердил регистрацию, но секрет вебхука не удалось сохранить. ` +
                    'Проверьте .env и повторите настройку вебхука.',
                { cause: error },
            );
        }
        return { secretCreated: prepared !== null };
    } finally {
        prepared?.dispose();
    }
}

/** Отправляет регистрацию и возвращает безопасный текст отказа или null при успехе. */
async function registerWebhook(config, token, url, secret, fetchImpl) {
    const request = config.request(token, url, secret);
    let response;
    try {
        response = await fetchImpl(request.url, {
            ...request.init,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        });
    } catch (error) {
        return `${config.title} не ответил: ${maskSecrets(error?.message ?? error, token, secret)}`;
    }
    let body = {};
    try {
        const data = await response.json();
        if (data && typeof data === 'object') {
            body = data;
        }
    } catch {
        // Тело не JSON — ниже сработает проверка успеха.
    }
    if (!response.ok || !config.isSuccess(body)) {
        const reason = body.description || body.message || `HTTP ${response.status}`;
        return `${config.title} отклонил регистрацию вебхука: ${maskSecrets(reason, token, secret)}`;
    }
    return null;
}

/**
 * Убирает токен и секрет вебхука из сообщения API.
 * @param {unknown} text Текст ошибки
 * @param {...string} secrets Секреты из запроса
 * @returns {string} Текст с замаскированным секретом
 */
function maskSecrets(text, ...secrets) {
    return secrets
        .sort((left, right) => right.length - left.length)
        .reduce((message, secret) => message.replaceAll(secret, '***'), String(text));
}

module.exports = { setupWebhook, readEnv, resolveProjectEnv };
