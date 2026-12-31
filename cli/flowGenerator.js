'use strict';
/**
 * Генератор проекта umbot из flow.json.
 * АРХИТЕКТУРА: addCommand + addStep, блоки = переиспользуемые функции.
 * @module flowGenerator
 */

const fs = require('fs');
const path = require('path');
const packageJson = require('../package.json');
const utils = require(__dirname + '/utils.js').utils;
const parseEnvValue = utils.loadParseEnvValue();
const { KNOWN_ENV_NAMES, PLATFORM_TOKEN_ENV_NAMES } = require('./envTemplate.js');

/** Версия umbot, частью которого является этот CLI. */
const UMBOT_VERSION = `^${packageJson.version}`;
const CLOUD_ENTRY = 'dist/cloud/index';

/**
 * Экранирует строку для безопасной вставки в TypeScript/JavaScript код.
 * Обрабатывает: обратные слеши, кавычки, бэктики, $, переносы строк, \r.
 * @param {string} s — исходная строка
 * @returns {string} экранированная строка
 */
function escapeStr(s) {
    return String(s)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/`/g, '\\`')
        .replace(/\$/g, '\\$')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '');
}

/**
 * Приводит значение из недоверенного flow.json к одной строке для вывода
 * в CLI: управляющие символы и разделители строк заменяются пробелами.
 * @param {unknown} value Значение из flow.json
 * @returns {string} Однострочное представление
 */
function sanitizeLogValue(value) {
    const text = value && typeof value === 'object' ? JSON.stringify(value) : String(value);
    return text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
}

/**
 * Экранирует строку для безопасной вставки в JSDoc-комментарий сгенерированного кода.
 *
 * Закрывающая последовательность блочного комментария в тексте из flow.json
 * закрывала бы комментарий досрочно, а всё следом попадало в сгенерированный
 * код как исполняемый — flow.json приходит извне, так что это обязательная
 * защита.
 *
 * @param {unknown} text — исходный текст из flow.json
 * @returns {string} текст, безопасный для вставки внутрь комментария
 */
function escapeComment(text) {
    return String(text ?? '')
        .replace(/\*\//g, '* /')
        .replace(/\/\*/g, '/ *')
        .replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/**
 * Проверяет, является ли строка валидным JS-идентификатором.
 * @param {unknown} name — проверяемое имя
 * @returns {boolean} true, если имя соответствует /^[a-zA-Z_$][a-zA-Z0-9_$]*$/
 * и не является __proto__/prototype/constructor
 */
function isValidJSIdentifier(name) {
    return (
        /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) &&
        !['__proto__', 'prototype', 'constructor'].includes(name)
    );
}

/** Проверяет, что имя не меняет прототип объекта userData. */
function isSafeUserDataKey(name) {
    return !String(name)
        .split('.')
        .some((part) => ['__proto__', 'prototype', 'constructor'].includes(part));
}

/**
 * Генерирует выражение доступа к userData для переменной.
 * Для валидных JS-идентификаторов: ctrl.userData.name
 * Для нестандартных имён: ctrl.userData['name']
 * @param {string} name — имя переменной
 * @returns {string} JS-выражение доступа к userData
 */
function userDataAccess(name) {
    if (!name) return 'ctrl.userData';
    if (isValidJSIdentifier(name)) {
        return `ctrl.userData.${name}`;
    }
    return `ctrl.userData['${escapeStr(name)}']`;
}

/**
 * Назначает блокам безопасные и уникальные имена функций в сгенерированном коде.
 * Имя из визуального редактора нельзя вставлять в TypeScript как идентификатор без нормализации.
 * @param {Array} blocks — блоки, для которых будут сгенерированы функции
 */
function assignBlockFunctionNames(blocks) {
    const usedNames = new Map();
    for (const block of blocks) {
        const rawName = String(block.name || block.id || 'block');
        let safeName = rawName.replace(/[^a-zA-Z0-9_$]/g, '_');
        if (!safeName || !/^[a-zA-Z_$]/.test(safeName)) {
            safeName = `_${safeName || 'block'}`;
        }

        const baseName = `__${safeName}`;
        const occurrence = (usedNames.get(baseName) || 0) + 1;
        usedNames.set(baseName, occurrence);
        block.generatedFunctionName = occurrence === 1 ? baseName : `${baseName}_${occurrence}`;
    }
}

/** Типы нод, на которые может вести кнопка. */
const BUTTON_TARGET_TYPES = new Set(['command', 'step', 'action', 'condition', 'response']);

/** Префикс имени действия кнопки: `[go:N]` — скобки исключают совпадение `[go:1]` внутри `[go:12]`. */
const BUTTON_ACTION_PREFIX = '[go:';

/**
 * Команда старта Telegram: клиент отправляет её при нажатии «Начать» (и с deep-link параметром).
 * Слот сравнивается вхождением, поэтому `/start payload` тоже запускает приветствие.
 */
const START_SLOT = '/start';

const NODE_TYPES = new Set(['command', 'step', 'action', 'condition', 'response', 'end']);
/** Поля узла, которые генератор обходит как массивы. */
const ARRAY_NODE_FIELDS = ['actions', 'conditions', 'buttons', 'slots'];

/** Имя переменной окружения в шаблоне http_request: `{{env.NAME}}`. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Ссылки `{{env.…}}` в шаблоне (имя проверяется отдельно, чтобы сообщить об ошибке). */
const ENV_REF_PATTERN = /\{\{env\.([^{}]*)\}\}/g;

/**
 * Пространство переменных окружения, доступное сценарию из flow.json: только
 * HTTP_* в верхнем регистре (секреты http_request, которые генератор пишет в .env).
 * Так недоверенный flow.json не прочитает токены платформ, БД, прокси и прочие
 * переменные хоста.
 */
const SCENARIO_ENV_PREFIX = 'HTTP_';
const SCENARIO_ENV_NAME_PATTERN = /^HTTP_[A-Z0-9_]+$/;

/** Стандартные переменные хоста/прокси с префиксом HTTP_: не пространство сценария. */
const RESERVED_HOST_ENV_NAMES = new Set([
    'HTTP_PROXY',
    'HTTP_HOST',
    'HTTP_ORIGIN',
    'HTTP_REFERER',
    'HTTP_USER_AGENT',
    'HTTP_FORWARDED',
    'HTTP_X_FORWARDED_FOR',
    'HTTP_X_FORWARDED_HOST',
    'HTTP_X_FORWARDED_PROTO',
    'HTTP_X_FORWARDED_PORT',
    'HTTP_X_REAL_IP',
    'HTTP_X_REQUEST_ID',
    'HTTP_ACCEPT',
    'HTTP_ACCEPT_ENCODING',
    'HTTP_ACCEPT_LANGUAGE',
    'HTTP_ACCEPT_CHARSET',
    'HTTP_CACHE_CONTROL',
    'HTTP_CONNECTION',
    'HTTP_CONTENT_TYPE',
    'HTTP_CONTENT_LENGTH',
]);

/**
 * Имена, которые генератор сам переносит из литеральных заголовков Authorization/Cookie:
 * ручная ссылка на них читала бы одноимённое хостовое значение вместо .env.
 */
const MANUAL_RESERVED_ENV_NAMES = new Set(['HTTP_AUTHORIZATION', 'HTTP_COOKIE']);

/**
 * Имя переменной окружения из пространства сценария: префикс HTTP_ и не
 * зарезервированное имя хоста.
 * @param {string} name — имя из `{{env.NAME}}`
 * @returns {boolean} true, если имя допустимо для сценария
 */
function isScenarioEnvName(name) {
    const value = String(name);
    return (
        SCENARIO_ENV_NAME_PATTERN.test(value) &&
        value.startsWith(SCENARIO_ENV_PREFIX) &&
        !RESERVED_HOST_ENV_NAMES.has(value)
    );
}

/**
 * Запрещено ли сценарию читать переменную окружения с таким именем.
 * @param {string} name — имя из `{{env.NAME}}`
 * @returns {boolean} true, если имя не из пространства HTTP_* или зарезервировано
 */
function isRestrictedEnvName(name) {
    const value = String(name);
    return !isScenarioEnvName(value) || MANUAL_RESERVED_ENV_NAMES.has(value);
}

/**
 * Имена заголовков, параметров URL и ключей JSON-тела, значение которых — секрет.
 * Такие значения из flow.json генератор переносит в .env, а в код пишет `env('…')`.
 */
const SECRET_NAME_PATTERN =
    /authorization|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|cookie|^key$/i;

/** Явный адрес сервера: URL сам нормализует лишние слеши и пустой authority. */
const HTTP_ADDRESS_PATTERN = /^https?:\/\/[^/?#\\\s]+(?=[/?#]|$)/i;
const HTTP_ENV_ADDRESS_PATTERN = /^\{\{env\.[A-Za-z_][A-Za-z0-9_]*\}\}(?=[/?#]|$)/;
const EXTRA_TEMPLATE_BRACES = /\{{4,}([\w.]+)\}{4,}/g;
const URL_TEMPLATE_VARIABLE = /\{\{([\w.]+)\}\}/g;

/**
 * Платформы, которые понимает генератор, и их адаптеры. Единый список нужен
 * валидатору и генерации: неизвестный ключ (в том числе `__proto__`) не должен
 * попадать в код как имя импорта.
 */
const FLOW_PLATFORMS = ['alisa', 'telegram', 'vk', 'marusia', 'max_app', 'viber', 'smart_app'];
const VOICE_PLATFORMS = ['alisa', 'marusia', 'smart_app'];
const CHAT_PLATFORMS = ['telegram', 'vk', 'max_app', 'viber'];
const PLATFORM_ADAPTERS = {
    alisa: 'AlisaAdapter',
    telegram: 'TelegramAdapter',
    vk: 'VkAdapter',
    marusia: 'MarusiaAdapter',
    max_app: 'MaxAdapter',
    viber: 'ViberAdapter',
    smart_app: 'SmartAppAdapter',
};

/**
 * Имена адаптеров для выбранных платформ: только собственные ключи карты,
 * без повторов. `PLATFORM_ADAPTERS['__proto__']` вернул бы Object.prototype,
 * а дубликат платформы дал бы повторный `bot.use`.
 * @param {string[]} platforms — платформы из flow.json
 * @returns {string[]} имена классов адаптеров
 */
function platformAdapterNames(platforms) {
    const names = [];
    for (const platform of platforms) {
        if (Object.hasOwn(PLATFORM_ADAPTERS, platform)) {
            names.push(PLATFORM_ADAPTERS[platform]);
        }
    }
    return [...new Set(names)];
}

/**
 * Платформы проекта с учётом семантики `platforms: []`: пустой массив
 * подключает все платформы (fullPlatforms), поэтому README и .env должны
 * перечислять те же семь платформ, а не «ни одной».
 * @param {object} doc — FlowDocument
 * @returns {string[]} эффективный список платформ
 */
function getEffectivePlatforms(doc) {
    const platforms = Array.isArray(doc.platforms) ? doc.platforms : [];
    if (platforms.length === 0) {
        return [...FLOW_PLATFORMS];
    }
    return platforms.filter((platform) => FLOW_PLATFORMS.includes(platform));
}

/**
 * Первая команда с ролью (welcome/help/fallback). Роль задаётся полем role или именем команды.
 * @param {Object} doc — FlowDocument
 * @param {string} role — роль команды
 * @returns {Object|undefined} нода команды
 */
function findRoleCommand(doc, role) {
    return (doc.nodes || []).find(
        (n) => n && n.type === 'command' && (n.name === role || n.role === role),
    );
}

/**
 * Приветствие из настроек бота (welcome.text/buttons) нужно только без ноды welcome:
 * иначе ответ задаёт сама нода.
 * @param {Object} doc — FlowDocument
 * @returns {{text: string, buttons: Array}|null} приветствие или null
 */
function getSettingsWelcome(doc) {
    if (findRoleCommand(doc, 'welcome')) return null;
    const text = String((doc.welcome && doc.welcome.text) || '');
    // Не-массив buttons отсекает валидатор; повторная проверка не даёт
    // «is not a function» при вызове генератора в обход валидации.
    const rawButtons = doc.welcome && doc.welcome.buttons;
    const buttons = (Array.isArray(rawButtons) ? rawButtons : []).filter(
        (b) => b && String(b.title || '').trim(),
    );
    return text.trim() || buttons.length ? { text, buttons } : null;
}

/**
 * Текст справки из настроек нужен только без ноды help.
 * @param {Object} doc — FlowDocument
 * @returns {string} текст справки или пустая строка
 */
function getSettingsHelpText(doc) {
    if (findRoleCommand(doc, 'help')) return '';
    return String((doc.helpText && doc.helpText.text) || '').trim();
}

/**
 * Литерал строкового слота команды.
 *
 * Фреймворк сравнивает слот с `userCommand`, который уже в нижнем регистре, поэтому слот «Погода»
 * из редактора не сработал бы никогда. Слоты-регулярки (`isPattern`) регистр сохраняют:
 * `\D` и `\d` — разные классы.
 * @param {string} slot — слот из flow.json
 * @param {boolean} isPattern — слоты команды — регулярные выражения
 * @returns {string} строковый литерал TypeScript
 *
 * @example
 * slotLiteral('Погода', false); // "'погода'"
 */
function slotLiteral(slot, isPattern) {
    const value = isPattern ? String(slot) : String(slot).toLowerCase();
    return `'${escapeStr(value)}'`;
}

/**
 * Слоты приветствия: собственные слоты ноды (или стандартные WELCOME_INTENT_SLOTS) и `/start`.
 * @param {string[]} slots — слоты ноды welcome
 * @param {boolean} [isPattern] — слоты ноды — регулярные выражения
 * @returns {string} выражение массива слотов
 */
function welcomeSlotsExpr(slots, isPattern = false) {
    const own = (slots || []).filter((s) => s && s !== START_SLOT);
    return own.length
        ? `['${START_SLOT}', ${own.map((s) => slotLiteral(s, isPattern)).join(', ')}]`
        : `['${START_SLOT}', ...WELCOME_INTENT_SLOTS]`;
}

/**
 * Действия кнопок с блоком-целью для документа (doc → Map ключ → действие).
 * Заполняется в collectButtonActions перед генерацией.
 */
const buttonActionsByDoc = new WeakMap();

/**
 * Все кнопки ноды: ответ команды/блока, вопрос шага, кнопки действия, ветки инлайн-условий.
 * @param {Object} node — нода сценария
 * @returns {Array} кнопки FlowButton
 */
function getNodeButtons(node) {
    const buttons = [];
    const push = (list) => Array.isArray(list) && buttons.push(...list);
    push(node.response && node.response.buttons);
    push(node.prompt && node.prompt.buttons);
    if (node.type === 'action') push(node.buttons);
    // Кнопки картинок карточки
    for (const card of [
        node.response && node.response.card,
        node.prompt && node.prompt.card,
        node.card,
    ]) {
        for (const img of (card && card.images) || []) {
            if (img && img.button) buttons.push(img.button);
        }
    }
    for (const cond of node.conditions || []) {
        push(cond.responseTrue && cond.responseTrue.buttons);
        push(cond.responseFalse && cond.responseFalse.buttons);
    }
    return buttons;
}

/**
 * Собирает кнопки, ведущие на блок-цель, и назначает каждой цели действие `[go:N]`.
 * Для команды и шага ключ включает текст кнопки: нажатие передаётся цели как ввод
 * с этим текстом. Для блоков ответ/действие/условие текст не важен — одно действие на блок.
 * @param {Object} doc — FlowDocument
 * @returns {Map<string, {name: string, target: Object, title: string}>} действия по ключу
 */
function collectButtonActions(doc) {
    const actions = new Map();
    const settingsWelcome = getSettingsWelcome(doc);
    const buttonLists = (doc.nodes || []).filter(Boolean).map(getNodeButtons);
    // Кнопки приветствия из настроек показываются, когда в сценарии нет ноды welcome
    if (settingsWelcome) buttonLists.push(settingsWelcome.buttons);
    for (const buttons of buttonLists) {
        for (const btn of buttons) {
            const target = getButtonTarget(doc, btn);
            if (!target) continue;
            const key = getButtonActionKey(target, btn.title);
            if (!actions.has(key)) {
                actions.set(key, {
                    name: `${BUTTON_ACTION_PREFIX}${actions.size + 1}]`,
                    target,
                    title: String(btn.title),
                });
            }
        }
    }
    buttonActionsByDoc.set(doc, actions);
    return actions;
}

/**
 * Нода, на которую ведёт кнопка-действие, либо null (ссылка, нет цели, цель — завершение).
 * @param {Object} doc — FlowDocument
 * @param {Object} btn — кнопка FlowButton
 * @returns {Object|null} нода-цель
 */
function getButtonTarget(doc, btn) {
    if (!btn || btn.type === 'link' || !btn.targetNodeId || !String(btn.title || '').trim()) {
        return null;
    }
    const target = (doc.nodes || []).find((n) => n && n.id === btn.targetNodeId);
    return target && BUTTON_TARGET_TYPES.has(target.type) ? target : null;
}

/**
 * Ключ действия кнопки: для команды/шага важен и текст кнопки (он станет вводом).
 * @param {Object} target — нода-цель
 * @param {string} title — текст кнопки
 * @returns {string} ключ
 */
function getButtonActionKey(target, title) {
    return target.type === 'command' || target.type === 'step'
        ? `${target.id}\u0000${title}`
        : target.id;
}

/**
 * Имя действия для кнопки с блоком-целью либо null.
 * @param {Object} doc — FlowDocument
 * @param {Object} btn — кнопка FlowButton
 * @returns {string|null} имя действия `[go:N]`
 */
function getButtonActionName(doc, btn) {
    const actions = doc && buttonActionsByDoc.get(doc);
    const target = actions && getButtonTarget(doc, btn);
    if (!target) return null;
    const action = actions.get(getButtonActionKey(target, btn.title));
    return action ? action.name : null;
}

/**
 * Код добавления кнопки-действия. В Telegram все кнопки показываются inline
 * (`options.inline`): нажатие без цели приходит как текст кнопки, с целью — как действие.
 * @param {string} title — текст кнопки
 * @param {string|null} actionName — имя действия `[go:N]` или null
 * @returns {string} выражение ctrl.buttons.addBtn(...)
 */
function addBtnExpr(title, actionName) {
    const payload = actionName ? `{ command: '${escapeStr(actionName)}' }` : `''`;
    return `ctrl.buttons.addBtn(${textExpr(title)}, '', ${payload}, { inline: true })`;
}

/**
 * Возвращает имя функции, назначенное блоку перед генерацией.
 * @param {Object} block — блок сценария
 * @returns {string} безопасное имя TypeScript-функции
 */
function getBlockFunctionName(block) {
    return block.generatedFunctionName || '__block';
}

/**
 * Приводит имя Cloud Function к допустимому имени ресурса и исключает YAML-инъекции.
 * @param {unknown} name — исходное имя проекта
 * @returns {string} имя Cloud Function
 */
function getCloudFunctionName(name) {
    let normalized = utils.slugify(name, { fallback: 'my-bot', separator: '-' });
    // Имя функции Yandex Cloud должно начинаться с латинской буквы и быть не длиннее 63 символов.
    if (!/^[a-z]/.test(normalized)) {
        normalized = `f-${normalized}`;
    }
    normalized = normalized.slice(0, 63).replace(/-+$/, '');
    return normalized || 'my-bot';
}

/**
 * Готовит креды MongoDB (user/pass из flow.json) для записи в .env генерируемого проекта.
 *
 * MongoAdapter читает логин/пароль из переменных окружения DB_USER/DB_PASSWORD
 * (см. AppContext), поэтому в коммит-файл src/index.ts их писать нельзя.
 * Переводы строк вычищаются из значений (защита .env от инъекции дополнительных
 * переменных); если значение из-за санитизации изменилось, выводится предупреждение.
 *
 * @param {object|null} dbConfig — объект doc.database.config из flow.json
 * @returns {Array<{envName: string, value: string}>} переменные для mergeEnvFile
 */
function getMongoCredentialEntries(dbConfig) {
    if (!dbConfig || typeof dbConfig !== 'object') {
        return [];
    }
    const entries = [];
    for (const [envName, raw] of [
        ['DB_USER', dbConfig.user],
        ['DB_PASSWORD', dbConfig.pass],
    ]) {
        if (typeof raw !== 'string' || !raw.trim()) {
            continue;
        }
        // Заменять символы в пароле нельзя: лучше остановить генерацию до записи.
        if (/\p{Cc}/u.test(raw)) {
            throw new Error(envName + ': управляющие символы в .env недопустимы');
        }
        entries.push({ envName, value: utils.formatEnvValue(raw) });
    }
    return entries;
}

/**
 * Маппинг системных переменных на JavaScript выражения.
 * Системные переменные начинаются с __ и заменяются на нативный JS-код.
 */
const SYSTEM_VARS = {
    __currentTime: "new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })",
    __currentDate: "new Date().toLocaleDateString('ru-RU')",
    __currentTimestamp: 'Date.now()',
    __randomNumber: 'Math.floor(Math.random() * 101)',
    __userName: "'Пользователь'",
};

/**
 * Проверяет, является ли переменная системной (начинается на __).
 * @param {string} name — имя переменной
 * @returns {boolean} true если имя является системной переменной
 */
function isSystemVar(name) {
    // Только собственные ключи: {{__proto__}} иначе проходит как «системная
    // переменная» через унаследованное Object.prototype и вставляет в код
    // '[object Object]' (сломанная компиляция сгенерированного проекта).
    return !!name && name.startsWith('__') && Object.hasOwn(SYSTEM_VARS, name);
}

/**
 * Получает JavaScript выражение для системной переменной.
 * @param {string} name — имя системной переменной
 * @returns {string} JS-выражение (например, "new Date().toLocaleTimeString(...)")
 */
function getSystemVarExpr(name) {
    return Object.hasOwn(SYSTEM_VARS, name) ? SYSTEM_VARS[name] : name;
}

/**
 * Конвертирует текст с {{variable}} в JS template literal.
 * Порядок экранирования: \ → \\, ` → \`, ${ → \${.
 * Затем заменяет {{var}} → ${ctrl.userData.var} или системное выражение.
 * `{{env.NAME}}` подставляется только с `options.env` (поля http_request): в текстах ответа
 * переменная окружения не раскрывается, иначе секрет ушёл бы пользователю.
 * @param {string} text — текст с возможными {{variable}}
 * @param {{env?: boolean, encodeVars?: boolean}} [options] — `env`: раскрывать `{{env.NAME}}`
 *   через `env()` из utils; `encodeVars`: оборачивать переменные сценария в `encodeURIComponent` (URL)
 * @returns {string} JS-выражение (одинарные кавычки или template literal)
 */
function textExpr(text, options = {}) {
    if (!text) return "''";
    if (text.includes('{{')) {
        // Порядок экранирования: \ → \\, потом ` → \`, потом ${ → \${
        // После этого заменяем {{var}} → ${...} — эти ${ НЕ экранируются
        let escaped = text.replace(/\\/g, '\\\\');
        escaped = escaped.replace(/`/g, '\\`');
        escaped = escaped.replace(/\$\{/g, '\\${');
        // Убираем лишние скобки: {{{{var}}}} → {{var}} (поддерживаем и dotted-имена user.name)
        escaped = escaped.replace(EXTRA_TEMPLATE_BRACES, '{{$1}}');
        // Заменяем {{var}} на ${...} — поддерживаем как identifier, так и dotted path (user.name)
        const converted = escaped.replace(URL_TEMPLATE_VARIABLE, (_, name) => {
            if (options.env && name.startsWith('env.')) {
                const envName = name.slice(4);
                if (!isScenarioEnvName(envName)) {
                    throw new Error('Недопустимое имя переменной окружения');
                }
                // Значение окружения задаёт разработчик — подставляется как есть, без кодирования.
                return `\${env('${escapeStr(envName)}')}`;
            }
            if (isSystemVar(name)) {
                return options.encodeVars
                    ? `\${encodeURIComponent(String(${getSystemVarExpr(name)}))}`
                    : `\${${getSystemVarExpr(name)}}`;
            }
            if (!isSafeUserDataKey(name)) throw new Error('Недопустимый путь подстановки');
            const access =
                (name.includes('.') && !name.startsWith('env.')) ||
                Object.hasOwn(Object.prototype, name)
                    ? `readPath(ctrl.userData, '${name}')`
                    : userDataAccess(name);
            return options.encodeVars
                ? `\${encodeURIComponent(String(${access} ?? ''))}`
                : `\${${access} ?? ''}`;
        });
        return '`' + converted + '`';
    }
    return `'${escapeStr(text)}'`;
}

/**
 * Выражение для значения JSON-тела http_request: строки — через шаблон с `{{var}}` и `{{env.NAME}}`.
 * @param {unknown} value — значение из разобранного JSON
 * @returns {string} TypeScript-выражение
 */
function templateValueExpr(value) {
    if (typeof value === 'string') {
        return textExpr(value, { env: true });
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => templateValueExpr(item)).join(', ')}]`;
    }
    if (value && typeof value === 'object') {
        return `{ ${Object.entries(value)
            .map(([key, item]) => `${JSON.stringify(key)}: ${templateValueExpr(item)}`)
            .join(', ')} }`;
    }
    return JSON.stringify(value);
}

/**
 * Выражение тела http_request: JSON собирается объектом (значения пользователя
 * сериализуются JSON.stringify), не-JSON — шаблонной строкой.
 * @param {string} body — тело из flow
 * @returns {string} TypeScript-выражение
 */
function httpBodyExpr(body) {
    try {
        return `JSON.stringify(${templateValueExpr(JSON.parse(String(body)))})`;
    } catch {
        return textExpr(String(body), { env: true });
    }
}

/**
 * Объект заголовков http_request в виде TypeScript-литерала: имена — строками,
 * значения — шаблоном с `{{var}}` и `{{env.NAME}}`.
 * @param {Record<string, string>} headers — заголовки
 * @returns {string} TypeScript-выражение
 */
function httpHeadersExpr(headers) {
    return `{ ${Object.entries(headers)
        .map(([name, value]) => `${JSON.stringify(name)}: ${textExpr(value, { env: true })}`)
        .join(', ')} }`;
}

/**
 * Находит границу адреса сервера после той же нормализации шаблона, что в textExpr.
 * Переменные сценария могут стоять только после этой границы.
 * @param {string} url URL из flow
 * @returns {{address: string, suffix: string, envAddress: boolean}|null} Части проверенного URL
 */
function splitHttpUrl(url) {
    const template = url.replace(EXTRA_TEMPLATE_BRACES, '{{$1}}');
    const envBase = HTTP_ENV_ADDRESS_PATTERN.exec(template)?.[0];
    const address = envBase ?? HTTP_ADDRESS_PATTERN.exec(template)?.[0];
    if (!address || address.includes('@') || /\{\{(?!env\.)[\w.]+\}\}/.test(address)) {
        return null;
    }

    const suffix = template.slice(address.length);
    const envAddress = address.includes('{{env.');
    // У env может быть часть имени хоста или порт. Проверяем итоговый адрес
    // в рантайме, где известны значения обеих подстановок.
    const probeAddress = envAddress ? 'https://example.invalid' : address;
    if (!URL.canParse(probeAddress + suffix.replace(URL_TEMPLATE_VARIABLE, 'value'))) {
        return null;
    }
    return { address, suffix, envAddress };
}

/**
 * Обходит действия http_request всех узлов.
 * @param {Object} doc — FlowDocument
 * @param {(action: Object, node: Object) => void} callback — обработчик действия
 */
function forEachHttpAction(doc, callback) {
    for (const node of doc.nodes || []) {
        if (!node || !Array.isArray(node.actions)) continue;
        for (const action of node.actions) {
            if (action && action.type === 'http_request') callback(action, node);
        }
    }
}

/**
 * Собирает строки значения, которые генератор реально превращает в шаблон:
 * рекурсивно по массивам и значениям объектов (ключи не подставляются).
 * @param {unknown} value — значение JSON-тела
 * @param {string[]} out — накопитель строк
 */
function collectTemplateStrings(value, out) {
    if (typeof value === 'string') {
        out.push(value);
    } else if (Array.isArray(value)) {
        for (const item of value) collectTemplateStrings(item, out);
    } else if (value && typeof value === 'object') {
        for (const item of Object.values(value)) collectTemplateStrings(item, out);
    }
}

/**
 * Тексты http_request, которые попадут в генерацию шаблонов с `{{env.NAME}}`:
 * URL, значения заголовков и строки тела после того же JSON-разбора, который
 * делает генератор. Без разбора экранированные `\u007b\u007b` обходили validate.
 * @param {Object} action — действие http_request
 * @returns {string[]} тексты для проверки и сбора env-ссылок
 */
function collectHttpActionEnvTexts(action) {
    const texts = [];
    if (typeof action.url === 'string') {
        texts.push(action.url);
    }
    let headers = action.headers;
    if (typeof headers === 'string') {
        try {
            headers = JSON.parse(headers);
        } catch {
            headers = null;
        }
    }
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        for (const value of Object.values(headers)) {
            if (typeof value === 'string' || typeof value === 'number') {
                texts.push(String(value));
            }
        }
    }
    if (typeof action.body === 'string') {
        try {
            collectTemplateStrings(JSON.parse(action.body), texts);
        } catch {
            // Не-JSON тело уходит в шаблонную строку как есть.
            texts.push(action.body);
        }
    } else if (action.body && typeof action.body === 'object') {
        collectTemplateStrings(action.body, texts);
    }
    return texts;
}

/** decodeURIComponent без броска: битая последовательность остаётся как есть. */
function decodeURIComponentSafely(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
 * Переносит секреты из http_request в переменные окружения: значения заголовков,
 * параметров URL и ключей JSON-тела с «секретными» именами (Authorization, api_key, token…)
 * заменяются на `{{env.HTTP_…}}`, а сами значения возвращаются для записи в .env.
 * Иначе ключ API из flow.json оказался бы открытым текстом в src/index.ts и в git.
 * Меняет doc: заголовки приводятся к объекту, тело — к JSON-строке.
 * @param {Object} doc — FlowDocument (уже провалидированный)
 * @returns {{secrets: Array<{envName: string, value: string}>, envNames: string[]}}
 *   секреты для .env и все имена `{{env.NAME}}`, на которые ссылаются запросы
 */
function extractHttpSecrets(doc) {
    const valuesByName = new Map();
    const secrets = [];
    const toEnvRef = (fieldName, value, node, where) => {
        const base =
            'HTTP_' +
            String(fieldName)
                .toUpperCase()
                .replace(/[^A-Z0-9]+/g, '_')
                .replace(/^_+|_+$/g, '');
        let envName = base;
        for (let i = 2; valuesByName.has(envName) && valuesByName.get(envName) !== value; i++) {
            envName = `${base}_${i}`;
        }
        if (!valuesByName.has(envName)) {
            valuesByName.set(envName, value);
            secrets.push({ envName, value: utils.formatEnvValue(value) });
        }
        console.warn(
            `  Блок "${sanitizeLogValue(node.name || node.id)}": ${where} «${sanitizeLogValue(fieldName)}» — секрет, он перенесён в .env как ${envName}.`,
        );
        return `{{env.${envName}}}`;
    };
    const isLiteralSecret = (name, value) =>
        SECRET_NAME_PATTERN.test(name) &&
        typeof value === 'string' &&
        value !== '' &&
        !value.includes('{{');
    // Значение секрета с подстановкой {{var}} нельзя вынести в .env: подстановка
    // раскрывается на данные пользователя в рантайме, .env зафиксировал бы литерал.
    // Такое значение остаётся в коде — предупреждаем, что оно попадёт в src/index.ts.
    const warnedRefSecrets = new Set();
    const warnSecretWithRef = (name, value, node, where) => {
        if (
            !SECRET_NAME_PATTERN.test(name) ||
            typeof value !== 'string' ||
            value === '' ||
            !value.includes('{{') ||
            /^\{\{env\.[A-Z0-9_]+\}\}$/.test(value.trim())
        ) {
            return;
        }
        // Предупреждаем только когда в значении есть литеральная часть вне {{…}}:
        // чистая подстановка вида {{user.jwt}} секрета в flow.json не содержит
        const literalPart = value.replace(/\{\{[^}]*\}\}/g, '').trim();
        if (literalPart === '') {
            return;
        }
        const key = `${node.name || node.id}:${name}`;
        if (warnedRefSecrets.has(key)) return;
        warnedRefSecrets.add(key);
        console.warn(
            `  Блок "${sanitizeLogValue(node.name || node.id)}": ${where} «${sanitizeLogValue(name)}» похоже на секрет, но содержит подстановку {{…}} — литеральная часть значения останется в src/index.ts открытым текстом. Перенесите литеральное значение секрета в .env вручную.`,
        );
    };
    const replaceInBody = (value, node) => {
        if (Array.isArray(value)) return value.map((item) => replaceInBody(item, node));
        if (!value || typeof value !== 'object') return value;
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            warnSecretWithRef(key, item, node, 'поле тела');
            out[key] = isLiteralSecret(key, item)
                ? toEnvRef(key, item, node, 'поле тела')
                : replaceInBody(item, node);
        }
        return out;
    };

    forEachHttpAction(doc, (action, node) => {
        const headers = parseHttpHeaders(action.headers, node.name || action.url);
        if (headers) {
            for (const [name, value] of Object.entries(headers)) {
                warnSecretWithRef(name, value, node, 'заголовок');
                if (isLiteralSecret(name, value)) {
                    headers[name] = toEnvRef(name, value, node, 'заголовок');
                }
            }
        }
        action.headers = headers;

        if (
            typeof action.url === 'string' &&
            (action.url.includes('?') || action.url.includes('#'))
        ) {
            // Секреты ищем и в query, и во фрагменте после #: фрагмент остаётся
            // в URL запроса и сканируется даже при отсутствии query
            const queryStart = action.url.indexOf('?');
            const hashIndex = action.url.indexOf('#', queryStart === -1 ? 0 : queryStart);
            const queryEnd = hashIndex === -1 ? action.url.length : hashIndex;
            const scanUrlPairs = (text, where) =>
                text
                    .split('&')
                    .map((pair) => {
                        const eq = pair.indexOf('=');
                        if (eq === -1) return pair;
                        const name = pair.slice(0, eq);
                        const value = pair.slice(eq + 1);
                        warnSecretWithRef(name, decodeURIComponentSafely(value), node, where);
                        return isLiteralSecret(name, value)
                            ? `${name}=${toEnvRef(name, value, node, where)}`
                            : pair;
                    })
                    .join('&');
            // Префикс до query или до фрагмента: при отсутствии query брать
            // slice(0, 0) значило бы выбросить схему, хост и путь из URL.
            let newUrl = action.url.slice(0, queryStart !== -1 ? queryStart + 1 : hashIndex);
            if (queryStart !== -1) {
                const query = scanUrlPairs(
                    action.url.slice(queryStart + 1, queryEnd),
                    'параметр URL',
                );
                newUrl += query;
            }
            if (hashIndex !== -1) {
                newUrl += `#${scanUrlPairs(action.url.slice(hashIndex + 1), 'фрагмент URL')}`;
            }
            action.url = newUrl;
        }

        if (action.body && typeof action.body === 'object') {
            action.body = JSON.stringify(replaceInBody(action.body, node));
        } else if (typeof action.body === 'string') {
            try {
                action.body = JSON.stringify(replaceInBody(JSON.parse(action.body), node));
            } catch {
                // Тело не JSON — секреты в произвольном тексте не распознаются.
            }
        }
    });

    const envNames = new Set();
    forEachHttpAction(doc, (action) => {
        for (const text of collectHttpActionEnvTexts(action)) {
            for (const match of text.matchAll(ENV_REF_PATTERN)) {
                envNames.add(match[1]);
            }
        }
    });
    return { secrets, envNames: [...envNames] };
}

/**
 * Собирает имена всех переменных из документа (saveTo, action.field, action.saveResponseTo).
 * Системные переменные (__) исключаются.
 * @param {Object} doc — FlowDocument
 * @returns {string[]} массив уникальных имён переменных
 */
function collectVarNames(doc) {
    const vars = new Set();
    for (const n of doc.nodes) {
        if (n.saveTo && !isSystemVar(n.saveTo)) vars.add(n.saveTo);
        if (n.actions)
            n.actions.forEach((a) => {
                if (a.field && !isSystemVar(a.field)) vars.add(a.field);
                if (a.saveResponseTo && !isSystemVar(a.saveResponseTo)) vars.add(a.saveResponseTo);
            });
    }
    return [...vars];
}

/**
 * Возвращает конечное число для генерации кода либо безопасное значение по умолчанию.
 * Flow — пользовательский JSON, поэтому его нельзя вставлять в TypeScript как выражение.
 * @param {unknown} value — значение границы диапазона из flow
 * @param {number} fallback — значение, используемое при некорректном вводе
 * @returns {number} безопасное конечное число
 */
function getFiniteNumber(value, fallback) {
    const numberValue = typeof value === 'number' ? value : Number(String(value).trim());
    return Number.isFinite(numberValue) ? numberValue : fallback;
}

/**
 * Разбирает ограниченное арифметическое выражение из flow.
 * Поддерживаются только числа, переменные сценария, системные переменные и арифметические операторы.
 * @param {string} source — выражение из действия set_variable
 * @param {string[]} varNames — известные переменные сценария
 * @returns {string|null} безопасное TypeScript-выражение или null для обычного текста
 */
function parseArithmeticExpression(source, varNames) {
    const tokens = [];
    let offset = 0;
    // Регулярное выражение заякорено и разбирает только один токен фиксированной грамматики.
    // eslint-disable-next-line security/detect-unsafe-regex -- нет вложенных повторителей и обратных ссылок.
    const tokenPattern = /^\s*(?:(\d+(?:\.\d*)?|\.\d+)|([A-Za-z_$][A-Za-z0-9_$]*)|([()+\-*/%]))/;

    while (offset < source.length) {
        const match = tokenPattern.exec(source.slice(offset));
        if (!match) return null;
        offset += match[0].length;
        if (match[1]) tokens.push({ type: 'number', value: String(Number(match[1])) });
        else if (match[2]) tokens.push({ type: 'name', value: match[2] });
        else tokens.push({ type: 'operator', value: match[3] });
    }

    const allowedVariables = new Set(varNames.filter((name) => isValidJSIdentifier(name)));
    let position = 0;

    const parsePrimary = () => {
        const token = tokens[position];
        if (!token) return null;
        if (token.type === 'number') {
            position += 1;
            return token.value;
        }
        if (token.type === 'name') {
            position += 1;
            if (isSystemVar(token.value)) return `(${getSystemVarExpr(token.value)})`;
            if (allowedVariables.has(token.value)) {
                // Незаданная переменная считается нулём: `cnt + 1` без инициализации даёт 1, а не NaN
                return `Number(${userDataAccess(token.value)} ?? 0)`;
            }
            return null;
        }
        if (token.value === '(') {
            position += 1;
            const expression = parseAdditive();
            if (!expression || tokens[position]?.value !== ')') return null;
            position += 1;
            return `(${expression})`;
        }
        return null;
    };

    const parseUnary = () => {
        const token = tokens[position];
        if (token?.value === '+' || token?.value === '-') {
            position += 1;
            const operand = parseUnary();
            // Скобки обязательны: «--1» и «++1» TypeScript читает как инкремент/декремент
            // литерала и отклоняет (--x применим только к переменной).
            return operand ? `${token.value}(${operand})` : null;
        }
        return parsePrimary();
    };

    const parseMultiplicative = () => {
        let expression = parseUnary();
        while (expression && ['*', '/', '%'].includes(tokens[position]?.value)) {
            const operator = tokens[position].value;
            position += 1;
            const right = parseUnary();
            if (!right) return null;
            expression = `${expression} ${operator} ${right}`;
        }
        return expression;
    };

    const parseAdditive = () => {
        let expression = parseMultiplicative();
        while (expression && ['+', '-'].includes(tokens[position]?.value)) {
            const operator = tokens[position].value;
            position += 1;
            const right = parseMultiplicative();
            if (!right) return null;
            expression = `${expression} ${operator} ${right}`;
        }
        return expression;
    };

    const expression = parseAdditive();
    return expression && position === tokens.length ? expression : null;
}

/**
 * Преобразует значение set_variable в безопасное TypeScript-выражение.
 * Неподдерживаемые конструкции сохраняются как текст, а не исполняются как код.
 * @param {unknown} value — значение из flow
 * @param {string[]} varNames — известные переменные сценария
 * @returns {string} TypeScript-выражение
 */
function getSetVariableExpression(value, varNames) {
    const source = String(value).trim();
    if (source.includes('{{')) return textExpr(source);
    if (varNames.includes(source)) return userDataAccess(source);
    if (isSystemVar(source)) return `(${getSystemVarExpr(source)})`;

    const numericValue = getFiniteNumber(source, Number.NaN);
    if (source && Number.isFinite(numericValue)) {
        return String(numericValue);
    }

    return parseArithmeticExpression(source, varNames) || `'${escapeStr(source)}'`;
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ACTION_TYPES = new Set(['set_variable', 'random_number', 'http_request']);
const CONDITION_OPERATORS = new Set([
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'contains',
    'isEmpty',
    'isNotEmpty',
    'isSayTrue',
    'isSayFalse',
    'isUrl',
]);

/**
 * Возвращает разрешённый HTTP-метод. Неизвестный метод нельзя вставлять в исходный код.
 * @param {unknown} value — метод из flow
 * @returns {string} разрешённый HTTP-метод
 */
function getHttpMethod(value) {
    const method = String(value || 'GET').toUpperCase();
    return HTTP_METHODS.has(method) ? method : 'GET';
}

/**
 * Разбирает заголовки http_request: JSON-строку (формат редактора) или объект.
 * Нестроковые значения отбрасываются — в сгенерированный код попадают только строки.
 * @param {unknown} raw — поле headers из flow
 * @param {string} blockName — имя блока для предупреждения
 * @returns {Record<string, string>|null} заголовки или null, если их нет или они некорректны
 */
function parseHttpHeaders(raw, blockName) {
    if (raw === undefined || raw === null || raw === '') return null;
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = null;
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.warn(
            `  Блок "${sanitizeLogValue(blockName)}": поле headers http_request не является JSON-объектом и пропущено.`,
        );
        return null;
    }
    const headers = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string' || typeof value === 'number') {
            headers[key] = String(value);
        }
    }
    return Object.keys(headers).length ? headers : null;
}

/**
 * Генерирует код для блока действия (random_number, set_variable, http_request).
 * @param {Object} block — блок действия из FlowDocument
 * @param {string[]} varNames — имена переменных для ограниченных выражений
 * @param {string} indent — отступ (обязателен; вызовы используют 4 пробела)
 * @returns {string[]} массив строк кода
 */
function generateActionFunc(block, varNames, indent) {
    const lines = [];
    switch (block.type) {
        case 'random_number':
            // Пропускаем если имя переменной пустое или содержит только пробелы
            if (block.field && block.field.trim()) {
                const min = getFiniteNumber(block.min, 1);
                const max = getFiniteNumber(block.max, 10);
                lines.push(`${indent}${userDataAccess(block.field)} = rand(${min}, ${max});`);
            }
            break;
        case 'set_variable':
            // Пропускаем если имя переменной пустое или значение пустое
            if (block.field && block.field.trim() && String(block.value ?? '').trim()) {
                const expr = getSetVariableExpression(block.value, varNames);
                lines.push(`${indent}${userDataAccess(block.field)} = ${expr};`);
            }
            break;
        case 'http_request':
            if (block.url) {
                const method = getHttpMethod(block.method);
                const headers = parseHttpHeaders(block.headers, block.name || block.url);
                const url = splitHttpUrl(block.url);
                const urlOptions = { env: true, encodeVars: true };
                const urlExpr = url.envAddress
                    ? `[${textExpr(url.address, urlOptions)}, ${textExpr(url.suffix, urlOptions)}]`
                    : textExpr(url.address + url.suffix, urlOptions);
                // Обрабатываем body как строку или объект
                let body = block.body;
                let bodyIsJson = false;
                if (body && typeof body === 'object') {
                    body = JSON.stringify(body);
                    bodyIsJson = true;
                } else if (typeof body === 'string') {
                    const trimmedBody = body.trim();
                    bodyIsJson = trimmedBody.startsWith('{') || trimmedBody.startsWith('[');
                }
                // Пустой JSON-объект — явное тело запроса, его нельзя отбрасывать:
                // без него пропадает и Content-Type: application/json.
                body = body !== undefined && body !== null && String(body) !== '' ? body : null;

                lines.push(`${indent}try {`);
                if (method !== 'GET' && method !== 'HEAD' && body) {
                    // Свои заголовки не отменяют Content-Type, но JSON-заголовок
                    // добавляется только к JSON-телу: для form-urlencoded/текста
                    // fetch сам выставит text/plain, иначе API получит неверный тип.
                    const hasContentType = Object.keys(headers || {}).some(
                        (key) => key.toLowerCase() === 'content-type',
                    );
                    const bodyHeaders = hasContentType
                        ? headers
                        : {
                              ...(bodyIsJson ? { 'Content-Type': 'application/json' } : {}),
                              ...headers,
                          };
                    const fetchOpts = [`method: '${method}'`];
                    fetchOpts.push(`headers: ${httpHeadersExpr(bodyHeaders)}`);
                    fetchOpts.push(`body: ${httpBodyExpr(body)}`);
                    lines.push(
                        `${indent}    const response = await fetchWithTimeout(${urlExpr}, { ${fetchOpts.join(', ')} });`,
                    );
                } else {
                    // Запрос без body: метод всё равно нужен для POST/PUT/PATCH/DELETE.
                    const fetchOpts = [];
                    if (method !== 'GET') {
                        fetchOpts.push(`method: '${method}'`);
                    }
                    if (headers) {
                        fetchOpts.push(`headers: ${httpHeadersExpr(headers)}`);
                    }
                    const optsStr = fetchOpts.length > 0 ? `, { ${fetchOpts.join(', ')} }` : '';
                    lines.push(
                        `${indent}    const response = await fetchWithTimeout(${urlExpr}${optsStr});`,
                    );
                }
                lines.push(
                    `${indent}    if (!response.ok) throw new Error(\`HTTP \${response.status}\`);`,
                );
                lines.push(`${indent}    const responseText = await response.text();`);
                lines.push(`${indent}    let data: unknown = null;`);
                lines.push(`${indent}    if (responseText.trim()) {`);
                lines.push(`${indent}        try {`);
                lines.push(`${indent}            data = JSON.parse(responseText);`);
                lines.push(`${indent}        } catch {`);
                lines.push(`${indent}            data = responseText;`);
                lines.push(`${indent}        }`);
                lines.push(`${indent}    }`);
                if (block.saveResponseTo) {
                    lines.push(`${indent}    ${userDataAccess(block.saveResponseTo)} = data;`);
                }
                lines.push(`${indent}} catch (e) {`);
                lines.push(
                    `${indent}    const errorMessage = e instanceof Error ? e.message : String(e);`,
                );
                lines.push(`${indent}    setText(ctrl, \`Ошибка запроса: \${errorMessage}\`);`);
                lines.push(`${indent}}`);
            }
            break;
    }
    return lines;
}

/**
 * Генерирует код условия (if/else) с поддержкой всех операторов.
 * @param {Object} cond — условие из FlowDocument
 * @param {string[]} varNames — имена переменных
 * @param {string} indent — отступ
 * @param {string|null} trueFuncName — имя функции для ветки true (или null для inline)
 * @param {string|null} falseFuncName — имя функции для ветки false (или null)
 * @param {string|null} trueNavigation — thisIntentName для ветки true (step/command)
 * @param {string|null} falseNavigation — thisIntentName для ветки false (step/command)
 * @param {Object} doc — полный FlowDocument
 * @param {Array} connectedBlocks — связанные блоки (для проверки async)
 * @returns {string[]} массив строк if/else кода
 */
function generateConditionFunc(
    cond,
    varNames,
    indent,
    trueFuncName,
    falseFuncName,
    trueNavigation,
    falseNavigation,
    doc,
    connectedBlocks,
) {
    const lines = [];
    // Очищаем имя переменной от {{ }} если они есть (VariablePicker вставляет {{var}})
    let varName = String(cond.variable ?? '');
    if (varName.startsWith('{{') && varName.endsWith('}}')) {
        varName = varName.slice(2, -2);
    }
    // Пропускаем пустые условия — генерация невалидного кода
    const supportsUserCommand = ['isSayTrue', 'isSayFalse', 'isUrl'].includes(cond.operator);
    if (!varName && !supportsUserCommand) {
        return [];
    }
    const condVar = varName ? userDataAccess(varName) : "ctrl.userCommand ?? ''";
    // Значение как строка: незаданная переменная — '', число 0 — '0' (не «пусто»)
    const asString = (expr) =>
        String(expr).startsWith('ctrl.userData') ? `String(${expr} ?? '')` : `String(${expr})`;
    let condVal;

    // Очищаем значение от {{ }} если они есть (VariablePicker вставляет {{var}})
    let rawValue = String(cond.value ?? '');
    if (rawValue.startsWith('{{') && rawValue.endsWith('}}')) {
        rawValue = rawValue.slice(2, -2);
    }

    // Для contains и isEmpty значение всегда как строка
    if (cond.operator === 'contains' || cond.operator === 'isEmpty') {
        // Если значение — переменная, резолвим как ctrl.userData
        if (rawValue && varNames.includes(rawValue)) {
            condVal = userDataAccess(rawValue);
        } else {
            // Числовой литерал допустим только в канонической записи: String(01)
            // не компилируется (TS1121), а «01» в contains ищет другую подстроку.
            const numValue = Number(rawValue);
            const isCanonicalNumber =
                rawValue.trim() !== '' &&
                Number.isFinite(numValue) &&
                rawValue.trim() === String(numValue);
            condVal = isCanonicalNumber ? String(numValue) : `'${escapeStr(rawValue)}'`;
        }
    } else if (rawValue && varNames.includes(rawValue)) {
        condVal = userDataAccess(rawValue);
    } else if (rawValue.trim() === '') {
        // Пустое значение — сравниваем с пустой строкой
        condVal = "''";
    } else {
        const trimmedValue = rawValue.trim();
        const numVal = Number(trimmedValue);
        // Числовой литерал только в канонической записи: «01» — строка, иначе сравнение
        // с вводом «01» не сработало бы, а String(01) не компилируется (TS1121).
        const isCanonicalNumber =
            trimmedValue !== '' && Number.isFinite(numVal) && trimmedValue === String(numVal);
        condVal = isCanonicalNumber ? numVal : `'${escapeStr(rawValue)}'`;
    }

    // Генерируем выражение if
    let ifExpr;
    switch (cond.operator) {
        // Строгое === ломало сравнение ввода с числом: шаг сохраняет строку '42',
        // rand/числовой литерал — число 42. isEqual сравнивает значения как строки.
        case 'eq':
            ifExpr = `isEqual(${condVar}, ${condVal})`;
            break;
        case 'neq':
            ifExpr = `!isEqual(${condVar}, ${condVal})`;
            break;
        case 'gt':
            ifExpr = `Number(${condVar}) > Number(${condVal})`;
            break;
        case 'gte':
            ifExpr = `Number(${condVar}) >= Number(${condVal})`;
            break;
        case 'lt':
            ifExpr = `Number(${condVar}) < Number(${condVal})`;
            break;
        case 'lte':
            ifExpr = `Number(${condVar}) <= Number(${condVal})`;
            break;
        case 'contains': {
            // String() обязателен для любого значения: includes() принимает только
            // строки, и числовой литерал без обёртки не компилируется TypeScript.
            ifExpr = `${asString(condVar)}.includes(${asString(condVal)})`;
            break;
        }
        case 'isEmpty':
            ifExpr = `${asString(condVar)} === ''`;
            break;
        case 'isNotEmpty':
            ifExpr = `${asString(condVar)} !== ''`;
            break;
        case 'isSayTrue':
            // Если указана переменная — используем её, иначе userCommand
            ifExpr = varName
                ? `Text.isSayTrue(${asString(condVar)})`
                : `Text.isSayTrue(ctrl.userCommand || '')`;
            break;
        case 'isSayFalse':
            ifExpr = varName
                ? `Text.isSayFalse(${asString(condVar)})`
                : `Text.isSayFalse(ctrl.userCommand || '')`;
            break;
        case 'isUrl':
            ifExpr = varName
                ? `Text.isUrl(${asString(condVar)})`
                : `Text.isUrl(ctrl.userCommand || '')`;
            break;
        default:
            ifExpr = `isEqual(${condVar}, ${condVal})`;
    }
    lines.push(`${indent}if (${ifExpr}) {`);
    // Вставляем вызов true функции, навигацию или responseTrue
    if (trueFuncName) {
        // Проверяем, нужен ли await для целевой функции
        let trueAwait = '';
        if (doc && connectedBlocks) {
            const trueNode = doc.nodes.find((n) => getBlockFunctionName(n) === trueFuncName);
            if (trueNode && blockNeedsAsync(trueNode, doc, connectedBlocks)) {
                trueAwait = 'await ';
            }
        }
        lines.push(`${indent}    ${trueAwait}${trueFuncName}(ctrl);`);
    } else if (trueNavigation) {
        lines.push(`${indent}    ${trueNavigation};`);
    } else if (cond.responseTrue) {
        if (cond.responseTrue.text)
            lines.push(`${indent}    setText(ctrl, ${textExpr(cond.responseTrue.text)});`);
        if (cond.responseTrue.buttons) {
            lines.push(
                ...generateButtonCode(cond.responseTrue.buttons, indent + '    ', false, doc),
            );
        }
    }
    lines.push(`${indent}} else {`);
    // Вставляем вызов false функции, навигацию или responseFalse
    if (falseFuncName) {
        // Проверяем, нужен ли await для целевой функции
        let falseAwait = '';
        if (doc && connectedBlocks) {
            const falseNode = doc.nodes.find((n) => getBlockFunctionName(n) === falseFuncName);
            if (falseNode && blockNeedsAsync(falseNode, doc, connectedBlocks)) {
                falseAwait = 'await ';
            }
        }
        lines.push(`${indent}    ${falseAwait}${falseFuncName}(ctrl);`);
    } else if (falseNavigation) {
        lines.push(`${indent}    ${falseNavigation};`);
    } else if (cond.responseFalse) {
        if (cond.responseFalse.text)
            lines.push(`${indent}    setText(ctrl, ${textExpr(cond.responseFalse.text)});`);
        if (cond.responseFalse.buttons) {
            lines.push(
                ...generateButtonCode(cond.responseFalse.buttons, indent + '    ', false, doc),
            );
        }
    }
    lines.push(`${indent}}`);
    return lines;
}

/**
 * Генерирует код кнопок (addBtn/addLink) с опциональным перемешиванием.
 * @param {Array} buttons — массив кнопок FlowButton
 * @param {string} indent — отступ
 * @param {boolean} shuffle — включить случайный порядок кнопок
 * @param {Object} [doc] — FlowDocument (для кнопок с блоком-целью)
 * @returns {string[]} массив строк кода
 */
function generateButtonCode(buttons, indent, shuffle = false, doc = null) {
    const lines = [];
    const validButtons = (buttons || []).filter((btn) => btn.title && btn.title.trim());

    if (validButtons.length === 0) return lines;

    // Если включен рандомный порядок — генерируем массив и перемешиваем в отдельном scope
    if (shuffle && validButtons.length > 1) {
        lines.push(`${indent}// Случайный порядок кнопок`);
        lines.push(`${indent}{`);
        lines.push(`${indent}    const __buttons = [`);
        for (const btn of validButtons) {
            if (btn.type === 'link') {
                lines.push(
                    `${indent}    { type: 'link', title: ${textExpr(btn.title)}, url: ${textExpr(btn.url || '')}, action: '' },`,
                );
            } else {
                const actionName = getButtonActionName(doc, btn);
                lines.push(
                    `${indent}    { type: 'action', title: ${textExpr(btn.title)}, url: '', action: '${escapeStr(actionName || '')}' },`,
                );
            }
        }
        lines.push(`${indent}];`);
        lines.push(
            `${indent}for (let i = __buttons.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [__buttons[i], __buttons[j]] = [__buttons[j], __buttons[i]]; }`,
        );
        lines.push(`${indent}for (const __btn of __buttons) {`);
        lines.push(
            `${indent}    if (__btn.type === 'link') ctrl.buttons.addLink(__btn.title, __btn.url ?? '');`,
        );
        lines.push(
            `${indent}    else ctrl.buttons.addBtn(__btn.title, '', __btn.action ? { command: __btn.action } : '', { inline: true });`,
        );
        lines.push(`${indent}}`);
        lines.push(`${indent}}`);
    } else {
        // Обычный порядок
        for (const btn of validButtons) {
            if (btn.type === 'link') {
                lines.push(
                    `${indent}ctrl.buttons.addLink(${textExpr(btn.title)}, ${textExpr(btn.url || '')});`,
                );
            } else {
                lines.push(`${indent}${addBtnExpr(btn.title, getButtonActionName(doc, btn))};`);
            }
        }
    }
    return lines;
}

// Результаты blockNeedsAsync и индекс исходящих рёбер кэшируются по объекту doc:
// без кэша обход цепочек на каждый блок даёт квадратичное время генерации —
// сценарий из 2000 блоков уходил в минуты CPU.
const asyncNeedsCache = new WeakMap();
const outgoingIndexCache = new WeakMap();

/**
 * Индекс исходящих рёбер (next/branch_true/branch_false) документа: Map<from, Set<to>>.
 * @param {Object} doc — FlowDocument
 * @returns {Map<string, Set<string>>} индекс рёбер
 */
function getOutgoingIndex(doc) {
    let index = outgoingIndexCache.get(doc);
    if (!index) {
        index = new Map();
        if (Array.isArray(doc.edges)) {
            for (const e of doc.edges) {
                if (
                    e &&
                    (e.type === 'next' || e.type === 'branch_true' || e.type === 'branch_false')
                ) {
                    if (!index.has(e.from)) index.set(e.from, new Set());
                    index.get(e.from).add(e.to);
                }
            }
        }
        outgoingIndexCache.set(doc, index);
    }
    return index;
}

/**
 * Рекурсивно проверяет, нужен ли async для блока (HTTP в нём или в связанных блоках).
 * Результат кэшируется по id блока, поэтому каждый блок вычисляется один раз.
 * @param {Object} block — проверяемый блок
 * @param {Object} doc — FlowDocument
 * @param {Array} connectedBlocks — связанные блоки
 * @param {Set} computing — блоки на текущем пути (защита от циклов)
 * @returns {boolean} true если блок или его цепочка требуют async
 */
function blockNeedsAsync(block, doc, connectedBlocks, computing = new Set()) {
    let cache = asyncNeedsCache.get(doc);
    if (!cache) {
        cache = new Map();
        asyncNeedsCache.set(doc, cache);
    }
    if (cache.has(block.id)) return cache.get(block.id);
    if (computing.has(block.id)) return false;
    computing.add(block.id);
    let result = (block.actions || []).some((a) => a.type === 'http_request');
    if (!result) {
        const outgoing = findOutgoingBlocks(doc, block.id, connectedBlocks);
        result = outgoing.some((b) => blockNeedsAsync(b, doc, connectedBlocks, computing));
    }
    computing.delete(block.id);
    cache.set(block.id, result);
    return result;
}

/**
 * Находит связанные outgoing блоки (next, branch_true, branch_false) для узла.
 * @param {Object} doc — FlowDocument
 * @param {string} nodeId — ID исходного узла
 * @param {Array} connectedBlocks — массив связанных блоков
 * @returns {Array} массив outgoing блоков
 */
function findOutgoingBlocks(doc, nodeId, connectedBlocks) {
    const targets = getOutgoingIndex(doc).get(nodeId);
    if (!targets) return [];
    return connectedBlocks.filter((b) => targets.has(b.id));
}

/**
 * Генерирует вызовы outgoing блоков с учётом async (для HTTP-действий).
 * @param {Array} blocks — массив outgoing блоков
 * @param {string} indent — отступ
 * @param {Object} doc — полный FlowDocument
 * @param {Array} connectedBlocks — связанные блоки (для проверки async)
 * @returns {string[]} массив строк вызовов __name(ctrl)
 */
function generateOutgoingBlockCalls(blocks, indent, doc, connectedBlocks) {
    const lines = [];
    for (const block of blocks) {
        const needsAsync = blockNeedsAsync(block, doc, connectedBlocks);
        lines.push(`${indent}${needsAsync ? 'await ' : ''}${getBlockFunctionName(block)}(ctrl);`);
    }
    return lines;
}

/**
 * Проверяет, есть ли среди outgoing блоков те, которые предоставляют текст.
 * @param {Array} blocks — массив outgoing блоков
 * @returns {boolean} true если хотя бы один блок имеет text или response.text
 */
function hasTextFromBlocks(blocks) {
    return blocks.some((b) => b.text || (b.response && b.response.text));
}

/**
 * Генерирует код карточки/галереи (ctrl.card.addImage).
 * @param {Object} card — объект FlowCard с массивом images
 * @param {string} indent — отступ
 * @param {Object} doc — FlowDocument
 * @returns {string[]} массив строк кода
 */
function generateCardCode(card, indent, doc = null) {
    const lines = [];
    if (!card || !Array.isArray(card.images) || card.images.length === 0) return lines;
    if (card.title) lines.push(`${indent}ctrl.card.title = ${textExpr(card.title)};`);
    // single — одна карточка, gallery — галерея, list — список (по умолчанию)
    if (card.type === 'single') lines.push(`${indent}ctrl.card.isOne = true;`);
    if (card.type === 'gallery') lines.push(`${indent}ctrl.card.isUsedGallery = true;`);
    for (const img of card.images) {
        const args = [
            textExpr(img.src || ''),
            textExpr(img.title || ''),
            textExpr(img.description || ''),
        ];
        if (img.button && String(img.button.title || '').trim()) {
            const actionName = getButtonActionName(doc, img.button);
            const buttonFields =
                img.button.type === 'link'
                    ? `url: ${textExpr(img.button.url || '')}, options: { inline: true }`
                    : `${actionName ? `payload: { command: '${escapeStr(actionName)}' }, ` : ''}options: { inline: true }`;
            args.push(`{ title: ${textExpr(img.button.title)}, ${buttonFields} }`);
        }
        lines.push(`${indent}ctrl.card.addImage(${args.join(', ')});`);
    }
    return lines;
}

/**
 * Генерирует функцию __name(ctrl) для standalone блока (action/condition/response).
 * @param {Object} block — блок из FlowDocument
 * @param {string[]} varNames — имена переменных
 * @param {string} indent — отступ
 * @param {Object} doc — полный FlowDocument
 * @param {Array} connectedBlocks — связанные блоки
 * @returns {string[]} массив строк кода функции
 */
function generateBlockFunc(block, varNames, indent, doc, connectedBlocks) {
    const lines = [];
    const funcName = getBlockFunctionName(block);

    if (block.type === 'action') {
        // Комментарий: описание действия
        const actionTypes = (block.actions || [])
            .map((a) => {
                switch (a.type) {
                    case 'set_variable':
                        return `установить переменную ${a.field}`;
                    case 'random_number':
                        return `сгенерировать случайное число в ${a.field}`;
                    case 'http_request':
                        return `HTTP-запрос к ${a.url || 'URL'}`;
                    default:
                        return a.type;
                }
            })
            .join(', ');
        const hasHttp = blockNeedsAsync(block, doc, connectedBlocks);
        lines.push(`/** Действие: ${escapeComment(actionTypes || 'выполнить действие')} */`);
        lines.push(
            `${hasHttp ? 'async ' : ''}function ${funcName}(ctrl: BotController): ${hasHttp ? 'Promise<void>' : 'void'} {`,
        );
        if (block.actions) {
            for (const action of block.actions) {
                lines.push(...generateActionFunc(action, varNames, indent));
            }
        }
        // Текст действия
        if (block.text) {
            lines.push(`${indent}setText(ctrl, ${textExpr(block.text)});`);
        }
        if (block.buttons && block.buttons.length > 0) {
            lines.push(...generateButtonCode(block.buttons, indent, false, doc));
        }
        lines.push(...generateCardCode(block.card, indent, doc));

        // Вызов связанных блоков (response/action) и навигация
        const actionOutgoingBlocks = findOutgoingBlocks(doc, block.id, connectedBlocks);
        lines.push(
            ...generateOutgoingBlockCalls(actionOutgoingBlocks, '    ', doc, connectedBlocks),
        );

        // Навигация к следующему step/command
        const nextStep = findNextNonBlockNode(doc, block.id);
        if (nextStep && actionOutgoingBlocks.length === 0) {
            lines.push(`    ctrl.thisIntentName = '${escapeStr(nextStep.name)}';`);
        }

        lines.push(`}`);
    } else if (block.type === 'condition') {
        // Комментарий: описание условия
        const opNames = {
            eq: 'равно',
            neq: 'не равно',
            gt: 'больше',
            gte: 'больше или равно',
            lt: 'меньше',
            lte: 'меньше или равно',
            contains: 'содержит',
            isEmpty: 'пусто',
            isSayTrue: 'согласие',
            isSayFalse: 'отрицание',
            isUrl: 'ссылка',
        };
        const opName = opNames[block.operator] || block.operator;
        lines.push(
            `/** Условие: проверяем ${escapeComment(block.variable || 'ввод пользователя')} ${escapeComment(opName)} ${escapeComment(block.value || '')} */`,
        );
        const condNeedsAsync = blockNeedsAsync(block, doc, connectedBlocks);
        lines.push(
            `${condNeedsAsync ? 'async ' : ''}function ${funcName}(ctrl: BotController): ${condNeedsAsync ? 'Promise<void>' : 'void'} {`,
        );

        // Ищем response функции для branch_true и branch_false
        let trueFuncName = null;
        let falseFuncName = null;
        let trueNavigation = null;
        let falseNavigation = null;

        const trueEdge = doc.edges.find((e) => e.from === block.id && e.type === 'branch_true');
        const falseEdge = doc.edges.find((e) => e.from === block.id && e.type === 'branch_false');

        if (trueEdge) {
            const trueNode = doc.nodes.find((n) => n.id === trueEdge.to);
            if (trueNode) {
                if (trueNode.type === 'step' || trueNode.type === 'command') {
                    // Step/command генерируются через addStep/addCommand, вызываются через thisIntentName
                    trueNavigation = `ctrl.thisIntentName = '${escapeStr(trueNode.name || trueNode.id)}'`;
                } else if (
                    trueNode.type === 'response' ||
                    trueNode.type === 'action' ||
                    trueNode.type === 'condition'
                ) {
                    trueFuncName = getBlockFunctionName(trueNode);
                }
            }
        }

        if (falseEdge) {
            const falseNode = doc.nodes.find((n) => n.id === falseEdge.to);
            if (falseNode) {
                if (falseNode.type === 'step' || falseNode.type === 'command') {
                    falseNavigation = `ctrl.thisIntentName = '${escapeStr(falseNode.name || falseNode.id)}'`;
                } else if (
                    falseNode.type === 'response' ||
                    falseNode.type === 'action' ||
                    falseNode.type === 'condition'
                ) {
                    falseFuncName = getBlockFunctionName(falseNode);
                }
            }
        }

        lines.push(
            ...generateConditionFunc(
                block,
                varNames,
                indent,
                trueFuncName,
                falseFuncName,
                trueNavigation,
                falseNavigation,
                doc,
                connectedBlocks,
            ),
        );
        lines.push(`}`);
    } else if (block.type === 'response') {
        // Комментарий: описание ответа
        const responsePreview = block.response?.text
            ? block.response.text.slice(0, 50)
            : 'пустой ответ';
        lines.push(
            `/** Ответ: "${escapeComment(responsePreview)}${block.response?.text?.length > 50 ? '...' : ''}" */`,
        );
        const respNeedsAsync = blockNeedsAsync(block, doc, connectedBlocks);
        lines.push(
            `${respNeedsAsync ? 'async ' : ''}function ${funcName}(ctrl: BotController): ${respNeedsAsync ? 'Promise<void>' : 'void'} {`,
        );
        if (block.response) {
            if (block.response.text)
                lines.push(`${indent}setText(ctrl, ${textExpr(block.response.text)});`);
            if (block.response.tts)
                lines.push(`${indent}setTTS(ctrl, ${textExpr(block.response.tts)});`);
            lines.push(
                ...generateButtonCode(
                    block.response.buttons,
                    indent,
                    block.response.shuffleButtons,
                    doc,
                ),
            );
            lines.push(...generateCardCode(block.response.card, indent, doc));
            if (block.response.emotion) {
                lines.push(`${indent}ctrl.emotion = '${escapeStr(block.response.emotion)}';`);
            }
            // Завершение диалога задано на самом блоке — как у команды
            if (block.response.isEnd) lines.push(`${indent}ctrl.isEnd = true;`);
        }

        // Вызов связанных блоков (response/action) и навигация
        const responseOutgoingBlocks = findOutgoingBlocks(doc, block.id, connectedBlocks);
        lines.push(
            ...generateOutgoingBlockCalls(responseOutgoingBlocks, '    ', doc, connectedBlocks),
        );

        // Навигация к следующему step/command (только если нет connected блоков)
        if (responseOutgoingBlocks.length === 0) {
            const nextStep = findNextNonBlockNode(doc, block.id);
            if (nextStep) {
                lines.push(`    ctrl.thisIntentName = '${escapeStr(nextStep.name)}';`);
            }
        }

        lines.push(`}`);
    }
    return lines;
}

/**
 * Ищет следующую command/step ноду в цепочке, пропуская action/condition/response.
 * Защита от бесконечного цикла: множество посещённых узлов (циклы среди блоков
 * допускаются как связь, но переход по ним не должен зацикливать генератор).
 * @param {Object} doc — FlowDocument
 * @param {string} fromId — ID ноды, с которой начинаем поиск
 * @returns {Object|null} найденная нода или null
 */
function findNextNonBlockNode(doc, fromId) {
    let currentId = fromId;
    const visited = new Set();
    while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const edge = doc.edges.find((e) => e.from === currentId && e.type === 'next');
        if (!edge) return null;
        const nextNode = doc.nodes.find((n) => n.id === edge.to);
        if (!nextNode) return null;
        // Если следующий узел — command или step, возвращаем его
        if (nextNode.type === 'command' || nextNode.type === 'step') {
            return nextNode;
        }
        // Иначе идём дальше по цепочке
        currentId = nextNode.id;
    }
    return null;
}

/** Операторы условий, для которых генерируется не isEqual, а собственное выражение. */
const NON_EQUALITY_OPERATORS = new Set([
    'gt',
    'gte',
    'lt',
    'lte',
    'contains',
    'isEmpty',
    'isNotEmpty',
    'isSayTrue',
    'isSayFalse',
    'isUrl',
]);

/**
 * Есть ли в документе условие, которое генерируется через isEqual
 * (eq, neq или оператор по умолчанию, если переменная задана).
 * @param {Object} doc — FlowDocument
 * @returns {boolean} true, если нужен импорт isEqual
 */
function usesEqualityCondition(doc) {
    const isEquality = (cond) =>
        !!cond && String(cond.variable ?? '') !== '' && !NON_EQUALITY_OPERATORS.has(cond.operator);
    return (doc.nodes || []).some(
        (n) =>
            n &&
            ((n.type === 'condition' && isEquality(n)) ||
                (Array.isArray(n.conditions) && n.conditions.some(isEquality))),
    );
}

/**
 * Ссылаются ли запросы http_request на переменные окружения `{{env.NAME}}`.
 * @param {Object} doc — FlowDocument
 * @returns {boolean} true, если в utils.ts нужен хелпер env()
 */
function usesHttpEnv(doc) {
    let found = false;
    forEachHttpAction(doc, (action) => {
        const texts = [action.url, action.body, ...Object.values(action.headers || {})];
        found ||= texts.some((text) => String(text ?? '').includes('{{env.'));
    });
    return found;
}

/**
 * Главная функция генерации. Создаёт полный src/index.ts из FlowDocument.
 * @param {Object} doc — FlowDocument с узлами, рёбрами и настройками
 * @param {boolean} [useCloud=false] — генерировать Yandex Cloud Function handler вместо bot.start()
 * @returns {string} содержимое src/index.ts
 */
function generateIndexTs(doc, useCloud = false) {
    const lines = [];
    const varNames = collectVarNames(doc);

    // Кнопки с блоком-целью: действие [go:N] на каждую цель
    const buttonActions = collectButtonActions(doc);
    const buttonTargetIds = new Set([...buttonActions.values()].map((a) => a.target.id));

    // Собираем все связанные блоки (action/condition/response)
    const connectedBlocks = [];
    for (const node of doc.nodes) {
        if (node.type === 'action' || node.type === 'condition' || node.type === 'response') {
            // Входящая связь или кнопка, ведущая на блок
            const hasIncoming =
                doc.edges.some((e) => e.to === node.id) || buttonTargetIds.has(node.id);
            if (hasIncoming) {
                connectedBlocks.push(node);
            }
        }
    }
    assignBlockFunctionNames(connectedBlocks);

    // Команды и шаги, на которые ведут кнопки, генерируются именованными функциями —
    // их вызывает и регистрация (addCommand/addStep), и действие кнопки
    const handlerNames = new Map();
    const usedHandlerNames = new Set(connectedBlocks.map((b) => getBlockFunctionName(b)));
    const reserveHandlerName = (base) => {
        let name = base;
        for (let i = 2; usedHandlerNames.has(name); i++) name = `${base}_${i}`;
        usedHandlerNames.add(name);
        return name;
    };
    const handlerBaseName = (node) => {
        let safeName = String(node.name || node.id).replace(/[^a-zA-Z0-9_$]/g, '_');
        if (!/^[a-zA-Z_$]/.test(safeName)) safeName = `_${safeName}`;
        return `__${node.type === 'command' ? 'cmd' : 'step'}_${safeName}`;
    };
    const welcomeNode = findRoleCommand(doc, 'welcome');
    for (const node of doc.nodes) {
        // Приветствие тоже именованная функция: его вызывает fallback в начале диалога
        const isNamed = buttonTargetIds.has(node.id) || node === welcomeNode;
        if (!isNamed || (node.type !== 'command' && node.type !== 'step')) {
            continue;
        }
        handlerNames.set(node.id, reserveHandlerName(handlerBaseName(node)));
    }

    // Без ноды welcome/help приветствие и справка берутся из настроек бота.
    // Стандартные интенты не используются (intents: [] ниже), поэтому тексты
    // регистрируются обычными командами — как их показывает превью редактора.
    const settingsWelcome = getSettingsWelcome(doc);
    const settingsHelpText = getSettingsHelpText(doc);
    const commandNeedsAsync = (cmd) =>
        (cmd.actions || []).some((a) => a.type === 'http_request') ||
        blockNeedsAsync(cmd, doc, connectedBlocks);
    let welcomeHandlerName = null;
    let welcomeIsAsync = false;
    if (welcomeNode) {
        welcomeHandlerName = handlerNames.get(welcomeNode.id);
        welcomeIsAsync = commandNeedsAsync(welcomeNode);
    } else if (settingsWelcome) {
        welcomeHandlerName = reserveHandlerName('__cmd_welcome');
    }
    // Начало диалога: новая сессия Алисы/Маруси, «Начать» в MAX/Viber. Рантайм отдаёт
    // такой запрос fallback-команде (она важнее welcome), поэтому fallback вызывает приветствие.
    const startWelcomeLines = (indent) =>
        welcomeHandlerName
            ? [
                  `${indent}// Начало диалога (новая сессия голосового ассистента, «Начать»): приветствие, а не «не понял»`,
                  `${indent}if (ctrl.messageId === 0) {`,
                  `${indent}    return ${welcomeHandlerName}(cmd, ctrl);`,
                  `${indent}}`,
              ]
            : [];

    const needsRand =
        doc.nodes.some((n) => n.actions && n.actions.some((a) => a.type === 'random_number')) ||
        connectedBlocks.some((n) => n.actions && n.actions.some((a) => a.type === 'random_number'));
    // Проверяем, нужны ли Text методы (для условий с isSayTrue, isSayFalse, isUrl)
    const needsTextMethods = (conds) => {
        if (!conds) return false;
        return conds.some((c) => ['isSayTrue', 'isSayFalse', 'isUrl'].includes(c.operator));
    };
    const needsText =
        doc.nodes.some((n) => needsTextMethods(n.conditions)) ||
        connectedBlocks.some((n) => needsTextMethods(n.conditions)) ||
        doc.nodes.some((n) => n.type === 'command' && needsTextMethods(n.conditions)) ||
        doc.nodes.some((n) => n.type === 'step' && needsTextMethods(n.conditions)) ||
        doc.nodes.some(
            (n) =>
                n.type === 'condition' && ['isSayTrue', 'isSayFalse', 'isUrl'].includes(n.operator),
        );
    const needsHttp =
        doc.nodes.some((n) => (n.actions || []).some((a) => a.type === 'http_request')) ||
        connectedBlocks.some((n) => (n.actions || []).some((a) => a.type === 'http_request'));

    // Импорты
    const umbotImports = ['Bot', 'BotController', 'FALLBACK_COMMAND'];
    // Проверяем есть ли welcome/help команды — импортируем константы
    const welcomeCommands = doc.nodes.filter(
        (n) => n.type === 'command' && (n.name === 'welcome' || n.role === 'welcome'),
    );
    const hasWelcome = welcomeCommands.length > 0 || !!settingsWelcome;
    const hasHelp = !!findRoleCommand(doc, 'help') || !!settingsHelpText;
    const needsWelcomeSlots =
        !!settingsWelcome ||
        welcomeCommands.some((n) => !(n.slots || []).some((s) => s && s !== START_SLOT));
    if (hasWelcome) umbotImports.push('WELCOME_INTENT_NAME');
    if (needsWelcomeSlots) umbotImports.push('WELCOME_INTENT_SLOTS');
    if (hasHelp) umbotImports.push('HELP_INTENT_NAME');
    if (settingsHelpText) umbotImports.push('HELP_INTENT_SLOTS');
    if (needsText) umbotImports.push('Text');
    lines.push(`import { ${umbotImports.join(', ')} } from 'umbot';`);

    // Проверяем нужны ли setText/setTTS
    const needsTTS =
        doc.nodes.some((n) => {
            return !!(
                ((n.type === 'command' || n.type === 'response') && n.response?.tts) ||
                (n.type === 'step' && n.prompt?.tts)
            );
        }) ||
        connectedBlocks.some((n) => {
            return !!(n.response?.tts || n.prompt?.tts);
        });
    const utilsImports = ['setText'];
    if (needsTTS) utilsImports.push('setTTS');
    if (usesEqualityCondition(doc)) utilsImports.push('isEqual');
    if (needsHttp) utilsImports.push('fetchWithTimeout');
    if (usesHttpEnv(doc)) utilsImports.push('env');
    const utilsImportIndex = lines.length;
    lines.push('');

    // Обработка платформ. Не-массив отсекает валидатор; защита повтором — на
    // случай вызова генератора в обход validateFlowSchema.
    const rawPlatforms = Array.isArray(doc.platforms) ? doc.platforms : [];
    const platforms = getEffectivePlatforms(doc);

    // Определяем, какие платформы подключать. Полный набор — только когда
    // каждая запись известна и уникальна: 7 неизвестных ключей не должны
    // превращаться в fullPlatforms при вызове генератора в обход валидации.
    const selectedAdapters = platformAdapterNames(platforms);
    // Групповой пресет подключает весь набор платформ, поэтому выбирается только
    // когда выбранные платформы совпадают с группой целиком: иначе Telegram-only
    // проект регистрировал бы VK/MAX/Viber и принимал их поддельные вебхуки.
    const platformSet = new Set(platforms);
    const hasPlatforms = (group) =>
        platforms.length === group.length && group.every((platform) => platformSet.has(platform));
    const allSelected = rawPlatforms.length === 0 || hasPlatforms(FLOW_PLATFORMS);
    const voiceOnly = hasPlatforms(VOICE_PLATFORMS);
    const chatOnly = hasPlatforms(CHAT_PLATFORMS);

    if (allSelected) {
        lines.push(`import { fullPlatforms } from 'umbot/plugins';`);
    } else if (voiceOnly) {
        lines.push(`import { voicePlatforms } from 'umbot/plugins';`);
    } else if (chatOnly) {
        lines.push(`import { botPlatforms } from 'umbot/plugins';`);
    } else {
        // Импортируем только выбранные адаптеры
        if (selectedAdapters.length > 0) {
            lines.push(`import { ${selectedAdapters.join(', ')} } from 'umbot/plugins';`);
        }
    }

    if (doc.database && doc.database.type === 'file') {
        lines.push(`import { FileAdapter } from 'umbot/plugins';`);
    } else if (doc.database && doc.database.type === 'mongo') {
        lines.push(`import { MongoAdapter } from 'umbot/plugins';`);
    }
    if (needsRand) lines.push(`import { rand } from 'umbot/utils';`);
    // Text уже импортируется из umbot, не нужен отдельный импорт из umbot/utils

    lines.push(``);
    lines.push(`const bot = new Bot();`);
    // Режим всегда strict_prod: flow.json — недоверенный вход (его можно скачать
    // из чужого редактора), и поле mode из него не должно понижать безопасность
    // сгенерированного бота (mode: dev отключает отклонение ReDoS-регулярок).
    // Режим задаётся до регистрации команд: strict_prod проверяет выражения
    // в момент регистрации. Dev-режим разработчик ставит в src/index.ts сам.
    if (doc.mode !== undefined) {
        console.warn(
            '  Поле "mode" в flow.json игнорируется: генерируется bot.setAppMode(\'strict_prod\'). Режим для локальной разработки задайте вручную в src/index.ts.',
        );
    }
    lines.push(`bot.setAppMode('strict_prod');`);
    lines.push(``);

    // Конфигурация загружается до bot.use(): init() адаптеров читает appConfig
    // (токены, webhook-секреты MAX/Маруси) в момент регистрации плагина.
    // .env генерируется всегда (с пустыми переменными токенов, если в flow.json их нет) —
    // рантайм обязан его читать: без env в setAppConfig ядро в тихом режиме берёт только
    // process.env, и токен, вписанный пользователем в .env вручную, не действовал.
    // serverless-деплой не задет: .env в архив не попадает, при отсутствии файла
    // переменные облака приходят через process.env тем же конвейером.
    const mongoConfig =
        doc.database && doc.database.type === 'mongo' ? doc.database.config || {} : null;
    const dbHost = mongoConfig ? escapeStr(mongoConfig.host || 'localhost') : '';
    const dbName = mongoConfig ? escapeStr(mongoConfig.database || 'bot_db') : '';
    lines.push(`bot.setAppConfig({`);
    lines.push(`    env: './.env',`);
    if (doc.isLocalStorage === true) {
        lines.push(`    isLocalStorage: true,`);
    }
    if (mongoConfig) {
        // db тоже задаётся до чтения .env: #applyEnvDbConfig мержит DB_USER/DB_PASSWORD
        // в appConfig.db только когда он уже есть; иначе креды из .env теряются.
        lines.push(`    db: { host: '${dbHost}', database: '${dbName}' },`);
    }
    lines.push(`});`);
    lines.push(``);

    // Регистрация платформ — после конфигурации
    if (allSelected) {
        lines.push(`bot.use(fullPlatforms);`);
    } else if (voiceOnly) {
        lines.push(`bot.use(voicePlatforms);`);
    } else if (chatOnly) {
        lines.push(`bot.use(botPlatforms);`);
    } else {
        // Регистрируем только выбранные адаптеры
        for (const name of selectedAdapters) {
            lines.push(`bot.use(new ${name}());`);
        }
    }
    lines.push(``);

    if (doc.database && doc.database.type === 'file') {
        if (useCloud) {
            lines.push(
                '// Yandex Cloud Functions: FileAdapter не сохраняет состояние между экземплярами функции.',
            );
            lines.push(
                '// Для сохранения userData и шагов подключите внешнюю БД, например MongoAdapter.',
            );
        }
        lines.push(`bot.use(new FileAdapter());`);
    } else if (mongoConfig) {
        // user/pass MongoAdapter читает из DB_USER/DB_PASSWORD (env), литералами
        // в коммит-файл их писать нельзя — креды уходят в .env в generateFromFlow.
        lines.push(`bot.use(new MongoAdapter({ host: '${dbHost}', database: '${dbName}' }));`);
    }
    lines.push(``);

    lines.push(`bot.setPlatformParams({`);
    lines.push(`    welcome_text: '${escapeStr((doc.welcome && doc.welcome.text) || '')}',`);
    lines.push(
        `    help_text: '${escapeStr((doc.helpText && doc.helpText.text) || (doc.fallback && doc.fallback.text) || '')}',`,
    );
    lines.push(`    empty_text: '${escapeStr((doc.fallback && doc.fallback.text) || '')}',`);
    lines.push(`    intents: [],`);
    lines.push(`});`);
    lines.push(``);

    // Генерируем функции для связанных блоков
    if (connectedBlocks.length > 0) {
        lines.push(`// --- Переиспользуемые функции ---`);
        for (const block of connectedBlocks) {
            lines.push(...generateBlockFunc(block, varNames, '    ', doc, connectedBlocks));
            lines.push(``);
        }
    }

    // Действия кнопок регистрируются ДО команд: слоты сравниваются вхождением,
    // и слот команды вроде «go» иначе перехватил бы нажатие [go:N].
    if (buttonActions.size > 0) {
        lines.push(`// --- Кнопки с переходом на блок ---`);
        for (const action of buttonActions.values()) {
            const target = action.target;
            const handlerName = handlerNames.get(target.id);
            const isFallbackTarget =
                target.type === 'command' &&
                (target.name === 'fallback' || target.role === 'fallback');
            const isAsync =
                target.type === 'command' || target.type === 'step'
                    ? commandNeedsAsync(target) || (isFallbackTarget && welcomeIsAsync)
                    : blockNeedsAsync(target, doc, connectedBlocks);
            const call = isAsync ? 'await ' : '';
            lines.push(
                `/** Кнопка «${escapeComment(action.title)}» → ${escapeComment(target.type)} «${escapeComment(target.name || target.id)}» */`,
            );
            lines.push(
                `bot.addAction('${escapeStr(action.name)}', ${isAsync ? 'async ' : ''}(cmd: string, ctrl: BotController): ${isAsync ? 'Promise<void>' : 'void'} => {`,
            );
            if (target.type === 'command' || target.type === 'step') {
                // Нажатие — это ввод текста кнопки, но обрабатывает его блок-цель
                lines.push(`    ctrl.originalUserCommand = ${textExpr(action.title)};`);
                lines.push(`    ctrl.userCommand = ctrl.originalUserCommand.toLowerCase().trim();`);
                lines.push(
                    target.type === 'command'
                        ? `    ${call}${handlerName}(ctrl.userCommand, ctrl);`
                        : `    ${call}${handlerName}(ctrl);`,
                );
            } else {
                lines.push(`    ${call}${getBlockFunctionName(target)}(ctrl);`);
            }
            lines.push(`});`);
            lines.push(``);
        }
    }

    let usedFallback = false;
    // Регистрация команд
    for (const node of doc.nodes) {
        if (node.type !== 'command') continue;
        const cmd = node;
        const cmdHandlerName = handlerNames.get(cmd.id);

        const isPattern = cmd.isPattern ? ', true' : '';

        // Определяем имя команды: welcome/help используют константы
        const isWelcome = cmd.name === 'welcome' || cmd.role === 'welcome';
        const isHelp = cmd.name === 'help' || cmd.role === 'help';
        const isFallback = cmd.name === 'fallback' || cmd.role === 'fallback';
        if (isFallback) {
            usedFallback = true;
        }
        // Приветствие срабатывает и на /start (Telegram), а не только на «привет»/«здравст»
        const slotsExpr = isWelcome
            ? welcomeSlotsExpr(cmd.slots, !!cmd.isPattern)
            : `[${(cmd.slots || []).map((s) => slotLiteral(s, !!cmd.isPattern)).join(', ')}]`;
        // Fallback вызывает приветствие в начале диалога — и становится async вместе с ним
        const isAsync = commandNeedsAsync(cmd) || (isFallback && welcomeIsAsync);
        const cmdName = isWelcome
            ? 'WELCOME_INTENT_NAME'
            : isHelp
              ? 'HELP_INTENT_NAME'
              : isFallback
                ? 'FALLBACK_COMMAND'
                : `'${escapeStr(cmd.name)}'`;

        // Комментарий: описание команды
        const slotsPreview = (cmd.slots || []).slice(0, 3).join(', ');
        const commentName = isWelcome
            ? 'welcome (Старт)'
            : isHelp
              ? 'help (Помощь)'
              : isFallback
                ? 'fallback (Неизвестная команда)'
                : cmd.name;
        lines.push(
            `/** Команда "${escapeComment(commentName)}": активируется на [${escapeComment(slotsPreview)}${(cmd.slots || []).length > 3 ? '...' : ''}] */`,
        );
        if (cmdHandlerName) {
            lines.push(
                `${isAsync ? 'async ' : ''}function ${cmdHandlerName}(cmd: string, ctrl: BotController): ${isAsync ? 'Promise<void>' : 'void'} {`,
            );
        } else {
            lines.push(
                `bot.addCommand(${cmdName}, ${slotsExpr}, ${isAsync ? 'async ' : ''}(cmd: string, ctrl: BotController): ${isAsync ? 'Promise<void>' : 'void'} => {`,
            );
        }
        if (isFallback) {
            lines.push(...startWelcomeLines('    '));
        }

        // Ввод сохраняется до действий и текста — как у шага: {{переменная}} в ответе
        // команды видит текущий ввод. Исходный регистр — originalUserCommand.
        if (cmd.saveTo && cmd.saveTo.trim()) {
            lines.push(`    ${userDataAccess(cmd.saveTo)} = ctrl.originalUserCommand ?? cmd;`);
        }

        // Инлайн действия
        if (cmd.actions) {
            for (const action of cmd.actions) {
                lines.push(...generateActionFunc(action, varNames, '    '));
            }
        }

        // Инлайн условия — обрабатываем targetNodeId для навигации
        if (cmd.conditions) {
            for (const cond of cmd.conditions) {
                let trueNavigation = null;
                let falseNavigation = null;
                if (cond.targetNodeId) {
                    const targetNode = doc.nodes.find((n) => n.id === cond.targetNodeId);
                    if (
                        targetNode &&
                        (targetNode.type === 'step' || targetNode.type === 'command')
                    ) {
                        trueNavigation = `ctrl.thisIntentName = '${escapeStr(targetNode.name || targetNode.id)}'`;
                    }
                }
                lines.push(
                    ...generateConditionFunc(
                        cond,
                        varNames,
                        '    ',
                        null,
                        null,
                        trueNavigation,
                        falseNavigation,
                        doc,
                        connectedBlocks,
                    ),
                );
            }
        }

        // Вызов связанных блоков (включая branch_true/branch_false от условий)
        const outgoingBlocks = findOutgoingBlocks(doc, cmd.id, connectedBlocks);
        lines.push(...generateOutgoingBlockCalls(outgoingBlocks, '    ', doc, connectedBlocks));

        // Текст (только если нет подключённых блоков с текстом)
        if (cmd.response && cmd.response.text && !hasTextFromBlocks(outgoingBlocks)) {
            lines.push(`    setText(ctrl, ${textExpr(cmd.response.text)});`);
        }
        if (cmd.response && cmd.response.tts) {
            lines.push(`    setTTS(ctrl, ${textExpr(cmd.response.tts)});`);
        }
        if (cmd.response && cmd.response.isEnd) {
            lines.push(`    ctrl.isEnd = true;`);
        }
        if (cmd.response && cmd.response.buttons) {
            lines.push(
                ...generateButtonCode(
                    cmd.response.buttons,
                    '    ',
                    cmd.response.shuffleButtons,
                    doc,
                ),
            );
        }
        if (cmd.response && cmd.response.card) {
            lines.push(...generateCardCode(cmd.response.card, '    ', doc));
        }
        if (cmd.response && cmd.response.emotion) {
            lines.push(`    ctrl.emotion = '${escapeStr(cmd.response.emotion)}';`);
        }

        // Навигация: найти следующий command/step в цепочке
        // Только если нет условий с targetNodeId (иначе условие само навигирует)
        const hasConditionWithTarget = (cmd.conditions || []).some((c) => c.targetNodeId);
        if (!hasConditionWithTarget) {
            const nextStep = findNextNonBlockNode(doc, cmd.id);
            if (nextStep) {
                lines.push(`    ctrl.thisIntentName = '${escapeStr(nextStep.name)}';`);
            }
        }

        if (cmdHandlerName) {
            lines.push(`}`);
            lines.push(`bot.addCommand(${cmdName}, ${slotsExpr}, ${cmdHandlerName}${isPattern});`);
        } else {
            lines.push(`}${isPattern});`);
        }
        lines.push(``);
    }

    // Приветствие и справка из настроек бота (в сценарии нет ноды welcome/help)
    if (settingsWelcome) {
        lines.push(
            `/** Приветствие из настроек бота: активируется на /start, «привет», «здравст» */`,
        );
        lines.push(`function ${welcomeHandlerName}(cmd: string, ctrl: BotController): void {`);
        if (settingsWelcome.text.trim()) {
            lines.push(`    setText(ctrl, ${textExpr(settingsWelcome.text)});`);
        }
        lines.push(...generateButtonCode(settingsWelcome.buttons, '    ', false, doc));
        lines.push(`}`);
        lines.push(
            `bot.addCommand(WELCOME_INTENT_NAME, ${welcomeSlotsExpr([])}, ${welcomeHandlerName});`,
        );
        lines.push(``);
    }
    if (settingsHelpText) {
        lines.push(`/** Справка из настроек бота: активируется на «помощь», «что ты умеешь» */`);
        lines.push(
            `bot.addCommand(HELP_INTENT_NAME, [...HELP_INTENT_SLOTS], (cmd: string, ctrl: BotController): void => {`,
        );
        lines.push(`    setText(ctrl, ${textExpr(settingsHelpText)});`);
        lines.push(`});`);
        lines.push(``);
    }

    // Регистрация шагов
    for (const node of doc.nodes) {
        if (node.type !== 'step') continue;
        const step = node;

        const isAsync =
            (step.actions || []).some((a) => a.type === 'http_request') ||
            blockNeedsAsync(step, doc, connectedBlocks);

        // Комментарий: описание шага
        const promptPreview = step.prompt?.text ? step.prompt.text.slice(0, 40) : '';
        const saveInfo = step.saveTo ? `, сохраняет в ${step.saveTo}` : '';
        lines.push(
            `/** Шаг "${escapeComment(step.name)}": ${promptPreview ? `"${escapeComment(promptPreview)}..."` : 'ожидание ввода'}${escapeComment(saveInfo)} */`,
        );
        const stepHandlerName = handlerNames.get(step.id);
        // Шаг возвращает false и пропускает запрос дальше (к командам), если это:
        // - начало диалога: новая сессия голосового ассистента (messageId 0) или /start —
        //   шаг, ожидавший ответ в прошлой сессии, не должен съедать запуск;
        // - нажатие кнопки с переходом: оно должно дойти до действия [go:N].
        const skipConditions = [
            'ctrl.messageId === 0',
            `(ctrl.userCommand ?? '').startsWith('${START_SLOT}')`,
        ];
        if (buttonActions.size > 0) {
            skipConditions.push(`(ctrl.userCommand ?? '').startsWith('${BUTTON_ACTION_PREFIX}')`);
        }
        const skipStepLine = `    if (${skipConditions.join(' || ')}) return false;`;
        const stepReturnType = 'void | false';
        if (stepHandlerName) {
            lines.push(
                `${isAsync ? 'async ' : ''}function ${stepHandlerName}(ctrl: BotController): ${isAsync ? 'Promise<void>' : 'void'} {`,
            );
        } else {
            lines.push(
                `bot.addStep('${escapeStr(step.name)}', ${isAsync ? 'async ' : ''}(ctrl: BotController): ${isAsync ? `Promise<${stepReturnType}>` : stepReturnType} => {`,
            );
            lines.push(skipStepLine);
        }

        // Шаг срабатывает на ответ пользователя: сначала сохраняем ответ и выполняем
        // действия, и только потом выводим текст шага — иначе {{переменная}} в тексте
        // подставлялась до записи и показывала прошлое значение (или undefined).
        // saveTo
        if (step.saveTo && step.saveTo.trim()) {
            // Fix: адаптеры приводят ctrl.userCommand к нижнему регистру для матчинга слотов,
            // поэтому «оригинальный» ввод нужно брать из ctrl.originalUserCommand —
            // иначе имена и email сохранялись бы искажёнными («Иван» -> «иван»).
            const saveExpr =
                step.saveAs === 'lowercase'
                    ? `(ctrl.userCommand ?? '').toLowerCase()`
                    : `ctrl.originalUserCommand ?? ctrl.userCommand ?? ''`;
            lines.push(`    ${userDataAccess(step.saveTo)} = ${saveExpr};`);
        }

        // Инлайн действия
        if (step.actions) {
            for (const action of step.actions) {
                lines.push(...generateActionFunc(action, varNames, '    '));
            }
        }

        // Текст — реакция на ответ
        if (step.prompt && step.prompt.text) {
            lines.push(`    setText(ctrl, ${textExpr(step.prompt.text)});`);
        }
        if (step.prompt && step.prompt.tts) {
            lines.push(`    setTTS(ctrl, ${textExpr(step.prompt.tts)});`);
        }
        if (step.prompt && step.prompt.buttons) {
            lines.push(
                ...generateButtonCode(step.prompt.buttons, '    ', step.prompt.shuffleButtons, doc),
            );
        }
        if (step.prompt) lines.push(...generateCardCode(step.prompt.card, '    ', doc));
        if (step.prompt && step.prompt.emotion) {
            lines.push(`    ctrl.emotion = '${escapeStr(step.prompt.emotion)}';`);
        }

        // Инлайн условия — обрабатываем targetNodeId для навигации
        if (step.conditions) {
            for (const cond of step.conditions) {
                let trueNavigation = null;
                let falseNavigation = null;
                if (cond.targetNodeId) {
                    const targetNode = doc.nodes.find((n) => n.id === cond.targetNodeId);
                    if (
                        targetNode &&
                        (targetNode.type === 'step' || targetNode.type === 'command')
                    ) {
                        trueNavigation = `ctrl.thisIntentName = '${escapeStr(targetNode.name || targetNode.id)}'`;
                    }
                }
                lines.push(
                    ...generateConditionFunc(
                        cond,
                        varNames,
                        '    ',
                        null,
                        null,
                        trueNavigation,
                        falseNavigation,
                        doc,
                        connectedBlocks,
                    ),
                );
            }
        }

        // Вызов связанных блоков (включая branch_true/branch_false от условий)
        const outgoingBlocks = findOutgoingBlocks(doc, step.id, connectedBlocks);
        lines.push(...generateOutgoingBlockCalls(outgoingBlocks, '    ', doc, connectedBlocks));

        // Навигация: найти следующий command/step в цепочке
        // Только если нет условий с targetNodeId
        const stepHasConditionWithTarget = (step.conditions || []).some((c) => c.targetNodeId);
        if (!stepHasConditionWithTarget) {
            const nextStepNode = findNextNonBlockNode(doc, step.id);
            if (nextStepNode) {
                lines.push(`    ctrl.thisIntentName = '${escapeStr(nextStepNode.name)}';`);
            }
        }

        if (stepHandlerName) {
            lines.push(`}`);
            lines.push(
                `bot.addStep('${escapeStr(step.name)}', ${isAsync ? 'async ' : ''}(ctrl: BotController): ${isAsync ? `Promise<${stepReturnType}>` : stepReturnType} => {`,
            );
            lines.push(skipStepLine);
            lines.push(`    ${isAsync ? 'await ' : ''}${stepHandlerName}(ctrl);`);
            lines.push(`});`);
        } else {
            lines.push(`});`);
        }
        lines.push(``);
    }

    if (!usedFallback) {
        // Fallback
        lines.push(
            `bot.addCommand(FALLBACK_COMMAND, [], ${welcomeIsAsync ? 'async ' : ''}(cmd: string, ctrl: BotController): ${welcomeIsAsync ? 'Promise<void>' : 'void'} => {`,
        );
        lines.push(...startWelcomeLines('    '));
        lines.push(
            `    setText(ctrl, '${escapeStr((doc.fallback && doc.fallback.text) || 'Извините, я вас не понял.')}');`,
        );
        lines.push(`});`);
        lines.push(``);
    }

    if (!useCloud) {
        // Хост и порт можно задать в flow.json (поля hostname/port). По умолчанию
        // 0.0.0.0:3000 — как в шаблонах create, чтобы проект работал в Docker/на сервере.
        const hostname = JSON.stringify(String(doc.hostname || '0.0.0.0'));
        const requestedPort = Number(doc.port);
        const port =
            Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
                ? requestedPort
                : 3000;
        lines.push(`bot.start(${hostname}, ${port});`);
        lines.push(``);
    }

    // Если useCloud — добавляем экспорт cloud function handler
    if (useCloud) {
        lines.push(``);
        lines.push(`// --- Yandex Cloud Function handler ---`);
        lines.push(`export const handler = async (event: Record<string, unknown>) => {`);
        // Тело с не-JSON Content-Type Cloud Functions присылает в base64
        // (isBase64Encoded: true) — декодируем, иначе JSON.parse получит мусор.
        lines.push(`    const rawBody = typeof event.body === 'string' ? event.body : '';`);
        // GET-запрос без тела: пустая строка, а не JSON-литерал '""' — иначе
        // ingress/challenge получает мусорное тело.
        lines.push(`    const content =`);
        lines.push(`        event.isBase64Encoded === true`);
        // Buffer, а не строка: ingress-хуки считают HMAC от исходных байтов.
        lines.push(`            ? Buffer.from(rawBody, 'base64')`);
        lines.push(`            : typeof event.body === 'string'`);
        lines.push(`              ? event.body`);
        lines.push(`              : event.body === undefined || event.body === null`);
        lines.push(`                ? ''`);
        lines.push(`                : JSON.stringify(event.body);`);
        lines.push(`    const headers = (event.headers ?? {}) as Record<string, unknown>;`);
        // IP клиента нужен middleware ipFilter: без него фильтр пропускает
        // все запросы (IP неизвестен → fail-open).
        lines.push(
            `    const requestContext = event.requestContext as { identity?: { sourceIp?: string } } | undefined;`,
        );
        lines.push(`    const clientIp = requestContext?.identity?.sourceIp;`);
        // HTTP-триггер Yandex Cloud Functions не передаёт готовый url:
        // путь и query-строка собираются из path/queryStringParameters.
        lines.push(
            `    const path = typeof event.path === 'string' && event.path ? event.path : '/';`,
        );
        lines.push(
            `    const query = event.queryStringParameters as Record<string, string> | undefined;`,
        );
        lines.push(`    const search = query ? new URLSearchParams(query).toString() : '';`);
        lines.push(`    const result = await bot.webhookEvent(content, headers, clientIp, {`);
        lines.push(
            `        method: typeof event.httpMethod === 'string' ? event.httpMethod : 'POST',`,
        );
        lines.push(`        url: path + (search ? '?' + search : ''),`);
        lines.push(`    });`);
        // Заголовки ingress-ack (challenge) главнее JSON; Content-Type
        // сравнивается без учёта регистра, иначе в ответе два ключа.
        lines.push(
            `    const responseHeaders: Record<string, string> = { ...(result.headers ?? {}) };`,
        );
        lines.push(
            `    if (!Object.keys(responseHeaders).some((name) => name.toLowerCase() === 'content-type')) {`,
        );
        lines.push(`        responseHeaders['Content-Type'] = 'application/json';`);
        lines.push(`    }`);
        lines.push(`    return {`);
        lines.push(`        statusCode: result.statusCode,`);
        lines.push(`        headers: responseHeaders,`);
        lines.push(
            `        body: typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? ''),`,
        );
        lines.push(`    };`);
        lines.push(`};`);
    }
    if (lines.some((line) => line.includes('readPath(ctrl.userData, ')))
        utilsImports.push('readPath');
    lines[utilsImportIndex] = `import { ${utilsImports.join(', ')} } from './utils';`;
    return lines.join('\n');
}

/**
 * Генерирует содержимое package.json с именем проекта и зависимостями.
 * @param {Object} doc — FlowDocument
 * @param {boolean} useCloud — добавить сборку и деплой Cloud Functions
 * @returns {string} JSON-строка package.json
 */
function generatePackageJson(doc, useCloud) {
    // Версия фреймворка, которым сгенерирован проект: сгенерированный код опирается
    // на его возможности (кнопки с переходом, inline-кнопки Telegram и т.д.)
    const dependencies = { umbot: UMBOT_VERSION };
    if (doc.database?.type === 'mongo') {
        dependencies.mongodb = require('../package.json').peerDependencies.mongodb;
    }
    const pkg = {
        name: utils.slugify(doc.name, { fallback: 'my-bot', separator: '-' }),
        version: doc.version || '1.0.0',
        main: './dist/index.js',
        scripts: { start: 'node ./dist/index.js', build: 'tsc' },
        dependencies,
        devDependencies: { typescript: '6.0.3', '@types/node': '24.13.4' },
        // Требование одинаково для create и from-flow (шаблон package.json.text).
        // Yandex Cloud Functions пока предоставляет только runtime nodejs22:
        // облачный бандл собирается с target node22, см. deployment.md.
        engines: { node: '>=24.0.0' },
    };
    if (useCloud) {
        pkg.scripts['build:cloud'] = 'npm run build && node ./scripts/bundle-cloud.js';
        pkg.scripts.deploy = 'npm run build:cloud && node ./scripts/deploy.js';
        pkg.devDependencies.esbuild = packageJson.devDependencies.esbuild;
    } else {
        // Бандл входит в обычную сборку: dist/index.js после неё — один файл
        // (обработчик + umbot). Node.js грузит его в разы быстрее сотен модулей
        // umbot из node_modules, поэтому каждый старт процесса (pm2 restart,
        // запуск контейнера) экономит ~100 мс на require. Цифры — deployment.md,
        // раздел «Холодный старт и сборка».
        pkg.scripts.build = 'tsc && node ./scripts/bundle.js';
        pkg.devDependencies.esbuild = packageJson.devDependencies.esbuild;
    }
    return JSON.stringify(pkg, null, 2);
}

/** Генерирует содержимое tsconfig.json для TypeScript-проекта. @returns {string} JSON-строка */
function generateTsConfig() {
    return JSON.stringify(
        {
            compilerOptions: {
                target: 'es2023',
                module: 'Node16',
                moduleResolution: 'Node16',
                strict: true,
                esModuleInterop: true,
                skipLibCheck: true,
                outDir: './dist',
                rootDir: './src',
                // С TypeScript 6.0 `types` по умолчанию пуст: без явного node
                // глобальный setTimeout резолвится из lib.es (возвращает number),
                // и сгенерированный utils.ts (`setTimeout(...).unref()`) не
                // компилируется. Шаблон `create` задаёт то же самое.
                types: ['node'],
            },
            include: ['src/**/*'],
        },
        null,
        2,
    );
}

/**
 * Генерирует содержимое scripts/bundle.js — esbuild-сборку dist/index.js в один файл.
 * Содержимое берётся из общего шаблона, который использует и шаблонный `create`,
 * чтобы оба пути генерации не разъезжались.
 * @returns {string} содержимое скрипта
 */
function generateBundleScript() {
    const file = __dirname + '/template/scripts/bundle.js.text';
    if (!utils.isFile(file)) {
        // package.json ссылается на scripts/bundle.js: без шаблона сборка
        // сгенерированного проекта падала бы на первом же npm run build.
        throw new Error(`Не найден шаблон ${file}. Переустановите umbot.`);
    }
    return utils.read(file);
}

function generateGitIgnore() {
    // Шаблон называется gitignore.text: файлы `.gitignore` npm вырезает из пакета.
    const file = __dirname + '/template/gitignore.text';
    if (utils.isFile(file)) {
        return utils.read(file);
    }
    // Пустой .gitignore молча отправил бы .env с токенами в git.
    throw new Error(`Не найден шаблон ${file}. Переустановите umbot.`);
}

/** Документация по подключению платформ (webhook, токены, проверка подписи). */
const PLATFORM_DOCS_URL = 'https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration';

/** Как подключить платформу: где взять токен и куда указать адрес вебхука. */
const PLATFORM_README = {
    alisa: {
        title: 'Алиса',
        env: 'ALISA_TOKEN',
        steps: [
            'Создайте навык в [консоли Яндекс Диалогов](https://dialogs.yandex.ru/developer).',
            'В настройках навыка («Backend» → «Webhook URL») укажите публичный адрес бота, например `https://ваш-домен/`.',
            'Токен `ALISA_TOKEN` не обязателен: он нужен только для загрузки картинок и звуков.',
        ],
    },
    marusia: {
        title: 'Маруся',
        env: 'MARUSIA_TOKEN',
        steps: [
            'Создайте скилл Маруси в кабинете разработчика VK.',
            'Укажите публичный адрес бота как Webhook URL скилла.',
            'Токен `MARUSIA_TOKEN` нужен только для загрузки картинок и звуков.',
        ],
    },
    smart_app: {
        title: 'Сбер SmartApp',
        env: 'SMARTAPP_TOKEN',
        steps: [
            'Создайте смартап в SmartMarket Studio.',
            'Укажите публичный адрес бота как Webhook смартапа.',
        ],
    },
    telegram: {
        title: 'Telegram',
        env: 'TELEGRAM_TOKEN',
        steps: [
            'Создайте бота у [@BotFather](https://t.me/botfather) и впишите токен в `TELEGRAM_TOKEN` в `.env`.',
            'Зарегистрируйте вебхук с секретом в папке проекта: `npx umbot webhook telegram https://ваш-домен/`. Команда вызовет `setWebhook` с `secret_token` и сохранит секрет в `.env`.',
        ],
    },
    vk: {
        title: 'ВКонтакте',
        env: 'VK_TOKEN',
        steps: [
            'В настройках сообщества включите сообщения и создайте ключ доступа — впишите его в `VK_TOKEN`.',
            'В разделе «Callback API» укажите публичный адрес бота и подтвердите сервер.',
        ],
    },
    max_app: {
        title: 'MAX',
        env: 'MAX_TOKEN',
        steps: [
            'Создайте бота на платформе MAX для партнёров и впишите токен в `MAX_TOKEN`.',
            'Подпишите бота на вебхук с секретом: `npx umbot webhook max https://ваш-домен/`. Секрет сохранится в `.env`.',
        ],
    },
    viber: {
        title: 'Viber',
        env: 'VIBER_TOKEN',
        steps: [
            'Создайте бота в [Viber Admin Panel](https://partners.viber.com) и впишите токен в `VIBER_TOKEN`.',
            'Установите вебхук с публичным адресом бота (метод `set_webhook` Viber API).',
        ],
    },
};

/**
 * Генерирует README.md проекта: как установить, настроить токены, запустить и подключить платформы.
 * @param {Object} doc — FlowDocument
 * @param {boolean} useCloud — проект для Yandex Cloud Functions
 * @param {String[]} httpEnvNames — http env имена
 * @returns {string} содержимое README.md
 */
function generateReadme(doc, useCloud, httpEnvNames = []) {
    const platforms = getEffectivePlatforms(doc).filter(
        // Только собственные ключи: ключ __proto__ из flow.json иначе проходит
        // через унаследованное Object.prototype и роняет generateReadme
        (p) => Object.hasOwn(PLATFORM_README, p),
    );
    // hostname из недоверенного flow.json вычищается так же, как имя: без этого
    // значение разрывало inline-код README и вставляло произвольные markdown-ссылки
    const hostname = String(doc.hostname || '0.0.0.0')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[#*`_[\]]/g, '');
    const requestedPort = Number(doc.port);
    const port =
        Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
            ? requestedPort
            : 3000;
    const out = [];
    // Имя из недоверенного flow.json: без вычищенных переводов строк и разметки
    // name с '\n## injected' дописывал бы в README свои заголовки
    out.push(
        `# ${String(doc.name ?? '')
            .replace(/[\r\n]+/g, ' ')
            .replace(/[#*`_[\]]/g, '')}`,
    );
    out.push('');
    out.push(
        'Бот сгенерирован из flow.json командой `umbot create from-flow` ([umbot](https://github.com/max36895/umbot)). ' +
            'Логика бота — в `src/index.ts`.',
    );
    out.push('');
    out.push('## 1. Установка');
    out.push('');
    out.push('Нужен [Node.js](https://nodejs.org) версии 24 или новее.');
    out.push('');
    out.push('```bash');
    out.push('npm install');
    out.push('```');
    out.push('');
    out.push('## 2. Токены');
    out.push('');
    out.push(
        'Токены платформ хранятся в файле `.env` (он не попадает в git). Впишите значения после «=»:',
    );
    out.push('');
    for (const p of platforms) {
        out.push(`- \`${PLATFORM_README[p].env}\` — ${PLATFORM_README[p].title}`);
    }
    if (platforms.length === 0) {
        out.push('- платформы в flow.json не выбраны — добавьте нужные токены вручную');
    }
    out.push('');
    if (httpEnvNames.length > 0) {
        out.push(
            'HTTP-запросы сценария читают только перечисленные переменные `HTTP_*` (сначала непустое значение из `.env`, затем окружение процесса):',
        );
        out.push('');
        for (const name of httpEnvNames) {
            out.push(`- \`${name}\``);
        }
        out.push('');
    }
    if (useCloud) {
        out.push('## 3. Деплой в Yandex Cloud Functions');
        out.push('');
        if (doc.database?.type === 'file') {
            out.push(
                '**Внимание:** FileAdapter не сохраняет userData и шаги между экземплярами функции. ' +
                    'В `src/index.ts` перед подключением адаптера оставлен комментарий: замените FileAdapter ' +
                    'на внешнюю БД, например MongoAdapter. Перенос файлов в `/tmp` проблему не решает.',
            );
            out.push('');
        }
        out.push(
            'Установите и авторизуйте [yc CLI](https://yandex.cloud/ru/docs/cli/quickstart), создайте функцию с именем из `serverless.yml`, затем:',
        );
        out.push('');
        out.push('```bash');
        out.push('npm run deploy');
        out.push('```');
        out.push('');
        out.push(
            '`npm run build:cloud` проверяет типы и собирает код функции вместе с umbot в `dist/cloud/index.js`. ' +
                '`npm run deploy` вызывает эту сборку, затем отправляет файл и npm-манифесты в Cloud Functions.',
        );
        out.push('');
        out.push(
            'Сделайте функцию публичной (или подключите API Gateway) — её HTTPS-адрес и есть адрес бота для платформ.',
        );
    } else {
        out.push('## 3. Сборка и запуск');
        out.push('');
        out.push('```bash');
        out.push('npm run build');
        out.push('npm start');
        out.push('```');
        out.push('');
        out.push(
            '`npm run build` компилирует TypeScript и собирает esbuild-бандл: после сборки ' +
                '`dist/index.js` — один файл с кодом бота и umbot, он стартует быстрее ' +
                'рассыпанного варианта (важно для перезапусков pm2 и контейнеров Docker).',
        );
        out.push('');
        out.push(
            `Бот слушает \`http://${hostname}:${port}/\` (адрес и порт задаются полями \`hostname\`/\`port\` во flow.json). ` +
                `Проверка работы: \`http://${hostname}:${port}/health\`.`,
        );
        out.push('');
        out.push(
            'Платформы обращаются к боту только по публичному HTTPS-адресу. На сервере поставьте перед ботом ' +
                'reverse proxy с SSL (например, nginx), для проверки на своём компьютере подойдёт туннель: ' +
                `\`ngrok http ${port}\` — он выдаст адрес вида \`https://xxxx.ngrok-free.app\`.`,
        );
    }
    out.push('');
    out.push('## 4. Подключение платформ');
    out.push('');
    for (const p of platforms) {
        out.push(`### ${PLATFORM_README[p].title}`);
        out.push('');
        PLATFORM_README[p].steps.forEach((step, i) => out.push(`${i + 1}. ${step}`));
        out.push('');
    }
    out.push(
        `Подробно о каждой платформе и о проверке подписи вебхука (обязательно для продакшена) — в [документации umbot](${PLATFORM_DOCS_URL}).`,
    );
    out.push('');
    out.push('## Повторная генерация');
    out.push('');
    out.push(
        'После изменения сценария в редакторе выполните `umbot create from-flow <flow.json> --output <эта папка> --force`: ' +
            'файлы проекта перезапишутся, а заполненные значения в `.env` сохранятся.',
    );
    out.push('');
    return out.join('\n');
}

/**
 * Генерирует src/utils.ts с setText, setTTS, fetchWithTimeout и — если запросы используют
 * `{{env.NAME}}` — хелпером env().
 * @param {{needsEnv?: boolean, envNames?: string[]}} [options] — нужен ли хелпер env() и имена переменных из flow
 * @returns {string} содержимое файла
 */
function generateUtils(options = {}) {
    const allowedEnvNames = (options.envNames || []).filter(isScenarioEnvName);
    const envHelper = options.needsEnv
        ? `
/** Переменные из .env проекта: файл читается один раз при запуске тем же разбором, что в umbot. */
const envFile = loadEnvFile('./.env').data ?? {};
/** Имена переменных, на которые ссылается flow.json: env() читает только их. */
const scenarioEnvNames = new Set(${JSON.stringify(allowedEnvNames)});

/**
 * Значение переменной окружения для HTTP-запросов сценария: только имена с префиксом
 * HTTP_ из flow.json. Сначала непустое значение из .env (его пишет генератор), затем
 * окружение процесса (Docker, serverless). Пустая строка — переменная не задана.
 */
export function env(name: string): string {
    if (!scenarioEnvNames.has(name)) return '';
    return envFile[name] || process.env[name] || '';
}
`
        : '';
    return `import { BotController${options.needsEnv ? ', loadEnvFile' : ''} } from 'umbot';
${envHelper}
/** Плоские ключи имеют приоритет над полями JSON. */
export function readPath(data: object, key: string): unknown {
    if (Object.hasOwn(data, key)) return (data as Record<string, unknown>)[key];
    let value: unknown = data;
    for (const field of key.split('.')) {
        if (field === '__proto__' || field === 'prototype' || field === 'constructor' ||
            !value || typeof value !== 'object' || !Object.hasOwn(value, field)) return undefined;
        value = (value as Record<string, unknown>)[field];
    }
    return value;
}

/**
 * Установить текст ответа. Если текст уже задан — добавляет через \\n.
 */
export function setText(ctrl: BotController, text: string): void {
    if (ctrl.text) {
        ctrl.text += \`\\n\${text}\`;
    } else {
        ctrl.text = text;
    }
}

/**
 * Сравнить значения условия как строки: шаг сохраняет ввод строкой ('42'),
 * а rand и числа из flow.json — числом (42); строгое === считало бы их разными.
 */
export function isEqual(a: unknown, b: unknown): boolean {
    return String(a ?? '') === String(b ?? '');
}

/**
 * Установить TTS. Если TTS уже задан — добавляет через пробел.
 */
export function setTTS(ctrl: BotController, text: string): void {
    if (ctrl.tts) {
        ctrl.tts += \` \${text}\`;
    } else {
        ctrl.tts = text;
    }
}

/** Статусы, у которых ответ не может иметь тела (конструктор Response их отклонил бы). */
const NULL_BODY_STATUSES = [204, 205, 304];
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const HTTP_ADDRESS_PATTERN = ${HTTP_ADDRESS_PATTERN};

/** Читает уже распакованное тело с ограничением буфера в байтах. */
async function readHttpBody(body: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
    const reader = body.getReader();
    let bytes = new Uint8Array(0);
    let received = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                return bytes.subarray(0, received);
            }
            const size = received + value.byteLength;
            if (size > MAX_RESPONSE_BYTES) {
                reader.cancel().catch(() => undefined);
                throw new Error('Ответ HTTP превышает предел ' + MAX_RESPONSE_BYTES + ' байт.');
            }
            if (size > bytes.byteLength) {
                const buffer = new Uint8Array(
                    Math.min(MAX_RESPONSE_BYTES, Math.max(size, bytes.byteLength * 2)),
                );
                buffer.set(bytes);
                bytes = buffer;
            }
            bytes.set(value, received);
            received = size;
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * Выполнить HTTP-запрос с ограничением по времени, чтобы обработчик бота не зависал на внешнем API.
 * Таймаут покрывает и заголовки, и чтение тела: сервер, который сразу отдал заголовки
 * и медленно отдаёт тело, не задержит ответ бота дольше timeoutMs.
 */
export async function fetchWithTimeout(
    url: string | readonly [address: string, suffix: string],
    init: RequestInit = {},
    timeoutMs = 2000,
): Promise<Response> {
    if (typeof url !== 'string') {
        const [address, suffix] = url;
        // Значение из .env проверяется отдельно от пути и параметров сценария.
        const parsed = HTTP_ADDRESS_PATTERN.test(address) && URL.parse(address);
        if (!parsed || parsed.username || parsed.password) {
            throw new Error('В HTTP_* указан некорректный адрес сервера.');
        }
        url = address + suffix;
    }
    const controller = new AbortController();
    // unref(): таймер не должен удерживать процесс при завершении,
    // если в этот момент больше нет активных запросов.
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs).unref();

    try {
        const signal = init.signal
            ? AbortSignal.any([controller.signal, init.signal])
            : controller.signal;
        const response = await fetch(url, { ...init, signal, redirect: 'manual' });
        // Тело читаем здесь, пока таймер активен: после выхода из функции
        // чтение тела уже ничем не ограничено.
        const body = !response.body || NULL_BODY_STATUSES.includes(response.status)
            ? null
            : await readHttpBody(response.body);
        return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
    } finally {
        clearTimeout(timeoutId);
    }
}
`;
}

/**
 * Точка входа генератора. Читает JSON, валидирует, генерирует все файлы и записывает на диск.
 * @param {string} flowJsonPath — путь к flow.json
 * @param {string} outputPath — путь к выходной директории проекта
 * @param {{useCloud?: boolean, force?: boolean}} [options] — флаги генерации
 * @throws {Error} при невалидном JSON, отсутствии обязательных полей, пути-не-папке
 * или непустой выходной папке без --force
 */
function generateFromFlow(flowJsonPath, outputPath, options = {}) {
    if (!fs.existsSync(flowJsonPath)) {
        throw new Error(`Файл не найден: ${flowJsonPath}`);
    }

    const content = fs.readFileSync(flowJsonPath, 'utf8').replace(/^\uFEFF/, '');
    let doc;
    try {
        doc = JSON.parse(content);
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(`Ошибка парсинга JSON: ${message}`, { cause: e });
    }

    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw new Error('flow.json должен быть JSON-объектом');
    }
    if (!doc.name) throw new Error('В JSON отсутствует поле "name"');
    if (!doc.nodes || !Array.isArray(doc.nodes)) {
        throw new Error('В JSON отсутствует поле "nodes"');
    }

    const schemaErrors = validateFlowDocument(doc);
    if (schemaErrors.length) {
        throw new Error(`Некорректный flow.json: ${schemaErrors.join('; ')}`);
    }

    if (!doc.edges || !Array.isArray(doc.edges)) doc.edges = [];
    // Без приветствия в flow.json бот не придумывает своё: старт диалога уходит в fallback,
    // как показывает превью редактора
    if (!doc.welcome) doc.welcome = { text: '', buttons: [] };
    if (!doc.fallback) doc.fallback = { text: 'Извините, я вас не понял.' };
    if (!doc.platforms || !Array.isArray(doc.platforms)) doc.platforms = ['telegram'];
    if (!doc.database) doc.database = { type: 'file', config: {} };
    else if (doc.database.type === undefined) doc.database.type = 'file';

    // Секреты из http_request переносятся в .env до генерации кода: в src/index.ts
    // (включая комментарии с URL) остаются только ссылки env('…').
    const httpEnv = extractHttpSecrets(doc);

    // Частые поля, которые генератор не читает: предупреждаем до записи проекта,
    // чтобы данные не исчезали молча при «валидном» flow.json.
    const warnings = collectUnsupportedFieldWarnings(doc);
    for (const node of doc.nodes) {
        if ((node.type === 'command' || node.type === 'step') && node.saveTo) {
            if (!isValidJSIdentifier(node.saveTo)) {
                warnings.push(
                    `Блок "${sanitizeLogValue(node.name)}": имя переменной "${sanitizeLogValue(node.saveTo)}" не является валидным JS-идентификатором. Используйте только латиницу, цифры, _ и .`,
                );
            }
        }
        if (node.actions) {
            for (const action of node.actions) {
                if (action.field && !isValidJSIdentifier(action.field)) {
                    warnings.push(
                        `Блок "${sanitizeLogValue(node.name)}": имя переменной "${sanitizeLogValue(action.field)}" не является валидным JS-идентификатором.`,
                    );
                }
            }
        }
    }
    if (warnings.length > 0) {
        console.warn('\n⚠️ Предупреждения:');
        warnings.forEach((w) => console.warn(`  - ${w}`));
        console.log('');
    }

    if (fs.existsSync(outputPath)) {
        const stats = fs.statSync(outputPath);
        if (!stats.isDirectory()) {
            throw new Error(
                `Путь для генерации уже существует и не является папкой: ${outputPath}`,
            );
        }

        const entries = fs.readdirSync(outputPath);
        if (entries.length > 0 && !options.force) {
            throw new Error(
                `Папка для генерации не пустая: ${outputPath}. Укажите --force, чтобы перезаписать файлы.`,
            );
        }
    } else {
        fs.mkdirSync(outputPath, { recursive: true });
    }

    // .env пишется после файлов проекта: ссылку проверяем до первой записи,
    // иначе отказ оставляет полуготовый проект.
    const envPath = path.join(outputPath, '.env');
    // Проверка без existsSync: висячая ссылка для existsSync выглядит отсутствующей,
    // и запись по ней создала бы файл за пределами проекта.
    if (utils.isSymlink(envPath)) {
        throw new Error(`Файл "${envPath}" является символической ссылкой — запись отклонена.`);
    }
    if (fs.existsSync(envPath) && !utils.isFile(envPath)) {
        throw new Error(`Путь "${envPath}" должен указывать на обычный файл.`);
    }

    const srcDir = path.join(outputPath, 'src');

    // Транзакционная запись: при ошибке на любом файле (права, место, симлинк,
    // шаблон) ранее перезаписанные файлы возвращаются, новые удаляются.
    const fileBackups = new Map();
    const createdDirs = [];
    const trackFile = (file) => {
        if (fileBackups.has(file)) return;
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) {
            fileBackups.set(file, { kind: 'missing' });
        } else if (stat.isFile()) {
            fileBackups.set(file, {
                kind: 'file',
                content: fs.readFileSync(file),
                mode: stat.mode,
            });
        } else {
            fileBackups.set(file, { kind: 'other' });
        }
    };
    const writeFile = (root, file, content) => {
        trackFile(file);
        utils.writeProjectFile(root, file, content);
    };
    const ensureDir = (root, dir) => {
        const existed = fs.existsSync(dir);
        utils.ensureDir(root, dir);
        if (!existed) createdDirs.push(dir);
    };
    const rollbackWrites = () => {
        const failures = [];
        for (const [file, backup] of [...fileBackups.entries()].reverse()) {
            try {
                if (backup.kind === 'file') {
                    utils.writeProjectFile(outputPath, file, backup.content);
                    if (process.platform !== 'win32') {
                        fs.chmodSync(file, backup.mode);
                    }
                } else if (backup.kind === 'missing') {
                    fs.rmSync(file, { force: true });
                }
            } catch (error) {
                failures.push(error);
            }
        }
        for (const dir of createdDirs.reverse()) {
            try {
                fs.rmdirSync(dir);
            } catch {
                // Каталог мог остаться непустым из-за параллельной записи — не трогаем.
            }
        }
        if (failures.length) {
            console.warn(
                `Не удалось полностью откатить файлы проекта: ${failures.map((e) => e.message).join('; ')}`,
            );
        }
    };

    try {
        ensureDir(outputPath, srcDir);

        writeFile(
            outputPath,
            path.join(srcDir, 'index.ts'),
            generateIndexTs(doc, options.useCloud),
        );
        writeFile(
            outputPath,
            path.join(srcDir, 'utils.ts'),
            generateUtils({ needsEnv: httpEnv.envNames.length > 0, envNames: httpEnv.envNames }),
        );
        writeFile(
            outputPath,
            path.join(outputPath, 'package.json'),
            generatePackageJson(doc, !!options.useCloud),
        );
        writeFile(outputPath, path.join(outputPath, 'tsconfig.json'), generateTsConfig());
        writeFile(outputPath, path.join(outputPath, '.gitignore'), generateGitIgnore());
        // Облачный проект собирает бандл только при деплое (scripts/bundle-cloud.js),
        // обычный — сразу в npm run build: dist/index.js после сборки — один файл.
        if (!options.useCloud) {
            const scriptsDir = path.join(outputPath, 'scripts');
            ensureDir(outputPath, scriptsDir);
            writeFile(outputPath, path.join(scriptsDir, 'bundle.js'), generateBundleScript());
        }
        writeFile(
            outputPath,
            path.join(outputPath, 'README.md'),
            generateReadme(doc, !!options.useCloud, httpEnv.envNames),
        );

        // Генерация .env файла если есть токены. ALISA_TOKEN — каноническое имя
        // для Алисы; YANDEX_TOKEN поддерживается через fallback в AppContext.
        const tokens =
            doc.tokens && typeof doc.tokens === 'object' && !Array.isArray(doc.tokens)
                ? doc.tokens
                : {};
        // Поддержка двух форматов tokens:
        //   - плоский: { telegram: "abc123" }
        //   - вложенный (как в README): { telegram: { token: "abc123" } }
        const getTokenValue = (v) => {
            if (!v) return '';
            // Переводы строк в значении позволили бы дописать в .env произвольные
            // переменные, поэтому они вычищаются из токена.
            if (typeof v === 'string') return v.trim().replace(/[\r\n]+/g, '');
            if (typeof v === 'object' && typeof v.token === 'string')
                return v.token.trim().replace(/[\r\n]+/g, '');
            return '';
        };
        // Ключ tokens — имя env-переменной. Белый список не даёт недоверенному flow
        // внедрить NODE_OPTIONS, NODE_TLS_REJECT_UNAUTHORIZED или чужой webhook-секрет.
        const tokenEntries = [];
        for (const [platform, tokenRaw] of Object.entries(tokens)) {
            const envName = Object.hasOwn(PLATFORM_TOKEN_ENV_NAMES, platform)
                ? PLATFORM_TOKEN_ENV_NAMES[platform]
                : null;
            if (!envName) {
                console.warn(
                    `  .env: ключ tokens.${sanitizeLogValue(platform)} не соответствует платформе и пропущен.`,
                );
                continue;
            }
            const value = getTokenValue(tokenRaw);
            if (value !== '') {
                tokenEntries.push({ envName, value: utils.formatEnvValue(value) });
            }
        }
        // .env создаётся всегда: переменные токенов выбранных платформ (пустые, если токена
        // нет во flow.json) — пользователь вписывает токен в готовый файл, а не создаёт его сам.
        // Существующий .env не перезаписывается: пользовательские значения сохраняются,
        // недостающие переменные дописываются, пустые — заполняются токеном из flow.json.
        const platformEntries = getEffectivePlatforms(doc)
            .filter((platform) => Object.hasOwn(PLATFORM_TOKEN_ENV_NAMES, platform))
            .map((platform) => ({ envName: PLATFORM_TOKEN_ENV_NAMES[platform], value: '' }));
        const mongoEntries =
            doc.database && doc.database.type === 'mongo'
                ? getMongoCredentialEntries(doc.database.config || {})
                : [];
        trackFile(path.join(outputPath, '.env'));
        const envResult = utils.mergeEnvFile(path.join(outputPath, '.env'), [
            ...tokenEntries,
            ...platformEntries,
            ...httpEnv.secrets,
            ...mongoEntries,
            ...httpEnv.envNames.map((envName) => ({ envName, value: '' })),
        ]);
        if (envResult.created) {
            console.log('  .env');
        } else if (envResult.added.length > 0 || envResult.filled.length > 0) {
            console.warn(
                `  .env: обновлены переменные (${[...envResult.added, ...envResult.filled].join(', ')}), ` +
                    'непустые значения не изменены.',
            );
        } else if (tokenEntries.length > 0) {
            console.log('  .env уже существует — токены из flow.json не перезаписаны.');
        }
        const mongoNames = new Set(mongoEntries.map((entry) => entry.envName));
        const writtenMongo = [...envResult.added, ...envResult.filled].filter((name) =>
            mongoNames.has(name),
        );
        if (writtenMongo.length > 0) {
            console.warn(
                `  .env: записаны креды MongoDB (${writtenMongo.join(', ')}). ` +
                    'Храните их только в .env (он в .gitignore), в flow.json — лишь черновик.',
            );
        }

        // Генерация для Yandex Cloud Functions
        if (options.useCloud) {
            const cloudFunctionName = getCloudFunctionName(doc.name);
            // Функция получает только имена, которые читает приложение: весь .env
            // в версии функции хранится открытым текстом. Своё имя добавляется
            // в extraEnv сгенерированного scripts/deploy.js.
            const cloudEnvList = [
                ...new Set([
                    ...KNOWN_ENV_NAMES,
                    ...tokenEntries.map((entry) => entry.envName),
                    ...platformEntries.map((entry) => entry.envName),
                    ...httpEnv.secrets.map((entry) => entry.envName),
                    ...httpEnv.envNames,
                ]),
            ];
            const serverlessYml = `# СПРАВОЧНЫЙ ФАЙЛ: описывает целевую конфигурацию функции в Yandex Cloud.
# Деплой выполняется командой 'npm run deploy' (scripts/deploy.js через yc CLI),
# которая собирает аргументы сама и НЕ читает этот файл. Правки сюда эффекта
# не дают — меняйте scripts/deploy.js или переменные в .env.
# runtime nodejs22 — единственный поддерживаемый Node-рантайм Cloud Functions;
# проект требует Node 24 локально (engines), облачный бандл собирается под node22.
functions:
  - name: ${cloudFunctionName}
    runtime: nodejs22
    entrypoint: ${CLOUD_ENTRY}.handler
    memory: 128m
    environment:
${cloudEnvList.map((envName) => `      ${envName}: "\${env:${envName}}"`).join('\n')}
# scripts/deploy.js передаёт в --environment только перечисленные выше имена:
# остальные переменные .env в версию функции не попадают. Значения хранятся
# открытым текстом и видны всем с доступом к функции в консоли облака.
# Для продакшена храните токены в Yandex Lockbox и подключите секрет к функции
# (yc serverless function version create ... --secret ...), убрав их из .env.
`;
            writeFile(outputPath, path.join(outputPath, 'serverless.yml'), serverlessYml);
            console.log('  serverless.yml');

            // Архив функции формируется из отдельной staging-папки, поэтому .env, исходники,
            // node_modules и история Git физически не могут попасть в версию функции.
            writeFile(
                outputPath,
                path.join(outputPath, '.ymlignore'),
                '.env\nnode_modules\n.git\n.github\ntests\nsrc\n*.log\n',
            );
            const scriptsDir = path.join(outputPath, 'scripts');
            ensureDir(outputPath, scriptsDir);
            const bundleScript = `'use strict';
const path = require('node:path');
const { buildSync } = require('esbuild');

buildSync({
    absWorkingDir: path.join(__dirname, '..'),
    entryPoints: ['dist/index.js'],
    outfile: '${CLOUD_ENTRY}.js',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    minifySyntax: true,
    minifyWhitespace: true,
    // keepNames добавляет вызовы Object.defineProperty при создании объектов запроса.
    // Опциональные зависимости загружает Node.js. RE2 содержит нативный модуль.
    external: ['mongodb', 're2'],
});
`;
            writeFile(outputPath, path.join(scriptsDir, 'bundle-cloud.js'), bundleScript);
            // deployScript — template literal: escape-последовательности в регулярках
            // генерата пишутся с двойным обратным слешем, иначе `\n` станет настоящим
            // переводом строки внутри регулярки и deploy.js упадёт с SyntaxError.
            const deployScript = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const envPath = path.join(root, '.env');
// Значения .env попадают в аргументы командной строки, а при shell:true (Windows)
// Node склеивает команду и аргументы в одну строку без экранирования —
// спецсимволы (&, |, ^, кавычки, переводы строк) из значения исполнялись бы
// оболочкой. '%' вырезаем, а не удваиваем: в режиме командной строки (cmd /c,
// без пакетного файла) %% НЕ раскрывается в литеральный % — это семантика
// batch-файлов; замерено на Node 24/win10: %PATH% и %%PATH% раскрываются
// одинаково, унося значения переменных окружения машины в аргументы деплоя.
// Вырезание закрывает утечку; затронутые переменные помечаем warn'ом, чтобы
// вырезание не было молчаливым — легитимное значение с % заметят сразу.
const sanitizeEnvValue = (value) => {
    const clean = String(value)
        .replace(/[\\r\\n\\0]/g, '')
        .replace(/[\\u0000-\\u001f\\u007f]/g, '');
    // Кавычки и % опасны только для shell:true (cmd.exe на Windows): там они
    // вырезаются. На POSIX аргументы передаются без shell и кавычки/% — часть значения.
    return process.platform === 'win32' ? clean.replace(/"/g, '').replace(/%/g, '') : clean;
};
// Автономный скрипт использует тот же разбор значения, что и loadEnvFile.
${parseEnvValue.toString()}
// Имена, которые получает версия функции. Список собран генератором: токены
// платформ, секреты http_request и известные переменные umbot. Передавать весь
// .env нельзя — в версии функции значения хранятся открытым текстом.
const allowedEnv = new Set(${JSON.stringify(cloudEnvList)});
// Свою переменную, не попавшую в список, добавьте сюда: например ['MY_API_KEY'].
const extraEnv = new Set([]);
const environment = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf8').split(/\\r?\\n/).map((line) => line.trim())
          .map((line) => line.replace(/^export\\s+/, ''))
          .filter((line) => line && !line.startsWith('#')).map((line) => {
              const eq = line.indexOf('=');
              if (eq === -1) return line;
              const name = line.slice(0, eq).trim();
              // Имя проверяем наравне со значением: cmd.exe раскрывает %VAR%
              // внутри кавычек — имя с % утекло бы в командную строку yc вместе
              // со значениями переменных машины (видны в логах CI).
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
                  console.warn('[deploy] ' + name + ': некорректное имя переменной — ' +
                      'пара НЕ передана в --environment (допустимы латиница, цифры, _).');
                  return null;
              }
              const raw = parseEnvValue(line.slice(eq + 1));
              // Пустое значение фреймворк при чтении .env тоже пропускает.
              if (!raw) return null;
              if (!allowedEnv.has(name) && !extraEnv.has(name)) {
                  console.warn('[deploy] ' + name + ': переменная не входит в список функции — ' +
                      'не передана (добавьте её в extraEnv в scripts/deploy.js).');
                  return null;
              }
              const sanitized = sanitizeEnvValue(raw);
              if (sanitized !== raw) {
                  console.warn('[deploy] ' + name + ': вырезаны символы, ' +
                      'недопустимые в аргументах командной строки' +
                      (process.platform === 'win32' ? ' Windows (%, кавычки, управляющие)' : ' (управляющие)') +
                      '. Проверьте значение переменной.');
              }
              // yc CLI разделяет пары --environment запятыми: запятая внутри
              // значения разрезала бы переменную на две битые. Такую переменную
              // пропускаем с явным предупреждением, а не портим молча.
              if (sanitized.includes(',')) {
                  console.warn('[deploy] ' + name + ': значение содержит запятую — ' +
                      'переменная НЕ передана в --environment (yc делит пары по запятым). ' +
                      'Уберите запятую из значения или задайте переменную в консоли облака.');
                  return null;
              }
              return name + '=' + sanitized;
          }).filter((line) => line !== null).join(',')
    : '';
// Yandex Cloud Functions пока предоставляет только nodejs22 (проект требует
// Node 24 локально — engines); когда появится nodejs24, замените здесь и в serverless.yml.
const args = ['serverless', 'function', 'version', 'create',
    '--function-name', '${cloudFunctionName}', '--runtime', 'nodejs22',
    '--entrypoint', '${CLOUD_ENTRY}.handler', '--memory', '128m',
    '--execution-timeout', '10s'];
if (environment) args.push('--environment', environment);
// На Windows spawnSync использует cmd.exe: аргументы оборачиваются в двойные
// кавычки (для cmd внутри кавычек & | <> ^ литеральны), что также чинит пути
// и значения с пробелами. На POSIX shell не используется — spawnSync
// передаёт аргументы как есть.
const useShell = process.platform === 'win32';
const quoteArg = (arg) => (useShell ? '"' + String(arg).replace(/"/g, '') + '"' : String(arg));
// С shell:true команда передаётся одной строкой: массив аргументов вместе с
// shell Node 24 помечает устаревшим (DEP0190) — он всё равно склеивал их без экранирования.
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'umbot-deploy-'));
try {
    const entry = path.join(stage, '${CLOUD_ENTRY}.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.copyFileSync(path.join(root, '${CLOUD_ENTRY}.js'), entry);
    for (const file of ['package.json', 'package-lock.json']) {
        const source = path.join(root, file);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(stage, file));
    }
    args.push('--source-path', stage);
    const result = useShell
        ? spawnSync(['yc', ...args.map(quoteArg)].join(' '), { stdio: 'inherit', shell: true })
        : spawnSync('yc', args, { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
} finally {
    fs.rmSync(stage, { recursive: true, force: true });
}
`;
            writeFile(outputPath, path.join(scriptsDir, 'deploy.js'), deployScript);
        }
    } catch (error) {
        rollbackWrites();
        throw error;
    }

    console.log(`Проект успешно создан в / Project created successfully at: ${outputPath}`);
    console.log(`Файлы / Files:`);
    console.log(`  src/index.ts`);
    console.log(`  src/utils.ts`);
    console.log(`  package.json`);
    console.log(`  tsconfig.json`);
    console.log(`  README.md`);
    if (!options.useCloud) console.log(`  scripts/bundle.js`);
    console.log('');
    console.log('Дальше / Next steps:');
    console.log(`  cd ${outputPath}`);
    console.log('  npm install');
    console.log('  впишите токены платформ в .env / fill in platform tokens in .env');
    console.log(options.useCloud ? '  npm run deploy' : '  npm run build && npm start');
    console.log(
        'Подробности (публичный адрес, подключение платформ) — в README.md / Details (public URL, platform setup) — see README.md',
    );
    if (options.useCloud && doc.database.type === 'file') {
        console.warn(
            'Проект создан, но FileAdapter не подходит для Yandex Cloud Functions: userData и шаги ' +
                'не сохраняются между экземплярами функции. В src/index.ts перед bot.use(new FileAdapter()) ' +
                'оставлен комментарий. Подключите внешнюю БД, например MongoAdapter; /tmp не обеспечивает сохранность данных.',
        );
    }
}

/**
 * Проверяет поля кнопки, которые генератор читает как строки.
 * @param {unknown} button Кнопка
 * @param {string} where Путь поля в сообщении об ошибке
 * @param {string[]} errors Массив ошибок
 * @returns {void}
 */
function validateButtonItem(button, where, errors) {
    if (!button || typeof button !== 'object' || Array.isArray(button)) {
        errors.push(`${where}: кнопка должна быть объектом`);
        return;
    }
    for (const field of ['title', 'url', 'type']) {
        const value = button[field];
        if (value !== undefined && value !== null && typeof value !== 'string') {
            errors.push(`${where}.${field}: должно быть строкой`);
        }
    }
    if (
        typeof button.type === 'string' &&
        button.type !== '' &&
        !['action', 'link'].includes(button.type)
    ) {
        errors.push(`${where}.type: ожидается action или link`);
    }
    if (
        button.options !== undefined &&
        button.options !== null &&
        (typeof button.options !== 'object' || Array.isArray(button.options))
    ) {
        errors.push(`${where}.options: должно быть объектом`);
    }
}

/**
 * Проверяет массив кнопок и типы полей каждой кнопки.
 * @param {unknown} buttons Массив кнопок
 * @param {string} where Путь поля в сообщении об ошибке
 * @param {string[]} errors Массив ошибок
 * @returns {void}
 */
function validateButtonList(buttons, where, errors) {
    if (buttons === undefined || buttons === null) {
        return;
    }
    if (!Array.isArray(buttons)) {
        errors.push(`Поле \`${where}\` должно быть массивом`);
        return;
    }
    buttons.forEach((button, idx) => validateButtonItem(button, `${where}[${idx}]`, errors));
}

/**
 * Проверяет объект карточки: заголовок, тип и список изображений.
 * @param {unknown} card Объект карточки
 * @param {string} where Путь поля в сообщении об ошибке
 * @param {string[]} errors Массив ошибок
 * @returns {void}
 */
function validateCardFields(card, where, errors) {
    if (card === undefined || card === null) {
        return;
    }
    if (typeof card !== 'object' || Array.isArray(card)) {
        errors.push(`Поле \`${where}\` должно быть объектом`);
        return;
    }
    for (const field of ['title', 'type']) {
        if (card[field] !== undefined && card[field] !== null && typeof card[field] !== 'string') {
            errors.push(`Поле \`${where}.${field}\` должно быть строкой`);
        }
    }
    if (typeof card.type === 'string' && !['list', 'gallery', 'single'].includes(card.type)) {
        errors.push(where + '.type: ожидается single, list или gallery');
    }
    if (card.images === undefined || card.images === null) {
        return;
    }
    if (!Array.isArray(card.images)) {
        errors.push(`Поле \`${where}.images\` должно быть массивом`);
        return;
    }
    card.images.forEach((image, idx) => {
        const imageWhere = `${where}.images[${idx}]`;
        if (!image || typeof image !== 'object' || Array.isArray(image)) {
            errors.push(`${imageWhere}: изображение должно быть объектом`);
            return;
        }
        for (const field of ['src', 'title', 'description']) {
            if (
                image[field] !== undefined &&
                image[field] !== null &&
                typeof image[field] !== 'string'
            ) {
                errors.push(`${imageWhere}.${field}: должно быть строкой`);
            }
        }
        if (image.button !== undefined && image.button !== null) {
            validateButtonItem(image.button, `${imageWhere}.button`, errors);
        }
    });
}

/**
 * Проверяет поля объекта действия, которые генератор читает как строки.
 * @param {object} action Действие узла
 * @param {string} where Путь поля в сообщении об ошибке
 * @param {string[]} errors Массив ошибок
 * @returns {void}
 */
function validateActionFields(action, where, errors) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
        errors.push(`${where}: действие должно быть объектом`);
        return;
    }
    if (typeof action.type !== 'string' || !action.type) {
        errors.push(`${where}.type: должен быть строкой с типом действия`);
    } else if (!ACTION_TYPES.has(action.type)) {
        errors.push(
            `${where}.type: неизвестный тип действия "${sanitizeLogValue(action.type)}" (допустимы: ${[...ACTION_TYPES].join(', ')})`,
        );
    }
    for (const field of ['field', 'saveResponseTo', 'url', 'method']) {
        const value = action[field];
        if (value !== undefined && value !== null && typeof value !== 'string') {
            errors.push(`${where}.${field}: должно быть строкой`);
        }
    }
    if (
        action.type === 'set_variable' &&
        action.value !== undefined &&
        !['string', 'number', 'boolean'].includes(typeof action.value)
    ) {
        errors.push(where + '.value: ожидается строка, число или логическое значение');
    }
    if (action.type === 'http_request' && (typeof action.url !== 'string' || !action.url.trim())) {
        // Без URL генератор молча пропускал действие, и команда оставалась пустой.
        errors.push(`${where}.url: для http_request требуется непустой URL`);
    }
    if (typeof action.method === 'string' && action.method) {
        const method = action.method.toUpperCase();
        if (!HTTP_METHODS.has(method)) {
            // Неизвестный метод не ошибка валидации: генератор трактует его как GET
            // (защита от инъекции в исходник).
            console.warn(
                `  ${where}: метод "${sanitizeLogValue(action.method)}" не поддерживается — использован GET.`,
            );
        }
    }
    for (const field of ['headers', 'body']) {
        const value = action[field];
        if (value === undefined || value === null) {
            continue;
        }
        if (typeof value === 'string') {
            continue;
        }
        // Тело запроса может быть JSON-массивом; заголовки — только объектом.
        if (typeof value === 'object' && (field === 'body' || !Array.isArray(value))) {
            continue;
        }
        errors.push(`${where}.${field}: должно быть строкой или объектом`);
    }
}

/**
 * Проверяет слоты узла команды/шага: строки и, при isPattern, корректность регулярки.
 * @param {unknown} slots Слоты узла
 * @param {unknown} isPattern Флаг регулярных слотов
 * @param {string} where Путь узла в сообщении об ошибке
 * @param {string[]} errors Массив ошибок
 * @returns {void}
 */
function validateSlots(slots, isPattern, where, errors) {
    if (!Array.isArray(slots)) {
        return;
    }
    slots.forEach((slot, idx) => {
        if (typeof slot !== 'string') {
            errors.push(`${where}.slots[${idx}]: слот должен быть строкой`);
            return;
        }
        if (isPattern === true) {
            try {
                // Пользовательский слот-регулярка: ошибка компиляции должна ловиться в
                // validate, а не падением сгенерированного бота при регистрации команд.
                new RegExp(slot, 'ium');
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                errors.push(
                    `${where}.slots[${idx}]: некорректное регулярное выражение "${sanitizeLogValue(slot)}" (${sanitizeLogValue(message)})`,
                );
            }
        }
    });
}

/**
 * Проверяет поля ответа/приглашения, которые генератор разбирает как строки.
 * @param {unknown} value Объект ответа или приглашения
 * @param {string} where Путь поля в сообщении об ошибке
 * @param {string[]} errors Массив ошибок
 * @returns {void}
 */
function validateContentFields(value, where, errors) {
    if (value === undefined || value === null) {
        return;
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`Поле \`${where}\` должно быть объектом`);
        return;
    }
    for (const field of ['text', 'tts']) {
        if (
            value[field] !== undefined &&
            value[field] !== null &&
            typeof value[field] !== 'string'
        ) {
            errors.push(`Поле \`${where}.${field}\` должно быть строкой`);
        }
    }
    validateButtonList(value.buttons, `${where}.buttons`, errors);
    validateCardFields(value.card, `${where}.card`, errors);
}

/** Проверяет подстановки до записи проекта и показывает путь до ошибочного поля. */
function checkUnsafeVarRefs(value, field, errors) {
    if (typeof value === 'string') {
        for (const match of value.matchAll(/\{\{([\w.]+)\}\}/g)) {
            if (!isSafeUserDataKey(match[1])) {
                errors.push(
                    `${sanitizeLogValue(field)}: подстановка {{${match[1]}}} использует зарезервированное свойство прототипа`,
                );
            }
        }
    } else if (Array.isArray(value)) {
        value.forEach((item, i) => checkUnsafeVarRefs(item, `${field}[${i}]`, errors));
    } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            checkUnsafeVarRefs(item, `${field}.${key}`, errors);
        }
    }
}

function validateCondition(cond, where, errors) {
    for (const field of ['variable', 'value']) {
        const value = cond[field];
        if (
            value !== undefined &&
            value !== null &&
            typeof value !== 'string' &&
            typeof value !== 'number' &&
            typeof value !== 'boolean'
        ) {
            errors.push(
                `${where}.${field}: должно быть строкой или числом либо логическим значением`,
            );
        }
    }
    if (cond.operator !== undefined && typeof cond.operator !== 'string') {
        errors.push(`Поле \`${where}.operator\` должно быть строкой`);
    } else if (cond.operator !== undefined && !CONDITION_OPERATORS.has(cond.operator)) {
        errors.push(
            `${where}.operator: неизвестный оператор "${sanitizeLogValue(cond.operator)}" (допустимы: ${[...CONDITION_OPERATORS].join(', ')})`,
        );
    }
    validateContentFields(cond.responseTrue, `${where}.responseTrue`, errors);
    validateContentFields(cond.responseFalse, `${where}.responseFalse`, errors);
}

/**
 * Предупреждения о полях flow.json, которые генератор не читает для этого типа узла.
 * @param {Object} doc Разобранный flow.json
 * @returns {string[]} Предупреждения
 */
function collectUnsupportedFieldWarnings(doc) {
    const warnings = [];
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return warnings;
    }
    const hasContent = (value) =>
        !!value &&
        typeof value === 'object' &&
        !!(value.text || value.tts || (value.buttons && value.buttons.length) || value.card);
    (Array.isArray(doc.nodes) ? doc.nodes : []).forEach((node, idx) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'step') {
            if (hasContent(node.response)) {
                warnings.push(
                    `nodes[${idx}]: поле response у step не используется — текст, кнопки и карточка задаются в prompt`,
                );
            }
            if (node.buttons && node.buttons.length) {
                warnings.push(
                    `nodes[${idx}]: поле buttons у step не используется — кнопки задаются в prompt.buttons`,
                );
            }
            if (node.card) {
                warnings.push(
                    `nodes[${idx}]: поле card у step не используется — карточка задаётся в prompt.card`,
                );
            }
        }
        if (node.type === 'command') {
            if (hasContent(node.prompt)) {
                warnings.push(
                    `nodes[${idx}]: поле prompt у command не используется — ответ задаётся в response`,
                );
            }
            if (node.buttons && node.buttons.length) {
                warnings.push(
                    `nodes[${idx}]: поле buttons у command не используется — кнопки задаются в response.buttons`,
                );
            }
            if (node.card) {
                warnings.push(
                    `nodes[${idx}]: поле card у command не используется — карточка задаётся в response.card`,
                );
            }
        }
        if (Array.isArray(node.conditions)) {
            node.conditions.forEach((cond, condIdx) => {
                for (const branch of ['responseTrue', 'responseFalse']) {
                    const value = cond && cond[branch];
                    if (value && typeof value === 'object' && (value.tts || value.card)) {
                        warnings.push(
                            `nodes[${idx}].conditions[${condIdx}].${branch}: tts и card в ветке условия не используются — поддерживаются только text и buttons`,
                        );
                    }
                }
            });
        }
    });
    if (doc.fallback && typeof doc.fallback === 'object') {
        if (
            doc.fallback.tts ||
            (doc.fallback.buttons && doc.fallback.buttons.length) ||
            doc.fallback.card
        ) {
            warnings.push(
                'fallback: используются только text; tts, buttons и card из fallback не генерируются',
            );
        }
    }
    if (doc.welcome && typeof doc.welcome === 'object') {
        if (doc.welcome.tts || doc.welcome.card) {
            warnings.push(
                'welcome: используются только text и buttons; tts и card не генерируются',
            );
        }
    }
    if (Array.isArray(doc.platforms) && doc.platforms.length === 0) {
        warnings.push('platforms: [] включает все 7 платформ; перечислите нужные явно');
    }
    return warnings;
}

/**
 * Валидирует разобранный flow.json перед генерацией проекта.
 * @param {object} doc Разобранный flow.json
 * @returns {string[]} Массив ошибок (пустой = OK)
 */
function validateFlowDocument(doc) {
    const errors = [];
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return ['flow.json должен быть JSON-объектом'];
    }
    if (!Array.isArray(doc.nodes)) {
        errors.push('Отсутствует обязательное поле `nodes` (должно быть массивом)');
    }
    if (doc.isLocalStorage !== undefined && typeof doc.isLocalStorage !== 'boolean')
        errors.push('isLocalStorage должно быть логическим');
    if (typeof doc.name !== 'string' || !doc.name.trim()) {
        errors.push('Отсутствует или некорректно поле `name` (строка-имя бота)');
    }

    // Платформы становятся именами импортов и вызовов bot.use(): неизвестный
    // ключ (`__proto__`, `constructor`), строка вместо массива и дубликаты
    // давали некомпилируемый проект при «валидном» flow.json.
    if (doc.platforms !== undefined) {
        if (!Array.isArray(doc.platforms)) {
            errors.push('Поле `platforms` должно быть массивом');
        } else {
            const seen = new Set();
            doc.platforms.forEach((platform, idx) => {
                if (typeof platform !== 'string') {
                    errors.push(`platforms[${idx}]: платформа должна быть строкой`);
                    return;
                }
                if (!FLOW_PLATFORMS.includes(platform)) {
                    errors.push(
                        `platforms[${idx}]: неизвестная платформа "${sanitizeLogValue(platform)}" (допустимы: ${FLOW_PLATFORMS.join(', ')})`,
                    );
                    return;
                }
                if (seen.has(platform)) {
                    errors.push(
                        `platforms[${idx}]: дубликат платформы "${sanitizeLogValue(platform)}"`,
                    );
                    return;
                }
                seen.add(platform);
            });
        }
    }

    // welcome.buttons генератор передаёт в .filter: объект вместо массива
    // проходил валидацию и ронял создание проекта сырым TypeError.
    if (doc.welcome !== undefined) {
        if (!doc.welcome || typeof doc.welcome !== 'object' || Array.isArray(doc.welcome)) {
            errors.push('Поле `welcome` должно быть объектом');
        } else {
            validateContentFields(doc.welcome, 'welcome', errors);
        }
    }

    if (doc.helpText !== undefined) {
        if (!doc.helpText || typeof doc.helpText !== 'object' || Array.isArray(doc.helpText)) {
            errors.push('Поле `helpText` должно быть объектом');
        } else if (doc.helpText.text !== undefined && typeof doc.helpText.text !== 'string') {
            errors.push('Поле `helpText.text` должно быть строкой');
        }
    }

    if (doc.tokens !== undefined && doc.tokens !== null) {
        if (!doc.tokens || typeof doc.tokens !== 'object' || Array.isArray(doc.tokens)) {
            errors.push('Поле `tokens` должно быть объектом');
        }
    }

    if (doc.fallback !== undefined) {
        if (!doc.fallback || typeof doc.fallback !== 'object' || Array.isArray(doc.fallback)) {
            errors.push('Поле `fallback` должно быть объектом');
        } else {
            validateContentFields(doc.fallback, 'fallback', errors);
        }
    }

    if (doc.version !== undefined && typeof doc.version !== 'string') {
        errors.push('Поле `version` должно быть строкой');
    }

    if (doc.database !== undefined) {
        if (!doc.database || typeof doc.database !== 'object' || Array.isArray(doc.database)) {
            errors.push('Поле `database` должно быть объектом');
        } else {
            if (
                doc.database.type !== undefined &&
                !['file', 'mongo', 'none'].includes(doc.database.type)
            ) {
                errors.push(
                    `Поле \`database.type\` должно быть "file", "mongo" или "none" (получено ${JSON.stringify(doc.database.type ?? null)})`,
                );
            }
            if (
                doc.database.config !== undefined &&
                (!doc.database.config ||
                    typeof doc.database.config !== 'object' ||
                    Array.isArray(doc.database.config))
            ) {
                errors.push('Поле `database.config` должно быть объектом');
            }
        }
    }

    if (Array.isArray(doc.nodes)) {
        // При явных командах настройки остаются литералами в setPlatformParams.
        if (doc.welcome && !findRoleCommand(doc, 'welcome')) {
            checkUnsafeVarRefs(doc.welcome.text, 'welcome.text', errors);
            checkUnsafeVarRefs(doc.welcome.buttons, 'welcome.buttons', errors);
        }
        if (doc.helpText && !findRoleCommand(doc, 'help')) {
            checkUnsafeVarRefs(doc.helpText.text, 'helpText.text', errors);
        }
        const ids = new Set();
        const nodeNames = new Set();
        const roleNames = new Map();
        doc.nodes.forEach((n, idx) => {
            if (!n || typeof n !== 'object' || Array.isArray(n)) {
                errors.push(`nodes[${idx}]: узел должен быть объектом`);
                return;
            }
            const hasId = n.id !== undefined && n.id !== null && n.id !== '';
            if (!hasId) {
                errors.push(`nodes[${idx}]: отсутствует \`id\``);
            }
            if (hasId && ids.has(n.id)) {
                errors.push(`nodes[${idx}]: дублирующийся id="${sanitizeLogValue(n.id)}"`);
            }
            if (hasId) ids.add(n.id);
            if (!n.type) {
                errors.push(`nodes[${idx}]: отсутствует \`type\``);
            } else if (!NODE_TYPES.has(n.type)) {
                errors.push(
                    `nodes[${idx}].type: неизвестный тип узла "${sanitizeLogValue(n.type)}"`,
                );
            }
            if (
                (n.type === 'command' || n.type === 'step') &&
                (typeof n.name !== 'string' || !n.name.trim())
            ) {
                errors.push(`nodes[${idx}].name: требуется непустое имя команды или шага`);
            }
            if (
                (n.type === 'command' || n.type === 'step') &&
                typeof n.name === 'string' &&
                n.name.trim()
            ) {
                const nameKey = n.name;
                if (nodeNames.has(nameKey)) {
                    errors.push(
                        `nodes[${idx}]: дублирующееся имя ${n.type} "${sanitizeLogValue(n.name)}"`,
                    );
                }
                nodeNames.add(nameKey);
            }
            const roles = new Set();
            if (
                n.type === 'command' &&
                typeof n.name === 'string' &&
                (n.name === 'welcome' || n.name === 'help' || n.name === 'fallback')
            ) {
                roles.add(n.name);
            }
            if (
                typeof n.role === 'string' &&
                (n.role === 'welcome' || n.role === 'help' || n.role === 'fallback')
            ) {
                roles.add(n.role);
            }
            for (const role of roles) {
                if (roleNames.has(role)) {
                    errors.push(
                        `nodes[${idx}]: роль "${role}" уже занята узлом "${sanitizeLogValue(roleNames.get(role))}"`,
                    );
                } else {
                    roleNames.set(role, n.name || n.id || `nodes[${idx}]`);
                }
            }
            if (n.saveAs !== undefined && !['lowercase', 'original'].includes(n.saveAs)) {
                errors.push(`nodes[${idx}].saveAs: ожидается original или lowercase`);
            }
            // Генератор обходит эти поля как массивы: объект вместо массива проходил
            // валидацию, но ронял генерацию с «is not iterable».
            for (const field of ARRAY_NODE_FIELDS) {
                const value = n[field];
                if (value === undefined || value === null) continue;
                if (!Array.isArray(value)) {
                    errors.push(`nodes[${idx}]: поле \`${field}\` должно быть массивом`);
                } else if (
                    field !== 'slots' &&
                    value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))
                ) {
                    errors.push(`nodes[${idx}]: элементы \`${field}\` должны быть объектами`);
                }
            }
            validateSlots(n.slots, n.isPattern, `nodes[${idx}]`, errors);
            if (n.isPattern !== undefined && typeof n.isPattern !== 'boolean') {
                errors.push(`nodes[${idx}]: поле \`isPattern\` должно быть логическим`);
            }
            // Поля ответа, приглашения и ветвей условия генератор читает как
            // строки/массивы: неверный тип даёт сырой TypeError в генераторе.
            if (n.text !== undefined && n.text !== null && typeof n.text !== 'string') {
                errors.push(`nodes[${idx}]: поле \`text\` должно быть строкой`);
            }
            validateContentFields(n.response, `nodes[${idx}].response`, errors);
            validateContentFields(n.prompt, `nodes[${idx}].prompt`, errors);
            validateButtonList(n.buttons, `nodes[${idx}].buttons`, errors);
            validateCardFields(n.card, `nodes[${idx}].card`, errors);
            if (n.type === 'condition') validateCondition(n, 'nodes[' + idx + ']', errors);
            if (Array.isArray(n.conditions)) {
                n.conditions.forEach((cond, condIdx) => {
                    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
                        validateCondition(
                            cond,
                            'nodes[' + idx + '].conditions[' + condIdx + ']',
                            errors,
                        );
                    }
                });
            }
            if (n.saveTo !== undefined && n.saveTo !== null && typeof n.saveTo !== 'string') {
                errors.push(`nodes[${idx}]: поле \`saveTo\` должно быть строкой`);
            } else if (n.saveTo && !/^[\w.]+$/.test(n.saveTo)) {
                errors.push(
                    `nodes[${idx}]: saveTo="${sanitizeLogValue(n.saveTo)}" — некорректный идентификатор (используйте [a-zA-Z0-9_.]+)`,
                );
            }
            if (Array.isArray(n.actions)) {
                n.actions.forEach((action, actionIdx) => {
                    const where = `nodes[${idx}].actions[${actionIdx}]`;
                    validateActionFields(action, where, errors);
                    if (!action || action.type !== 'http_request') return;
                    if (
                        typeof action.url === 'string' &&
                        action.url.trim() &&
                        !splitHttpUrl(action.url)
                    ) {
                        errors.push(
                            `${where}.url: ошибка в адресе сервера. Укажите адрес HTTP(S) явно или через {{env.NAME}}; ` +
                                'переменные сценария допустимы после хоста, в пути и параметрах.',
                        );
                    }
                    for (const text of collectHttpActionEnvTexts(action)) {
                        for (const match of text.matchAll(ENV_REF_PATTERN)) {
                            if (!ENV_NAME_PATTERN.test(match[1])) {
                                errors.push(
                                    `${where}: {{env.${sanitizeLogValue(match[1])}}} — некорректное имя переменной окружения (латиница, цифры, _)`,
                                );
                            } else if (isRestrictedEnvName(match[1])) {
                                errors.push(
                                    `${where}: {{env.${sanitizeLogValue(match[1])}}} — сценарию доступны только переменные с префиксом HTTP_ (например, {{env.HTTP_API_KEY}}); секретные и хостовые переменные недоступны`,
                                );
                            }
                        }
                    }
                });
            }
            const variableNames = [
                n.saveTo,
                ...(Array.isArray(n.actions)
                    ? n.actions.flatMap((action) => [action?.field, action?.saveResponseTo])
                    : []),
            ].filter(Boolean);
            for (const variableName of variableNames) {
                if (!isSafeUserDataKey(variableName)) {
                    errors.push(
                        `nodes[${idx}]: имя переменной "${sanitizeLogValue(variableName)}" использует зарезервированное свойство прототипа`,
                    );
                }
            }
            checkUnsafeVarRefs(n, `nodes[${idx}]`, errors);
        });

        // Навигация в flow.json осуществляется через edges, а не через поле next —
        // проверяем целостность именно рёбер (существование from/to, валидный type).
        // Циклы через command/step допустимы (например, генератор примеров в игре) —
        // отдельная проверка циклов среди исполняемых блоков выполняется ниже.
        const EDGE_TYPES = new Set(['next', 'branch_true', 'branch_false', 'slot_match']);
        if (doc.edges !== undefined && !Array.isArray(doc.edges)) {
            errors.push('Поле `edges` должно быть массивом');
        } else if (Array.isArray(doc.edges)) {
            doc.edges.forEach((e, idx) => {
                if (!e || typeof e !== 'object') {
                    errors.push(`edges[${idx}]: ребро должно быть объектом`);
                    return;
                }
                if (!e.from || !ids.has(e.from)) {
                    errors.push(
                        `edges[${idx}]: from="${sanitizeLogValue(e.from)}" ссылается на несуществующий узел`,
                    );
                }
                if (!e.to || !ids.has(e.to)) {
                    errors.push(
                        `edges[${idx}]: to="${sanitizeLogValue(e.to)}" ссылается на несуществующий узел`,
                    );
                }
                if (!e.type) {
                    errors.push(
                        `edges[${idx}]: отсутствует type (допустимы: next, branch_true, branch_false, slot_match)`,
                    );
                } else if (!EDGE_TYPES.has(e.type)) {
                    errors.push(
                        `edges[${idx}]: неизвестный type="${sanitizeLogValue(e.type)}" (допустимы: next, branch_true, branch_false, slot_match)`,
                    );
                }
            });
        }
    }

    // Циклы, проходящие через command/step, допустимы: навигация между ними идёт через
    // ctrl.thisIntentName, а не через рекурсию. Однако цикл, состоящий ТОЛЬКО из исполняемых
    // блоков (action/condition/response), генерируется как прямые вызовы функций и при
    // выполнении переполнит стек (RangeError). Такие циклы отклоняем на этапе валидации.
    if (Array.isArray(doc.nodes) && Array.isArray(doc.edges)) {
        const EXECUTABLE_TYPES = new Set(['action', 'condition', 'response']);
        const execIds = new Set(
            doc.nodes.filter((n) => n && EXECUTABLE_TYPES.has(n.type)).map((n) => n.id),
        );
        const adjacency = new Map();
        for (const id of execIds) {
            adjacency.set(id, []);
        }
        for (const e of doc.edges) {
            if (e && execIds.has(e.from) && execIds.has(e.to)) {
                adjacency.get(e.from).push(e.to);
            }
        }
        const visited = new Set();
        const inStack = new Set();
        let hasExecCycle = false;
        // Итеративный DFS с явным стеком: рекурсия на цепочке из десятков тысяч
        // блоков падала RangeError с сырым сообщением вместо ошибки валидации.
        for (const rootId of execIds) {
            if (hasExecCycle) break;
            // Корень мог быть посещён DFS от предыдущего корня — это не повод
            // бросать обход: в оставшихся компонентах бывают циклы
            if (visited.has(rootId)) continue;
            const stack = [{ id: rootId, iter: (adjacency.get(rootId) || []).values() }];
            visited.add(rootId);
            inStack.add(rootId);
            while (stack.length > 0) {
                const frame = stack[stack.length - 1];
                let nextId = null;
                for (const candidate of frame.iter) {
                    if (inStack.has(candidate)) {
                        hasExecCycle = true;
                        break;
                    }
                    if (!visited.has(candidate)) {
                        nextId = candidate;
                    }
                    if (nextId !== null) break;
                }
                if (hasExecCycle) break;
                if (nextId !== null) {
                    visited.add(nextId);
                    inStack.add(nextId);
                    stack.push({ id: nextId, iter: (adjacency.get(nextId) || []).values() });
                } else {
                    inStack.delete(frame.id);
                    stack.pop();
                }
            }
            inStack.delete(rootId);
            if (hasExecCycle) break;
        }
        if (hasExecCycle) {
            errors.push(
                'Обнаружен цикл, состоящий только из блоков action/condition/response. ' +
                    'Такой цикл генерируется как рекурсивные вызовы и приведёт к переполнению стека. ' +
                    'Зациклите сценарий через command или step (переход выполняется через thisIntentName).',
            );
        }
    }

    return errors;
}

/**
 * Читает flow.json и валидирует его перед генерацией проекта.
 * @param {string} flowJsonPath Путь к flow.json
 * @returns {string[]} Массив ошибок (пустой = OK)
 */
function validateFlowSchema(flowJsonPath) {
    let doc;
    try {
        const raw = fs.readFileSync(flowJsonPath, 'utf8').replace(/^\uFEFF/, '');
        doc = JSON.parse(raw);
    } catch (e) {
        return [
            `Не удалось прочитать ${sanitizeLogValue(flowJsonPath)}: ${sanitizeLogValue(e.message)}`,
        ];
    }
    const warnings = collectUnsupportedFieldWarnings(doc);
    if (warnings.length) {
        console.warn('⚠️ Предупреждения:');
        warnings.forEach((warning) => console.warn(`  - ${warning}`));
    }
    return validateFlowDocument(doc);
}

module.exports = { generateFromFlow, validateFlowSchema };
