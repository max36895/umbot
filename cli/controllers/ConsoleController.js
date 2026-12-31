'use strict';
const path = require('node:path');
const CreateController = require(path.join(__dirname, 'CreateController.js')).create;
const utils = require(path.join(__dirname, '..', 'utils.js')).utils;
const flowGenerator = require(path.join(__dirname, '..', 'flowGenerator.js'));
const { setupWebhook } = require(path.join(__dirname, 'WebhookController.js'));
const { runDoctor } = require(path.join(__dirname, 'DoctorController.js'));
const { runAddScaffold } = require(path.join(__dirname, 'ScaffoldController.js'));
const fs = require('node:fs');
const { ENV_TEMPLATE, PLATFORM_TOKEN_ENV_NAMES } = require(
    path.join(__dirname, '..', 'envTemplate.js'),
);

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
    'smartapp_token',
    'speech_kit_token',
];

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

/**
 * Проверяет, что флаги команды известны и применимы к ней.
 * @param {string} command Команда CLI
 * @param {string[]} argv Аргументы процесса
 * @returns {void}
 */
function validateCommandFlags(command, argv) {
    const args = Array.isArray(argv) ? argv : [];
    const fromFlow =
        command === 'create' &&
        args.slice(3).some((arg) => typeof arg === 'string' && arg.toLowerCase() === 'from-flow');
    const allowedByCommand = {
        create: fromFlow
            ? ['--output', '--usecloud', '--force']
            : ['--minimal', '--prod', '--force'],
        validate: [],
        webhook: [],
        doctor: ['--env', '--offline'],
        generateenv: ['--force'],
        stats: ['--log'],
        add: ['--force'],
        version: [],
        '-v': [],
    };
    const allowed = allowedByCommand[command];
    if (!allowed) {
        return;
    }
    for (const flag of getFlags(args)) {
        const name = flag.split('=')[0];
        if (!allowed.includes(name)) {
            throw new Error(
                `Флаг "${name}" не поддерживается командой "${command}". Доступны: ${allowed.length ? allowed.join(', ') : 'нет'}.`,
            );
        }
    }
}

/**
 * Читает опцию CLI в формах `--name value` и `--name=value`.
 * Отсутствие значения (последний аргумент или следующий флаг) помечается missing.
 * @param {string[]} argv Аргументы процесса
 * @param {string} name Имя опции вместе с `--`
 * @returns {{found: boolean, value?: string, missing: boolean}}
 */
function getOption(argv, name) {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === name) {
            const next = argv[i + 1];
            if (next === undefined || next.startsWith('--')) {
                return { found: true, missing: true };
            }
            return { found: true, value: next, missing: false };
        }
        if (arg.startsWith(`${name}=`)) {
            const value = arg.slice(name.length + 1);
            if (!value) {
                return { found: true, missing: true };
            }
            return { found: true, value, missing: false };
        }
    }
    return { found: false, missing: false };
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
        '\n - create <project-name> [--minimal] [--prod] - Создать новый голосовой навык/чат-бот. В качестве параметра передается название проекта (можно на русском) или json файл с параметрами.' +
        '\n\t --minimal   Создать минимальную рабочую версию без класса-контроллера (логика в index.ts). Работает только для стандартного шаблона.' +
        '\n\t --prod      Создать production-готовый проект (Docker, CI/CD)' +
        '\n - create from-flow <flow.json> [--output ./path] [--usecloud] [--force] - Создать проект из flow.json (визуальный редактор)' +
        '\n\t --usecloud  Сгенерировать обработчик, сборку и деплой для Yandex Cloud Functions' +
        '\n - validate <flow.json> - Проверить корректность flow.json перед генерацией' +
        '\n - stats --log <path> - Разобрать файл логов umbot (error.log или warn.log, text или logFormat: json): число записей, ошибок, предупреждений и p50/p95/p99 времени ответа из сообщений «Время ответа составило»/Duration. Топ команд встроенный логгер не записывает — для него нужен свой логгер или метрики' +
        '\n - generateenv [--force] - Сгенерировать файл .env' +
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
        const command = String(param.command).toLowerCase();
        validateCommandFlags(command, argv);
        const create = new CreateController();
        create.flags = getFlags(argv);
        switch (command) {
            case 'create': {
                // Проверяем, не является ли второй аргумент "from-flow"
                const fromFlowIndex = argv
                    .slice(3)
                    .findIndex(
                        (arg) => typeof arg === 'string' && arg.toLowerCase() === 'from-flow',
                    );
                if (fromFlowIndex !== -1) {
                    const fromFlowArg = fromFlowIndex + 3;
                    // Путь к flow.json — первый позиционный аргумент после from-flow.
                    // Флаги можно ставить как до, так и после пути:
                    // работают и `create from-flow flow.json --output ./x`,
                    // и `create from-flow --output ./x flow.json`.
                    const outputOption = getOption(argv, '--output');
                    if (outputOption.missing) {
                        console.error(
                            'Ошибка: укажите значение для --output (например, --output ./my-bot).',
                        );
                        process.exitCode = 1;
                        break;
                    }
                    let flowJsonPath = null;
                    for (let i = fromFlowArg + 1; i < argv.length; i++) {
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
                        process.exitCode = 1;
                        break;
                    }
                    // Ищем флаги
                    const outputPath = outputOption.value ?? getDefaultOutputDir(flowJsonPath);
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
                if (
                    create.params.mode !== undefined &&
                    !['prod', 'dev', 'dev-online', 'build'].includes(create.params.mode)
                ) {
                    throw new Error('Некорректный mode: ожидается prod, dev, dev-online или build');
                }
                let type = CreateController.T_DEFAULT;
                if (param.params && param.params.type) {
                    if (typeof param.params.type !== 'string') {
                        throw new Error(
                            'Поле type в JSON-конфиге должно быть строкой ("default" или "quiz")',
                        );
                    }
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
                if (type === CreateController.T_QUIZ && create.flags.includes('--minimal')) {
                    console.warn(
                        'Флаг --minimal не применяется к типу quiz: проект создаётся с контроллером.',
                    );
                }
                // eslint-disable-next-line no-control-regex -- управляющие символы вычищаются намеренно (защита терминала)
                const oneLine = (value) => String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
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
                    ['SMARTAPP_TOKEN', create.params?.params?.smartapp_token],
                    ['DB_HOST', create.params?.config?.db?.host],
                    ['DB_USER', create.params?.config?.db?.user],
                    ['DB_PASSWORD', create.params?.config?.db?.pass],
                    ['DB_NAME', create.params?.config?.db?.database],
                ];
                // Переносим в .env: не затираем значение, уже переданное плоским
                // полем params.telegram_token (приоритет — у явного).
                const addEnvPair = (envName, value) => {
                    if (value === undefined || value === null || value === '') {
                        return;
                    }
                    if (
                        envName === 'SPEECH_KIT_TOKEN' &&
                        param.params?.isEnv &&
                        (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value))
                    ) {
                        throw new Error(
                            'SPEECH_KIT_TOKEN должен быть непустой строкой без переводов строк и нулевых байтов.',
                        );
                    }
                    if (typeof value === 'object') {
                        console.warn(
                            `ВНИМАНИЕ: значение для ${envName} — объект, а не строка; переменная не записана.`,
                        );
                        return;
                    }
                    if (!param.params?.isEnv) {
                        return;
                    }
                    const existing = envPairList.find(
                        ([name, current]) => name === envName && current,
                    );
                    if (!existing) {
                        envPairList.push([envName, String(value)]);
                    } else if (
                        envName === 'SPEECH_KIT_TOKEN' &&
                        String(existing[1]) !== String(value)
                    ) {
                        throw new Error(
                            'Для Telegram, VK и MAX используется общий SPEECH_KIT_TOKEN. Укажите один ключ SpeechKit.',
                        );
                    }
                };
                addEnvPair('SPEECH_KIT_TOKEN', create.params?.params?.speech_kit_token);
                // Секреты проверки вебхука задаются отдельно, чтобы чужой config.json
                // не мог включить проверку с известным ему секретом.
                const configTokens = create.params?.config?.tokens;
                if (
                    configTokens &&
                    typeof configTokens === 'object' &&
                    !Array.isArray(configTokens)
                ) {
                    for (const [platform, raw] of Object.entries(configTokens)) {
                        const envName = Object.hasOwn(PLATFORM_TOKEN_ENV_NAMES, platform)
                            ? PLATFORM_TOKEN_ENV_NAMES[platform]
                            : null;
                        if (!envName) {
                            console.warn(
                                `ВНИМАНИЕ: токен для неизвестной платформы «${oneLine(platform)}» пропущен.`,
                            );
                            continue;
                        }
                        if (typeof raw === 'string') {
                            addEnvPair(envName, raw);
                            continue;
                        }
                        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                            console.warn(
                                `ВНИМАНИЕ: токен для «${oneLine(platform)}» должен быть строкой или объектом; пропущен.`,
                            );
                            continue;
                        }
                        for (const [field, value] of Object.entries(raw)) {
                            if (field === 'token') {
                                addEnvPair(envName, value);
                            } else if (
                                field === 'speech_kit_token' &&
                                ['telegram', 'vk', 'max_app'].includes(platform)
                            ) {
                                addEnvPair('SPEECH_KIT_TOKEN', value);
                            } else {
                                console.warn(
                                    `ВНИМАНИЕ: поле «${oneLine(field)}» для «${oneLine(platform)}» не поддерживается; пропущено.`,
                                );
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
                } else if (configTokens !== undefined && configTokens !== null) {
                    console.warn(
                        'ВНИМАНИЕ: поле config.tokens должно быть объектом; удалено из конфигурации.',
                    );
                    delete create.params.config.tokens;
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
                        .map(([key, value]) => [
                            key,
                            utils.formatEnvValue(String(value).replace(/[\r\n\0]+/g, '')),
                        ]);

                    const dbConfig = create.params?.config?.db;
                    if (dbConfig && typeof dbConfig === 'object' && !Array.isArray(dbConfig)) {
                        // credentials уехали в .env; db.options (порт, TLS, authSource) —
                        // не секрет и нужен подключению, поэтому сохраняем его в Config.ts.
                        for (const field of ['host', 'user', 'pass', 'database']) {
                            delete dbConfig[field];
                        }
                        if (Object.keys(dbConfig).length === 0) {
                            delete create.params.config.db;
                        }
                    } else {
                        delete create.params?.config?.db;
                    }
                    for (const key of FLAT_TOKEN_KEYS) {
                        delete create.params?.params?.[key];
                    }
                }
                const projectDir = await create.init(param.appName, type, (dir) => {
                    const envPath = path.join(dir, '.env');
                    if (!fs.existsSync(envPath)) {
                        // Проект читает .env всегда (env: './.env' в конфигурации), поэтому
                        // файл создаётся и без значений: пустые переменные подсказывают, что заполнить.
                        // Права 0600: .env может содержать секреты (isEnv=true переносит
                        // токены из config.json сюда), читаемость всеми запрещена.
                        utils.writeEnvSecure(envPath, buildEnvFile(envPairs));
                        console.log('Создан файл .env');
                    } else if (envPairs.length) {
                        // Существующий .env не перезаписываем: при повторной генерации
                        // с --force в него уже могли быть вписаны реальные токены.
                        // Дописываем отсутствующие переменные и заполняем пустые —
                        // шаблон создаёт подсказки `ИМЯ=`, и токен из JSON должен
                        // попасть в такой файл, а не остаться потерянным.
                        const merged = utils.mergeEnvFile(
                            envPath,
                            envPairs.map(([envName, value]) => ({ envName, value })),
                        );
                        const changed = [...merged.added, ...merged.filled];
                        if (changed.length > 0) {
                            console.warn(
                                `  .env: обновлены переменные (${changed.join(', ')}), непустые значения не изменены.`,
                            );
                        } else {
                            console.log(
                                '  .env уже существует — значения из конфига не перезаписаны.',
                            );
                        }
                    }
                });
                if (!projectDir) {
                    process.exitCode = 1;
                    break;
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
                    process.exitCode = 1;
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
                    console.log(`Вебхук зарегистрирован: ${utils.sanitizeCliText(url)}`);
                    console.log(
                        secretCreated
                            ? 'Секрет вебхука сохранён в .env. Перезапустите бота, чтобы включилась проверка подписи.'
                            : 'Использован существующий секрет вебхука.',
                    );
                } catch (e) {
                    console.error(`Ошибка: ${e.message}`);
                    process.exitCode = 1;
                }
                break;
            }

            case 'doctor': {
                const envOption = getOption(argv, '--env');
                if (envOption.missing) {
                    console.error('Ошибка: укажите путь для --env (например, --env ./.env).');
                    process.exitCode = 1;
                    break;
                }
                try {
                    const { errors } = await runDoctor({
                        envPath: envOption.value,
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
                // Разбирает error.log/warn.log (text или logFormat: json):
                // число записей, ошибок, предупреждений и p50/p95/p99 времени ответа.
                const logOption = getOption(argv, '--log');
                if (logOption.missing) {
                    console.error(
                        'Ошибка: укажите путь для --log (например, --log ./logs/app.log).',
                    );
                    process.exitCode = 1;
                    break;
                }
                const positionalLog = argv[3] && !argv[3].startsWith('--') ? argv[3] : undefined;
                const logPath = logOption.value ?? positionalLog;
                if (!logPath) {
                    console.log('Укажите путь к log-файлу: umbot stats --log ./logs/app.log');
                    process.exitCode = 1;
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
                        console.error(
                            `Неизвестная команда add: ${argv[3] ?? '(не указана)'}. Доступны: docker, deploy, env, platform, db, middleware.`,
                        );
                        console.log(infoText);
                        process.exitCode = 1;
                }
                break;

            default:
                console.error(`Неизвестная команда: ${param.command}`);
                console.log(infoText);
                process.exitCode = 1;
                break;
        }
    } else {
        console.log(infoText);
    }
}

/**
 * Уровень записи текстового лога по имени файла: AppContext пишет error.log и
 * warn.log без маркера уровня в тексте сообщения.
 * @param {string} logPath Путь к файлу лога
 * @returns {'error'|'warn'|'other'}
 */
function getDefaultLogLevel(logPath) {
    const parts = path.basename(logPath).toLowerCase().split('.');
    const last = parts[parts.length - 1];
    if (parts.length > 2 && /^\d+$/.test(last)) {
        parts.pop();
    }
    const fileName = parts.join('.');
    if (fileName === 'error.log') {
        return 'error';
    }
    if (fileName === 'warn.log' || fileName === 'warning.log') {
        return 'warn';
    }
    return 'other';
}

/**
 * Уровень по явному слову в тексте сообщения (английскому или русскому).
 * @param {string} text Текст записи
 * @returns {'error'|'warn'|null}
 */
function getLevelFromText(text) {
    const marker =
        /(?:^|[^\p{L}\p{N}_])(error|exception|traceback|fatal|warn(?:ing)?|ошибк\p{L}*|предупрежден\p{L}*|внимание)(?![\p{L}\p{N}_])/iu.exec(
            text,
        );
    if (!marker) {
        return null;
    }
    const word = marker[1].toLowerCase();
    return word.startsWith('warn') || word.startsWith('предупрежден') || word === 'внимание'
        ? 'warn'
        : 'error';
}

/**
 * Разбирает JSON-запись встроенного логгера (`logFormat: 'json'`).
 * @param {string} line Строка лога
 * @returns {{level: 'error'|'warn'|'other', text: string, meta?: Record<string, unknown>}|null}
 */
function parseJsonLogRecord(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
        return null;
    }
    try {
        const record = JSON.parse(trimmed);
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
            return null;
        }
        const levelName = typeof record.level === 'string' ? record.level.toLowerCase() : '';
        const level =
            levelName === 'error'
                ? 'error'
                : levelName === 'warn' || levelName === 'warning'
                  ? 'warn'
                  : 'other';
        const text =
            typeof record.msg === 'string'
                ? record.msg
                : typeof record.message === 'string'
                  ? record.message
                  : '';
        const meta =
            record.meta && typeof record.meta === 'object' && !Array.isArray(record.meta)
                ? record.meta
                : undefined;
        return { level, text, meta };
    } catch {
        return null;
    }
}

/**
 * Пропускает JSON-блок метаданных после текстовой записи: `AppContext`
 * пишет meta и stack с отступами, а пустой объект — одной строкой.
 * @param {string[]} lines Строки лога
 * @param {number} startIndex Индекс строки после заголовка записи
 * @returns {{meta?: Record<string, unknown>, nextIndex: number}}
 */
function consumeMetaBlock(lines, startIndex) {
    let index = startIndex;
    if (index >= lines.length || !lines[index].trim().startsWith('{')) {
        return { nextIndex: index };
    }
    if (lines[index].trim() !== '{') {
        try {
            const parsed = JSON.parse(lines[index]);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                // Следующая строка может быть самостоятельной JSON-записью:
                // её нельзя принять за однострочные метаданные предыдущей.
                const looksLikeRecord =
                    typeof parsed.level === 'string' &&
                    (typeof parsed.time === 'string' ||
                        typeof parsed.msg === 'string' ||
                        typeof parsed.message === 'string');
                if (looksLikeRecord) {
                    return { nextIndex: index };
                }
                return { meta: parsed, nextIndex: index + 1 };
            }
        } catch {
            // Не метаданные — оставляем строку следующей записью.
        }
        return { nextIndex: index };
    }
    const block = [];
    while (index < lines.length) {
        block.push(lines[index]);
        const done = lines[index] === '}';
        index++;
        if (done) {
            break;
        }
    }
    try {
        const parsed = JSON.parse(block.join('\n'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { meta: parsed, nextIndex: index };
        }
    } catch {
        // Битый блок метаданных не должен ронять разбор всего файла.
    }
    return { nextIndex: index };
}

/**
 * Разбирает лог на записи: одна запись `AppContext` в текстовом формате может
 * занимать несколько строк из-за блока метаданных.
 * @param {string} raw Содержимое файла
 * @param {'error'|'warn'|'other'} defaultLevel Уровень по имени файла
 * @returns {Array<{level: 'error'|'warn'|'other', text: string, meta?: Record<string, unknown>}>}
 */
function parseLogEntries(raw, defaultLevel) {
    const lines = raw.split(/\r?\n/);
    const entries = [];
    const textPrefix = /^\[\d{4}-\d{2}-\d{2}T[^\]]*\]:\s*/;
    let index = 0;
    while (index < lines.length) {
        const line = lines[index];
        if (!line.trim()) {
            index++;
            continue;
        }
        const jsonRecord = parseJsonLogRecord(line);
        if (jsonRecord) {
            entries.push(jsonRecord);
            index++;
            continue;
        }
        const text = textPrefix.test(line) ? line.replace(textPrefix, '') : line;
        index++;
        const { meta, nextIndex } = consumeMetaBlock(lines, index);
        index = nextIndex;
        entries.push({ level: getLevelFromText(text) ?? defaultLevel, text, meta });
    }
    return entries;
}

/**
 * Извлекает время ответа (в мс) из текста записи или метаданных.
 * @param {{text: string, meta?: Record<string, unknown>}} entry Запись лога
 * @returns {number|null}
 */
function parseDurationMs(entry) {
    const text = entry.text;
    const lower = text.toLowerCase();
    const ruMarker = 'время ответа составило:';
    const ruIndex = lower.indexOf(ruMarker);
    let rest = null;
    if (ruIndex !== -1) {
        rest = text.slice(ruIndex + ruMarker.length);
    } else {
        const marker = /\b(?:duration|latency|elapsed|took)\s*[:=]?\s*/i.exec(text);
        if (marker) {
            rest = text.slice(marker.index + marker[0].length);
        }
    }
    if (rest !== null) {
        const match = /^\s*(\d+[.,]?\d*)\s*(ms|мс|sec|сек|s)(?![a-zа-яё0-9_])/iu.exec(rest);
        if (match) {
            const value = parseFloat(match[1].replace(',', '.'));
            if (Number.isFinite(value)) {
                const unit = match[2].toLowerCase();
                return unit === 's' || unit === 'sec' || unit === 'сек' ? value * 1000 : value;
            }
        }
    }
    if (entry.meta) {
        for (const key of ['duration', 'durationMs', 'latency', 'elapsed']) {
            const value = entry.meta[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
                return value;
            }
        }
    }
    return null;
}

/**
 * Читает log-файл и считает базовые метрики.
 * Понимает реальный формат встроенного логгера umbot: текстовые error.log/warn.log
 * (уровень берётся из имени файла и явных маркеров, включая русские) и JSON-строки
 * (`logFormat: 'json'`).
 *
 * @param {string} logPath путь к файлу лога
 * @returns {{total: number, errors: number, warnings: number, p50: number|null, p95: number|null, p99: number|null}}
 */
function computeLogStats(logPath) {
    const resolved = path.resolve(logPath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`Файл не найден: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '');
    const entries = parseLogEntries(raw, getDefaultLogLevel(resolved));

    const result = {
        total: entries.length,
        errors: 0,
        warnings: 0,
        p50: null,
        p95: null,
        p99: null,
    };

    const durations = [];
    for (const entry of entries) {
        if (entry.level === 'error') result.errors++;
        else if (entry.level === 'warn') result.warnings++;
        const duration = parseDurationMs(entry);
        if (duration !== null) durations.push(duration);
    }

    if (durations.length) {
        durations.sort((a, b) => a - b);
        const at = (q) =>
            durations[
                Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * q) - 1))
            ];
        result.p50 = at(0.5);
        result.p95 = at(0.95);
        result.p99 = at(0.99);
    }

    return result;
}

function printStats(logPath, stats) {
    console.log(`\n=== Анализ лога: ${logPath} ===`);
    console.log(`Записей всего:      ${stats.total}`);
    console.log(`Ошибок:             ${stats.errors}`);
    console.log(`Предупреждений:     ${stats.warnings}`);
    if (stats.p50 !== null) {
        console.log(`Время ответа (мс):  p50=${stats.p50}, p95=${stats.p95}, p99=${stats.p99}`);
    }
    console.log('');
}

exports.main = main;
exports.computeLogStats = computeLogStats;
exports.generateEnv = generateEnv;
exports.getDefaultOutputDir = getDefaultOutputDir;
