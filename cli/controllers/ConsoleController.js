'use strict';
const path = require('node:path');
const CreateController = require(path.join(__dirname, 'CreateController.js')).create;
const utils = require(path.join(__dirname, '..', 'utils.js')).utils;
const flowGenerator = require(path.join(__dirname, '..', 'flowGenerator.js'));
const { setupWebhook } = require(path.join(__dirname, 'WebhookController.js'));
const { runDoctor } = require(path.join(__dirname, 'DoctorController.js'));
const { runAddScaffold } = require(path.join(__dirname, 'ScaffoldController.js'));
const fs = require('node:fs');

const VERSION = require(path.join(__dirname, '..', '..', 'package.json')).version;

// Плоские поля токенов в `params` JSON-конфига (наследие 2.x). Фреймворк 3.x их
// не читает — секрет в них только утекал бы в сгенерированный Params.ts.
const FLAT_TOKEN_KEYS = [
    'telegram_token',
    'vk_token',
    'vk_confirmation_token',
    'viber_token',
    'alisa_token',
    'yandex_token',
    'marusia_token',
    'max_token',
];

/**
 * Шаблон .env проекта. Значения пустые: фреймворк пропускает пустые переменные, а заглушка
 * вида `your-token` стала бы настоящим значением — `VK_SECRET_KEY` с ней отклонял бы все запросы VK.
 */
const ENV_TEMPLATE = `# Файл читает приложение (env: './.env' в конфигурации), в git он не попадает.
# Заполните переменные платформ, которые используете; пустые значения игнорируются.
# The app reads this file (env: './.env' in the config); it is not committed to git.
# Fill in the platform variables you use; empty values are ignored.

# Telegram
TELEGRAM_TOKEN=
# Секрет вебхука: создаётся командой \`npx umbot webhook telegram <https-url>\`
# Webhook secret: created by \`npx umbot webhook telegram <https-url>\`
TELEGRAM_WEBHOOK_SECRET=

# VK
VK_TOKEN=
VK_CONFIRMATION_TOKEN=
VK_SECRET_KEY=

# MAX
MAX_TOKEN=
# Секрет вебхука: создаётся командой \`npx umbot webhook max <https-url>\`
# Webhook secret: created by \`npx umbot webhook max <https-url>\`
MAX_WEBHOOK_SECRET=

# Viber
VIBER_TOKEN=

# Алиса и Сбер Салют / Yandex Alice and Sber Salute
ALISA_TOKEN=
SMARTAPP_TOKEN=

# Маруся (только существующие навыки) / Marusia (existing skills only)
MARUSIA_TOKEN=

# MongoDB (нужны только с MongoAdapter или другой базой данных)
# MongoDB (only needed with MongoAdapter or another database)
DB_HOST=
DB_USER=
DB_PASSWORD=
DB_NAME=
`;

/**
 * Собирает .env по шаблону {@link ENV_TEMPLATE}, подставляя известные значения.
 * Переменные, которых нет в шаблоне, дописываются в конец.
 * @param {Array<[string, string]>} values Пары «имя — значение»
 * @returns {string} Содержимое .env
 */
function buildEnvFile(values = []) {
    const pending = new Map(values);
    let content = ENV_TEMPLATE.replace(/^([A-Z0-9_]+)=$/gm, (line, name) => {
        if (!pending.has(name)) {
            return line;
        }
        const value = pending.get(name);
        pending.delete(name);
        return `${name}=${value}`;
    });
    for (const [name, value] of pending) {
        content += `${name}=${value}\n`;
    }
    return content;
}

function getFlags(argv) {
    const flags = [];
    argv.forEach((arg) => {
        if (arg.startsWith('--')) {
            flags.push(arg);
        }
    });
    return flags;
}

function generateEnv(force = false, fileName = '.env') {
    if (utils.isFile(fileName) && !force) {
        throw new Error(
            `Файл ${fileName} уже существует. Укажите --force, чтобы перезаписать его.`,
        );
    }
    // Права 0600: в .env пользователь впишет токены платформ — читаемость всеми недопустима
    utils.writeEnvSecure(fileName, buildEnvFile());
    console.log(`Создан файл ${fileName}`);
    console.warn(
        'Заполните токены платформ, которые используете, и проверьте, что .env есть в .gitignore: ' +
            'токены нельзя коммитить в git.',
    );
}

/**
 * Авто-имя папки проекта из имени flow.json.
 *
 * `basename('...json', '.json')` даёт `..`, а `basename('..json', '.json')` — `.`;
 * такой вывод писал бы файлы в родительский или текущий каталог. Для обычных
 * имён поведение прежнее.
 * @param {string} flowJsonPath Путь к flow.json
 * @returns {string} Безопасный относительный путь для генерации
 */
function getDefaultOutputDir(flowJsonPath) {
    const base = path.basename(flowJsonPath, path.extname(flowJsonPath));
    if (!base || base === '.' || base === '..') {
        return './my-bot';
    }
    return `./${base}`;
}

/**
 * Консольный контроллер CLI: маршрутизирует команды create (в т.ч. from-flow), validate,
 * stats, doctor, webhook, generateEnv, add (docker, deploy, env, platform, db, middleware) и version.
 * @param param
 * @param argv
 */
async function main(
    param = { appName: null, command: null, mode: 'prod', hostname: '0.0.0.0', port: 3000 },
    argv,
) {
    const infoText =
        'Доступные параметры:\n' +
        '\n - create <project-name> [--minimal] [--prod] - Создать новый голосовой навык/чат-бот. В качестве параметра передается название проекта(На Английском языке) или json файл с параметрами.' +
        '\n\t --minimal   Создать минимальную рабочую версию без класса-контроллера (логика в index.ts). Работает только для стандартного шаблона.' +
        '\n\t --prod      Создать production-готовый проект (Docker, CI/CD)' +
        '\n - create from-flow <flow.json> [--output ./path] [--usecloud] - Создать проект из flow.json (визуальный редактор)' +
        '\n\t --usecloud  Сгенерировать обработчик, сборку и деплой для Yandex Cloud Functions' +
        '\n - validate <flow.json> - Проверить корректность flow.json перед генерацией' +
        '\n - stats --log <path> - Агрегировать метрики из лога (число строк/ошибок/предупреждений, топ команд, p50/p95/p99 latency)' +
        '\n - generateEnv - Сгенерировать файл .env' +
        '\n - doctor [--env <path>] [--offline] - Проверить проект: версию Node.js, установленный umbot, .env и .gitignore, токены платформ (запросом к API) и состояние вебхуков. Токены в вывод не попадают' +
        '\n\t --env      Путь к .env (по умолчанию ./.env)' +
        '\n\t --offline  Не обращаться к API платформ' +
        '\n - webhook <telegram|max> <https-url> - Зарегистрировать вебхук с секретом. Секрет генерируется, сохраняется в .env (TELEGRAM_WEBHOOK_SECRET / MAX_WEBHOOK_SECRET) и включает проверку подписи. Токен берётся из .env' +
        '\n - add <feature> - Добавляет данные в проект. Доступные типы: ' +
        '\n\t docker  Добавляет Dockerfile и .dockerignore' +
        '\n\t deploy  Добавляет файл для деплоя на сервер' +
        '\n\t env     Добавляет файл .env' +
        '\n\t platform <Name>    Каркас адаптера своей платформы с тестом: src/platforms/<Name>Adapter.ts' +
        '\n\t db <Name>          Каркас адаптера базы данных с тестом: src/db/<Name>DbAdapter.ts' +
        '\n\t middleware <name>  Каркас middleware с тестом: src/middleware/<name>.ts' +
        '\n\t --force    Перезаписать существующие файлы/непустую директорию' +
        '\n - version | -v - Вывести версию CLI';
    if (param && param.command) {
        const create = new CreateController();
        create.flags = getFlags(argv);
        switch (param.command) {
            case 'create': {
                // Проверяем, не является ли второй аргумент "from-flow"
                if (argv[3] === 'from-flow') {
                    // Путь к flow.json — первый позиционный аргумент после from-flow.
                    // Флаги можно ставить как до, так и после пути:
                    // работают и `create from-flow flow.json --output ./x`,
                    // и `create from-flow --output ./x flow.json`.
                    let flowJsonPath = null;
                    for (let i = 4; i < argv.length; i++) {
                        if (argv[i] === '--output') {
                            i++; // пропускаем значение флага
                            continue;
                        }
                        if (argv[i].startsWith('--')) {
                            continue;
                        }
                        flowJsonPath = argv[i];
                        break;
                    }
                    if (!flowJsonPath) {
                        console.log('Укажите путь к flow.json файлу.');
                        console.log(
                            'Использование: npx umbot create from-flow flow.json --output ./my-bot',
                        );
                        break;
                    }
                    // Ищем флаги
                    const outputIdx = argv.indexOf('--output');
                    let outputPath = getDefaultOutputDir(flowJsonPath);
                    if (outputIdx !== -1 && argv[outputIdx + 1]) {
                        outputPath = argv[outputIdx + 1];
                    }
                    const useCloud = argv.includes('--usecloud');
                    const force = argv.includes('--force');
                    try {
                        flowGenerator.generateFromFlow(flowJsonPath, outputPath, {
                            useCloud,
                            force,
                        });
                    } catch (e) {
                        // Длинная цепочка executable-блоков генерируется рекурсивно и
                        // переполняет стек; валидатор ловит циклы, но не длину цепочки —
                        // поэтому вместо сырого сообщения V8 даём решение сразу.
                        console.error(
                            'Ошибка:',
                            e instanceof RangeError
                                ? 'сценарий слишком велик для генерации: цепочка блоков без команд ' +
                                      'переполняет стек. Разбейте цепочку командой (command) или шагом ' +
                                      '(step) — переход через них сбрасывает глубину генерации.'
                                : e.message,
                        );
                        process.exitCode = 1;
                    }
                    break;
                }
                create.flags = getFlags(argv);
                create.params = param.params ?? param;
                let type = CreateController.T_DEFAULT;
                if (param.params && param.params.type) {
                    let paramType = param.params.type.toLowerCase();
                    paramType = paramType.substring(0, 1).toUpperCase() + paramType.substring(1);
                    if ([CreateController.T_DEFAULT, CreateController.T_QUIZ].includes(paramType)) {
                        type = paramType;
                    } else {
                        throw new Error(
                            'Указан не поддерживаемый тип для создания шаблона приложения',
                        );
                    }
                }
                const TOKEN_ENV_NAMES = {
                    telegram: 'TELEGRAM_TOKEN',
                    vk: 'VK_TOKEN',
                    alisa: 'ALISA_TOKEN',
                    marusia: 'MARUSIA_TOKEN',
                    smart_app: 'SMARTAPP_TOKEN',
                    max_app: 'MAX_TOKEN',
                    viber: 'VIBER_TOKEN',
                };
                // Ключ платформы из недоверенного JSON становится именем env-переменной:
                // без allowlist-санитизации ключ с переводом строки дописал бы в .env
                // произвольную переменную (инъекция "x\nFOO=1").
                const sanitizeEnvName = (platform) =>
                    String(platform)
                        .toUpperCase()
                        .replace(/[^A-Z0-9_]/g, '_');
                // Секреты не попадают в коммит-файл Config.ts: при isEnv они
                // мигрируют в .env, без isEnv — вычищаются из сериализуемого
                // конфига с предупреждением.
                const envPairList = [
                    ['TELEGRAM_TOKEN', create.params?.params?.telegram_token],
                    ['VK_TOKEN', create.params?.params?.vk_token],
                    ['VK_CONFIRMATION_TOKEN', create.params?.params?.vk_confirmation_token],
                    ['VIBER_TOKEN', create.params?.params?.viber_token],
                    [
                        'ALISA_TOKEN',
                        create.params?.params?.alisa_token || create.params?.params?.yandex_token,
                    ],
                    ['MARUSIA_TOKEN', create.params?.params?.marusia_token],
                    ['MAX_TOKEN', create.params?.params?.max_token],
                    ['DB_HOST', create.params?.config?.db?.host],
                    ['DB_USER', create.params?.config?.db?.user],
                    ['DB_PASSWORD', create.params?.config?.db?.pass],
                    ['DB_NAME', create.params?.config?.db?.database],
                ];
                const configTokens = create.params?.config?.tokens;
                if (configTokens && typeof configTokens === 'object') {
                    for (const [platform, raw] of Object.entries(configTokens)) {
                        const value =
                            typeof raw === 'object' && raw !== null
                                ? (raw.token ?? raw.webhookSecret ?? raw.secret_key)
                                : raw;
                        // Объект вместо строки (например, token: {a: 1}) дал бы
                        // '[object Object]' в .env — пропускаем с предупреждением.
                        if (value !== undefined && value !== null && typeof value === 'object') {
                            console.warn(
                                `ВНИМАНИЕ: токен для «${platform}» — объект, а не строка; переменная ${
                                    Object.hasOwn(TOKEN_ENV_NAMES, platform)
                                        ? TOKEN_ENV_NAMES[platform]
                                        : sanitizeEnvName(platform)
                                } не записана.`,
                            );
                            continue;
                        }
                        if (value === undefined || value === null || value === '') {
                            continue;
                        }
                        const envName = Object.hasOwn(TOKEN_ENV_NAMES, platform)
                            ? TOKEN_ENV_NAMES[platform]
                            : sanitizeEnvName(platform);
                        if (param.params?.isEnv) {
                            // Переносим в .env: не затираем значение, уже переданное
                            // плоским полем params.telegram_token (приоритет — у явного).
                            if (!envPairList.some((p) => p[0] === envName && p[1])) {
                                envPairList.push([envName, String(value)]);
                            }
                        }
                    }
                    delete create.params?.config?.tokens;
                    if (!param.params?.isEnv) {
                        console.warn(
                            'ВНИМАНИЕ: токены из config.tokens удалены из генерируемой конфигурации, ' +
                                'чтобы не попасть в коммит. Передайте isEnv=true, чтобы записать их ' +
                                'в .env, либо задайте через переменные окружения при деплое.',
                        );
                    }
                }
                if (!param.params?.isEnv) {
                    // Без isEnv секреты попали бы plaintext в коммит-файлы
                    // src/config/*Params.ts / *Config.ts (config.tokens в этом
                    // сценарии тоже вычищаются).
                    // Плоские *_token в params фреймворк 3.x не читает вовсе, а
                    // DB_PASSWORD из окружения имеет приоритет над db.pass, поэтому
                    // вычищаем их с предупреждением, как и config.tokens.
                    const removed = [];
                    for (const key of FLAT_TOKEN_KEYS) {
                        if (create.params?.params?.[key]) {
                            removed.push(`params.${key}`);
                        }
                        delete create.params?.params?.[key];
                    }
                    if (create.params?.config?.db?.pass) {
                        removed.push('config.db.pass');
                        delete create.params.config.db.pass;
                    }
                    if (removed.length) {
                        console.warn(
                            `ВНИМАНИЕ: секреты (${removed.join(', ')}) удалены из генерируемой ` +
                                'конфигурации, чтобы не попасть в коммит. Передайте isEnv=true, чтобы ' +
                                'записать их в .env, либо задайте переменные окружения ' +
                                '(TELEGRAM_TOKEN, VK_TOKEN, DB_PASSWORD и т.д.) при деплое.',
                        );
                    }
                }
                let envPairs = [];
                if (param.params?.isEnv) {
                    envPairs = envPairList
                        .filter(
                            ([, value]) => value !== undefined && value !== null && value !== '',
                        )
                        // Переводы строк в значении дописали бы в .env произвольные
                        // переменные (атака "TELEGRAM_TOKEN=x\nFOO=bar"). flow.json —
                        // недоверенный ввод, поэтому санитизируем так же, как flowGenerator.
                        .map(([key, value]) => [key, String(value).replace(/[\r\n\0]+/g, '')]);

                    delete create.params?.config?.db;
                    for (const key of FLAT_TOKEN_KEYS) {
                        delete create.params?.params?.[key];
                    }
                }
                const projectDir = await create.init(param.appName, type);
                if (!projectDir) {
                    break;
                }
                const envPath = path.join(projectDir, '.env');
                // Каталога нет — проект не создан (не указано имя), .env писать некуда.
                if (utils.isDir(projectDir) && !fs.existsSync(envPath)) {
                    // Проект читает .env всегда (env: './.env' в конфигурации), поэтому
                    // файл создаётся и без значений: пустые переменные подсказывают, что заполнить.
                    // Права 0600: .env может содержать секреты (isEnv=true переносит
                    // токены из config.json сюда), читаемость всеми запрещена.
                    utils.writeEnvSecure(envPath, buildEnvFile(envPairs));
                    console.log('Создан файл .env');
                } else if (utils.isDir(projectDir) && envPairs.length) {
                    // Существующий .env НЕ перезаписываем: при повторной генерации
                    // с --force в него уже могли быть вписаны реальные токены, и
                    // затирание значениями-черновиками из JSON теряло бы их.
                    // Дописываем только переменные, которых в файле нет (как в
                    // from-flow — см. flowGenerator).
                    const existing = fs.readFileSync(envPath, 'utf8');
                    const existingNames = new Set(
                        existing
                            .split(/\r?\n/)
                            .map((l) => l.trim())
                            .filter(Boolean)
                            .map((l) => l.split('=')[0]),
                    );
                    const missing = envPairs
                        .filter(([name]) => !existingNames.has(name))
                        .map(([name, value]) => `${name}=${value}`);
                    if (missing.length > 0) {
                        const addition =
                            (existing.endsWith('\n') ? '' : '\n') + missing.join('\n') + '\n';
                        // append тоже под 0600: файл с секретами мог быть создан ранее с правами по умолчанию
                        utils.writeEnvSecure(envPath, addition, { append: true });
                        console.warn(
                            `  .env: дописаны переменные (${missing
                                .map((l) => l.split('=')[0])
                                .join(', ')}), существующие значения не изменены.`,
                        );
                    } else {
                        console.log('  .env уже существует — значения из конфига не перезаписаны.');
                    }
                }
                create.format();

                break;
            }

            case '-v':
            case 'version':
                console.log(`version: ${VERSION}\n`);
                break;

            case 'validate': {
                const flowJsonPath = argv[3];
                if (!flowJsonPath) {
                    console.log('Укажите путь к flow.json файлу.');
                    console.log('Использование: npx umbot validate flow.json');
                    break;
                }
                const errors = flowGenerator.validateFlowSchema(flowJsonPath);
                if (errors.length === 0) {
                    console.log(`✓ ${flowJsonPath} валиден — можно генерировать проект.`);
                } else {
                    console.error(`✗ Найдены ошибки в ${flowJsonPath}:`);
                    errors.forEach((err) => {
                        console.error(`  - ${err}`);
                    });
                    process.exitCode = 1;
                }
                break;
            }

            case 'webhook': {
                const platform = argv[3];
                const url = argv[4];
                if (!platform || !url) {
                    console.log('Использование: npx umbot webhook <telegram|max> <https-url>');
                    process.exitCode = 1;
                    break;
                }
                try {
                    const { secretCreated } = await setupWebhook({ platform, url });
                    console.log(`Вебхук зарегистрирован: ${url}`);
                    console.log(
                        secretCreated
                            ? 'Секрет вебхука сгенерирован и сохранён в .env. Перезапустите бота, чтобы включилась проверка подписи.'
                            : 'Использован секрет вебхука из .env или окружения.',
                    );
                } catch (e) {
                    console.error(`Ошибка: ${e.message}`);
                    process.exitCode = 1;
                }
                break;
            }

            case 'doctor': {
                const envIdx = argv.indexOf('--env');
                try {
                    const { errors } = await runDoctor({
                        envPath: envIdx !== -1 ? argv[envIdx + 1] : undefined,
                        offline: argv.includes('--offline'),
                    });
                    if (errors > 0) {
                        process.exitCode = 1;
                    }
                } catch (e) {
                    console.error(`Ошибка: ${e.message}`);
                    process.exitCode = 1;
                }
                break;
            }

            case 'generateenv':
                generateEnv(argv.includes('--force'));
                break;

            case 'stats': {
                // umbot stats --log <path-to-log>
                // Агрегирует счётчики из log-файла фреймворка:
                //   total-строк, ошибок, топ команд по вхождениям, форматирует в консоль.
                const logIdx = argv.indexOf('--log');
                const logPath = logIdx !== -1 ? argv[logIdx + 1] : argv[3];
                if (!logPath) {
                    console.log('Укажите путь к log-файлу: umbot stats --log ./logs/app.log');
                    break;
                }
                try {
                    const stats = computeLogStats(logPath);
                    printStats(logPath, stats);
                } catch (e) {
                    console.error(`Не удалось прочитать лог: ${e.message}`);
                    process.exitCode = 1;
                }
                break;
            }

            case 'add':
                switch (argv[3]) {
                    case 'docker':
                        create.createDockerFile(process.cwd());
                        break;
                    case 'deploy':
                        create.createDeployFile(process.cwd());
                        break;
                    case 'env':
                        generateEnv(argv.includes('--force'));
                        break;
                    case 'platform':
                    case 'db':
                    case 'middleware':
                        runAddScaffold(argv[3], argv);
                        break;
                    default:
                        console.log(infoText);
                }
                break;

            default:
                console.log(infoText);
                break;
        }
    } else {
        console.log(infoText);
    }
}

/**
 * Читает log-файл и считает базовые метрики.
 * Эвристика: рассчитана на логи umbot (error.log/warn.log формата `[ISO-дата]: сообщение`)
 * и произвольные строки, содержащие error/warn, слово `command` или `N ms`.
 *
 * @param {string} logPath путь к файлу лога
 * @returns {{total: number, errors: number, warnings: number, topCommands: Array<[string, number]>, p50: number|null, p95: number|null, p99: number|null}}
 */
function computeLogStats(logPath) {
    const resolved = path.resolve(logPath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`Файл не найден: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);

    const result = {
        total: lines.length,
        errors: 0,
        warnings: 0,
        topCommands: [],
        p50: null,
        p95: null,
        p99: null,
    };

    const cmdCount = new Map();
    const durations = [];

    // Общие паттерны umbot: "[time]: message", платформа + команда
    const reError = /error|exception|traceback/i;
    const reWarn = /warn/i;
    // Паттерн для упоминания команды в строке лога: "Command 'start' matched", "user: 'spawn' command", и т.п.
    const reCommand = /command\s+'?([a-zа-яё_][\w-]*)'?/gi;
    // Паттерн для метрик времени: "Duration: 45ms", "took 12ms", "[Metric] REQUEST 45ms"
    // (у самого umbot время пишется только в метрики логгера — см. EMetric)
    // eslint-disable-next-line security/detect-unsafe-regex -- число разбирается без вложенных повторителей.
    const reDuration = /(\d+(?:\.\d+)?)\s*ms\b/i;

    for (const line of lines) {
        if (reError.test(line)) result.errors++;
        else if (reWarn.test(line)) result.warnings++;

        reCommand.lastIndex = 0;
        const cmdMatch = reCommand.exec(line);
        if (cmdMatch && cmdMatch[1]) {
            const name = cmdMatch[1].toLowerCase();
            cmdCount.set(name, (cmdCount.get(name) || 0) + 1);
        }

        const dMatch = reDuration.exec(line);
        if (dMatch && dMatch[1]) {
            durations.push(parseFloat(dMatch[1]));
        }
    }

    result.topCommands = [...cmdCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

    if (durations.length) {
        durations.sort((a, b) => a - b);
        const at = (q) =>
            durations[Math.min(durations.length - 1, Math.floor(durations.length * q))];
        result.p50 = at(0.5);
        result.p95 = at(0.95);
        result.p99 = at(0.99);
    }

    return result;
}

function printStats(logPath, stats) {
    console.log(`\n=== Анализ лога: ${logPath} ===`);
    console.log(`Строк всего:        ${stats.total}`);
    console.log(`Ошибок:             ${stats.errors}`);
    console.log(`Предупреждений:     ${stats.warnings}`);
    if (stats.p50 !== null) {
        console.log(`Latency (мс):       p50=${stats.p50}, p95=${stats.p95}, p99=${stats.p99}`);
    }
    if (stats.topCommands.length) {
        console.log('\nТоп команд:');
        for (const [name, count] of stats.topCommands) {
            console.log(`  ${name.padEnd(30)} ${count}`);
        }
    }
    console.log('');
}

exports.main = main;
exports.computeLogStats = computeLogStats;
exports.generateEnv = generateEnv;
exports.getDefaultOutputDir = getDefaultOutputDir;
