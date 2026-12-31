'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const utils = require(path.join(__dirname, '..', 'utils.js')).utils;

/** Проверяет, что значение — обычный объект (не массив и не null). */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Приводит порт из параметров/контекста проекта к целому числу 0..65535.
 * @param {unknown} value Значение порта
 * @param {number} fallback Порт по умолчанию
 * @returns {number}
 */
function normalizePort(value, fallback) {
    const port = Number(value);
    return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : fallback;
}

/**
 * Ограничивает длину имени проекта: длинное имя рвёт имена файлов (*Config.ts)
 * на ФС (ENAMETOOLONG/MAX_PATH). Добавляет короткий хэш исходного имени,
 * чтобы обрезанные префиксы не давали коллизий.
 * @param {string} value Имя после нормализации
 * @param {string} rawName Исходное имя проекта
 * @returns {string}
 */
function limitNameLength(value, rawName) {
    const chars = Array.from(value);
    if (chars.length <= 64) {
        return value;
    }
    const suffix = crypto.createHash('sha1').update(rawName).digest('hex').slice(0, 8);
    return `${chars.slice(0, 55).join('')}_${suffix}`;
}

/**
 * Определяет порт из исходника проекта: ``bot.start(host, port)`` или
 * ``run(config, mode, host, port)``. Нужен `add docker`/`add deploy`, когда
 * команда запускается в уже созданном проекте без параметров create.
 * @param {string} root Корень проекта
 * @returns {number|undefined}
 */
function detectProjectPort(root) {
    const indexFile = path.join(root, 'src', 'index.ts');
    if (!utils.isFile(indexFile)) {
        return undefined;
    }
    const source = utils.read(indexFile);
    const patterns = [
        /\bbot\.start\([^,)]+,\s*(\d{1,5})\s*\)/,
        /\brun\([^;]*,\s*(\d{1,5})\s*\)\s*;/,
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(source);
        if (match && match[1]) {
            return normalizePort(match[1], undefined);
        }
    }
    return undefined;
}

/**
 * Класс, создающий пустой проект, или шаблон для готового проекта.
 */
class CreateController {
    /**
     * Значение типа приложения «Default» (пустой проект)
     */
    static T_DEFAULT = 'Default';
    /**
     * Значение типа приложения «Quiz» (викторина)
     */
    static T_QUIZ = 'Quiz';

    flags = [];

    #path;
    #name;
    /** Валидное имя npm-пакета (нижний регистр, только [a-z0-9_-]). */
    #packageName;
    /** Валидное имя Docker-образа (нижний регистр, только [a-z0-9_-]). */
    #imageName;
    /** Порт из параметров create или разобранный из проекта для add docker/deploy. */
    #port;
    /**
     * Файлы, записанные генератором: prettier форматирует только их, а не весь
     * каталог — при `--force` в существующем проекте пользовательские файлы
     * остаются нетронутыми.
     */
    #writtenFiles = new Set();
    /**
     * Резервные копии файлов текущей генерации для отката при ошибке записи:
     * `Map<абсолютный путь, {kind: 'missing'|'file'|'other', content?}>`.
     */
    #backups = null;
    /** Каталоги, созданные генератором за текущую операцию (удаляются при откате). */
    #createdDirs = [];
    /**
     * Параметры для создания приложения
     */
    params;

    /**
     * Читает содержимое файла
     * @param {string} file Путь к файлу
     * @returns {string} Содержимое файла или пустая строка
     * @private
     */
    _getFileContent(file) {
        let content = '';
        if (file && utils.isFile(file)) {
            content = utils.read(file);
        }
        return content;
    }

    /**
     * Формирует заголовок файла с информацией о создании
     * @returns {string} Заголовок файла
     * @private
     */
    _getHeaderContent() {
        let headerContent = '/**\n';
        headerContent += ' * Created by umbot\n';
        headerContent += ' * Date: {{date}}\n';
        headerContent += ' * Time: {{time}}\n';
        headerContent += ' */\n\n';
        return headerContent;
    }

    /**
     * Инициализирует параметры приложения
     * @param defaultParams
     * @param {string} [header] Заголовок с датой и временем
     * @returns {string}
     * @private
     */
    _initParams(defaultParams, header = this._getHeaderContent()) {
        let params;
        if (isPlainObject(this.params?.params)) {
            params = { ...defaultParams, ...this.params.params };
        } else {
            params = defaultParams;
        }

        let content = header;
        content += "import { IAppParam } from 'umbot';\n\n";
        content += 'export default function(): IAppParam {\n';
        content += '\treturn ';
        // Приведение к IAppParam: JSON-конфиг может содержать дополнительные поля
        // редактора — без него TS отклоняет литерал как excess property, и проект
        // из create config.json не компилируется.
        content += JSON.stringify(params, null, '\t');
        content += ' as IAppParam;\n';
        content += '}\n';

        return content;
    }

    /**
     * Инициализирует конфигурации приложения
     * @param defaultConfig
     * @param {string} [header] Заголовок с датой и временем
     * @returns {string}
     * @private
     */
    _initConfig(defaultConfig, header = this._getHeaderContent()) {
        let config;
        if (isPlainObject(this.params?.config)) {
            config = { ...defaultConfig, ...this.params.config };
            // db из JSON может быть частичным (например, только host/options):
            // shallow-merge терял обязательные host/database из шаблона.
            if (isPlainObject(this.params.config.db)) {
                config.db = {
                    ...(isPlainObject(defaultConfig?.db) ? defaultConfig.db : {}),
                    ...this.params.config.db,
                };
            }
        } else {
            config = defaultConfig;
        }
        // .env читается всегда: туда пишут токены пользователь и `npx umbot webhook` (секрет вебхука).
        // Без файла (Docker, serverless) фреймворк берёт переменные из окружения процесса.
        config.env = './.env';
        let content = header;
        content += "import { IAppConfig } from 'umbot';\n\n";
        content += 'export default function (): IAppConfig {\n';
        content += '\treturn ';
        // Приведение к IAppConfig: лишние/частичные поля из JSON-конфига не должны
        // ломать компиляцию сгенерированного проекта (excess property checking).
        content += JSON.stringify(config, null, '\t');
        content += ' as IAppConfig;\n';
        content += '}\n';

        return content;
    }

    /**
     * Заменяет все вхождения подстрок в строке
     * @param {string|string[]} find Строка или массив строк для поиска
     * @param {string|string[]} replace Строка или массив строк для замены
     * @param {string} str Исходная строка
     * @returns {string} Строка с произведенными заменами
     * @private
     */
    _replace(find, replace, str) {
        if (typeof find === 'string') {
            return str.split(find).join(replace);
        } else {
            let res = str;
            const maxReplace = replace.length - 1;
            find.forEach((f, i) => {
                let r = replace[i];
                if (r === undefined) {
                    r = replace[maxReplace];
                }
                res = res.split(f).join(r);
            });
            return res;
        }
    }

    /**
     * Запоминает исходное состояние файла и ещё не созданных родительских
     * каталогов: при сбое `--force` проект возвращается к прежнему виду.
     * @param {string} filePath Путь записываемого файла
     */
    #recordBackup(filePath) {
        if (!this.#backups) {
            return;
        }
        const absolute = path.resolve(filePath);
        if (this.#backups.has(absolute)) {
            return;
        }
        const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
        if (!stat) {
            this.#backups.set(absolute, { kind: 'missing' });
        } else if (stat.isFile()) {
            this.#backups.set(absolute, { kind: 'file', content: fs.readFileSync(absolute) });
        } else {
            this.#backups.set(absolute, { kind: 'other' });
        }
        const root = path.resolve(this.#path || path.dirname(absolute));
        let dir = path.dirname(absolute);
        while (dir.length > root.length && dir.startsWith(`${root}${path.sep}`)) {
            if (fs.existsSync(dir)) {
                break;
            }
            if (!this.#createdDirs.includes(dir)) {
                this.#createdDirs.push(dir);
            }
            dir = path.dirname(dir);
        }
    }

    /**
     * Создаёт каталог с запоминанием факта создания для отката.
     * @param {string} dir Путь каталога
     */
    #ensureDir(dir) {
        const existed = fs.existsSync(dir);
        utils.ensureDir(this.#path, dir);
        if (!existed && !this.#createdDirs.includes(dir)) {
            this.#createdDirs.push(dir);
        }
    }

    /**
     * Откатывает записанные файлы и созданные каталоги после ошибки генерации.
     */
    #rollbackWrites() {
        const backups = this.#backups;
        const createdDirs = this.#createdDirs;
        this.#backups = null;
        this.#createdDirs = [];
        if (backups) {
            const failures = [];
            for (const [file, backup] of [...backups.entries()].reverse()) {
                try {
                    if (backup.kind === 'file') {
                        utils.writeProjectFile(
                            this.#path || path.dirname(file),
                            file,
                            backup.content,
                        );
                    } else if (backup.kind === 'missing') {
                        fs.rmSync(file, { force: true });
                    }
                } catch (error) {
                    failures.push(error);
                }
            }
            if (failures.length) {
                console.warn(
                    `Не удалось полностью откатить файлы проекта: ${failures.map((e) => e.message).join('; ')}`,
                );
            }
        }
        for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
            try {
                fs.rmdirSync(dir);
            } catch {
                // Каталог занят (не пуст/параллельная запись) — оставляем как есть.
            }
        }
    }

    /**
     * Генерирует файл из шаблона
     * @param {string|function(string): string} templateContent Шаблон или сборщик файла, получающий готовый заголовок
     * @param {string} fileName Имя файла для создания
     * @param {string} [root] Корень проекта, если файл добавляется отдельной командой
     * @returns {string} Путь к созданному файлу
     * @private
     */
    _generateFile(templateContent, fileName, root = this.#path) {
        const find = [
            '{{date}}',
            '{{time}}',
            '{{packageName}}',
            '{{name}}',
            '{{className}}',
            '__className__',
            '{{imageName}}',
            '{{}}',
            '{{hostname}}',
            '{{port}}',
        ];
        const rawName = this.#name || 'project';
        const name = rawName.substring(0, 1).toUpperCase() + rawName.substring(1);
        const packageName =
            this.#packageName || utils.slugify(rawName, { fallback: 'bot', separator: '-' });
        // Имя Docker-образа обязано быть в нижнем регистре и состоять из [a-z0-9_-]
        const imageName =
            this.#imageName || utils.slugify(rawName, { fallback: 'bot', separator: '-' });
        const now = new Date();
        const date = `${now.getDate().toString().padStart(2, '0')}.${(now.getMonth() + 1).toString().padStart(2, '0')}.${now.getFullYear()}`;
        const time = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
        // Параметры могут быть прочитаны из пользовательского JSON. JSON.stringify сохраняет
        // строковый литерал валидным даже при кавычках и переводах строки.
        const hostname = JSON.stringify(String(this.params?.hostname || '0.0.0.0'));
        const port = this.#port !== undefined ? this.#port : normalizePort(this.params?.port, 3000);
        const replace = [
            date,
            time,
            packageName,
            rawName,
            name,
            name,
            imageName,
            '',
            hostname,
            port,
        ];
        fileName = this._replace(find, replace, fileName);
        // Данные конфигурации добавляются после раскрытия шаблона.
        const content =
            typeof templateContent === 'function'
                ? templateContent(this._replace(find, replace, this._getHeaderContent()))
                : this._replace(find, replace, templateContent);
        this.#recordBackup(fileName);
        utils.writeProjectFile(root, fileName, content);
        this.#writtenFiles.add(path.resolve(fileName));
        return fileName;
    }

    /**
     * Создает файл конфигурации проекта
     * @param {string} dirPath Путь к шаблонам
     * @private
     */
    _getConfigFile(dirPath) {
        const configFile = `${this.#path}/src/config/{{name}}Config.ts`;
        let configContent;
        if (utils.isFile(`${dirPath}/config/defaultConfig.js`)) {
            const config = require(`${dirPath}/config/defaultConfig`);
            configContent = (header) => this._initConfig(config.config, header);
        } else {
            configContent = '';
        }
        this._generateFile(configContent, configFile);
        console.log('Создан файл с конфигурацией / Created config file');
    }

    /**
     * Создает файл параметров проекта
     * @param {string} dirPath Путь к шаблонам
     * @param {string} type Тип приложения
     * @private
     */
    _getParamsFile(dirPath, type) {
        const paramsFile = `${this.#path}/src/config/{{name}}Params.ts`;
        let paramsContent;
        if (utils.isFile(`${dirPath}/config/${type}Params.js`)) {
            const param = require(`${dirPath}/config/${type}Params`);
            paramsContent = (header) => this._initParams(param.params, header);
        } else {
            paramsContent = '';
        }
        this._generateFile(paramsContent, paramsFile);
        console.log('Создан файл с параметрами / Created params file');
    }

    createDockerFile(dirPath) {
        this.#loadProjectContext(dirPath);
        const standardPath = path.join(__dirname, '..', 'template');
        const dockerFile = `${dirPath}/Dockerfile`;
        // .dockerignore не даёт секретам (.env), логам и node_modules попасть
        // в слои образа при COPY . . на этапе сборки.
        const dockerIgnoreFile = `${dirPath}/.dockerignore`;
        // Оба файла проверяются до первой записи: иначе существующий
        // .dockerignore оставлял бы частично перезаписанный Dockerfile.
        this.#assertFileCanBeWritten(dockerFile, dirPath);
        this.#assertFileCanBeWritten(dockerIgnoreFile, dirPath);
        const dockerContent = this._getFileContent(`${standardPath}/docker/DockerFile.text`);
        const dockerIgnoreContent = this._getFileContent(
            `${standardPath}/docker/.dockerignore.text`,
        );
        this._generateFile(dockerContent, dockerFile, dirPath);
        this._generateFile(dockerIgnoreContent, dockerIgnoreFile, dirPath);
        console.log('Создан файл Dockerfile / Created Dockerfile');
        console.log('Создан файл .dockerignore / Created .dockerignore');
    }

    createDeployFile(dirPath) {
        this.#loadProjectContext(dirPath);
        const standardPath = path.join(__dirname, '..', 'template');
        const deployFile = `${dirPath}/.github/workflows/deploy.yml`;
        this.#assertFileCanBeWritten(deployFile, dirPath);
        const deployContent = this._getFileContent(`${standardPath}/github/deploy.yml`);
        this._generateFile(deployContent, deployFile, dirPath);
        console.log('Создан файл deploy.yml / Created deploy.yml');
    }

    /**
     * Читает имя пакета и порт существующего проекта для `add docker`/`add deploy`.
     * При генерации через init() значения уже заданы, поэтому контекст не нужен.
     * @param {string} dirPath Корень проекта
     * @private
     */
    #loadProjectContext(dirPath) {
        if (this.#name) {
            return;
        }
        const packageFile = path.join(dirPath, 'package.json');
        let projectName = '';
        if (utils.isFile(packageFile)) {
            try {
                const pkg = JSON.parse(utils.read(packageFile).replace(/^\uFEFF/, ''));
                if (pkg && typeof pkg.name === 'string') {
                    projectName = pkg.name;
                }
            } catch {
                projectName = '';
            }
        }
        if (!projectName) {
            projectName = path.basename(path.resolve(String(dirPath || '.')));
        }
        // Существующий пакет сохраняет прежний разделитель: старые проекты с «_»
        // не меняют имя Docker-образа при `add deploy`.
        const separator = projectName.includes('_') ? '_' : '-';
        this.#imageName = utils.slugify(projectName, { fallback: 'project', separator });
        this.#packageName = this.#imageName;
        this.#port = detectProjectPort(dirPath) ?? 3000;
    }

    /**
     * Создает структуру проекта
     * @param {string} type Тип проекта (Default или Quiz)
     * @private
     */
    _create(type = CreateController.T_DEFAULT) {
        if (![CreateController.T_DEFAULT, CreateController.T_QUIZ].includes(type)) {
            console.warn(
                'Не удалось создать проект: неизвестный тип приложения / Could not create project: unknown app type',
            );
        } else {
            const standardPath = path.join(__dirname, '..', 'template');
            const srcPath = `${this.#path}/src`;
            this.#ensureDir(srcPath);
            const configFile = `${srcPath}/config`;
            this.#ensureDir(configFile);
            const typeToLower = type.toLowerCase();

            this._getConfigFile(standardPath);
            this._getParamsFile(standardPath, typeToLower);

            if (!(this.flags.includes('--minimal') && type === CreateController.T_DEFAULT)) {
                let controllerFile = `${srcPath}/controller`;
                this.#ensureDir(controllerFile);
                controllerFile += '/{{className}}Controller.ts';
                const controllerContent = this._getFileContent(
                    `${standardPath}/controller/${type}Controller.ts.text`,
                );
                this._generateFile(controllerContent, controllerFile);
                console.log('Создан класс с логикой приложения / Created application logic class');
            }

            let indexTemplate = 'index';
            const mode = this.params?.mode;
            if (mode === 'dev') {
                indexTemplate += 'Dev';
            } else if (mode === 'dev-online') {
                indexTemplate += 'DevOnline';
            } else if (mode === 'build') {
                indexTemplate += 'Build';
            }
            if (this.flags.includes('--minimal') && type === CreateController.T_DEFAULT) {
                indexTemplate += 'Min';
            }
            const indexFile = `${srcPath}/index.ts`;
            const indexContent = this._getFileContent(`${standardPath}/${indexTemplate}.ts.text`);
            this._generateFile(indexContent, indexFile);
            console.log('Создан файл index.ts / Created index.ts');

            const packageFile = `${this.#path}/package.json`;
            const packageContent = this._getFileContent(`${standardPath}/package.json.text`);
            this._generateFile(packageContent, packageFile);
            console.log('Создан файл package.json / Created package.json');

            const tsconfigFile = `${this.#path}/tsconfig.json`;
            const tsconfigContent = this._getFileContent(`${standardPath}/tsconfig.json`);
            this._generateFile(tsconfigContent, tsconfigFile);
            console.log('Создан файл tsconfig.json / Created tsconfig.json');

            // package.json собирает бандл (build = tsc && node ./scripts/bundle.js):
            // без этого файла сборка проекта падала бы на отсутствующем скрипте.
            const scriptsDir = `${this.#path}/scripts`;
            this.#ensureDir(scriptsDir);
            const bundleContent = this._getFileContent(`${standardPath}/scripts/bundle.js.text`);
            if (!bundleContent) {
                throw new Error(
                    `Не найден шаблон ${standardPath}/scripts/bundle.js.text. Переустановите umbot.`,
                );
            }
            const bundleFile = `${scriptsDir}/bundle.js`;
            this.#assertFileCanBeWritten(bundleFile);
            this._generateFile(bundleContent, bundleFile);
            console.log('Создан файл scripts/bundle.js / Created scripts/bundle.js');

            const gitignoreFile = `${this.#path}/.gitignore`;
            // Шаблон называется gitignore.text: файлы `.gitignore` npm вырезает из пакета.
            const gitignoreContent = this._getFileContent(`${standardPath}/gitignore.text`);
            if (!gitignoreContent) {
                // Пустой .gitignore молча отправил бы .env с токенами в git.
                throw new Error(
                    `Не найден шаблон ${standardPath}/gitignore.text. Переустановите umbot.`,
                );
            }
            this._generateFile(gitignoreContent, gitignoreFile);
            console.log('Создан файл .gitignore / Created .gitignore');

            if (this.flags.includes('--prod')) {
                this.createDeployFile(this.#path);
                this.createDockerFile(this.#path);
            }
        }
    }

    /**
     * Генерирует .env файл в корне проекта (с единственным фактическим вызовом — .env)
     * @param fileName
     * @param content
     */
    generateFile(fileName, content) {
        const filePath = path.resolve(this.#path, fileName);
        this.#recordBackup(filePath);
        utils.writeProjectFile(this.#path, filePath, content);
        this.#writtenFiles.add(filePath);
        console.log(`Создан файл ${fileName} / File created: ${fileName}`);
    }

    /**
     * Ищет бинарный файл prettier среди установленных модулей.
     * Prettier не входит в зависимости публикуемого пакета, поэтому у пользователей
     * `npx umbot` его обычно нет. Доступен он в репозитории фреймворка и в проектах,
     * где prettier установлен самостоятельно.
     * @returns {string|null} Путь к CLI prettier или null, если он не установлен
     * @private
     */
    _resolvePrettier() {
        try {
            return require.resolve('prettier/bin/prettier.cjs');
        } catch {
            return null;
        }
    }

    /**
     * Форматирует проект через prettier.
     * Если prettier не установлен, форматирование молча пропускается:
     * шаблоны уже отформатированы, а тянуть форматтер в зависимости CLI избыточно.
     */
    format() {
        const prettierBin = this._resolvePrettier();
        if (!prettierBin) {
            return;
        }
        // Только файлы генератора: при `--force` в существующем проекте каталог
        // содержит пользовательский код, который prettier менять не должен.
        const files = [...this.#writtenFiles].filter((file) =>
            /\.(?:[cm]?[jt]s|json|md|ya?ml)$/i.test(file),
        );
        if (files.length === 0) {
            return;
        }
        try {
            // Запуск через process.execPath вместо имени команды, чтобы не зависеть
            // от PATH и не упираться в запрет Node на запуск .cmd файлов без shell.
            // timeout защищает CLI от зависания, если prettier впадёт в deadlock/бесконечный цикл
            execFileSync(process.execPath, [prettierBin, '--write', ...files], {
                stdio: 'ignore',
                timeout: 30000,
            });
        } catch {
            console.warn('Не удалось отформатировать код / Could not format the code');
        }
    }

    /**
     * Проверяет, можно ли создавать проект в указанной директории.
     * Если директория существует и не пуста, генерация требует явный флаг --force.
     * @param {string} dirPath — путь к целевой директории
     * @returns {void}
     * @private
     */
    _checkOutputDir(dirPath) {
        if (utils.isDir(dirPath) && !this.flags.includes('--force')) {
            const entries = fs.readdirSync(dirPath);
            if (entries.length > 0) {
                throw new Error(
                    `Директория для генерации не пустая: ${dirPath}. Укажите --force, чтобы перезаписать файлы.`,
                );
            }
        }
    }

    /**
     * Не даёт служебным командам случайно заменить пользовательский файл.
     * @param {string} filePath — путь к создаваемому файлу
     * @param {string} [root] Корень проекта
     * @private
     */
    #assertFileCanBeWritten(filePath, root = this.#path) {
        utils.assertSafeTarget(root, filePath);
        const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) {
            throw new Error(`Путь "${filePath}" должен указывать на обычный файл.`);
        }
        if (stat && !this.flags.includes('--force')) {
            throw new Error(
                `Файл уже существует: ${filePath}. Укажите --force, чтобы перезаписать его.`,
            );
        }
    }

    /**
     * Инициализация параметров проекта
     * @param name Имя проекта
     * @param type Тип проекта
     * @param {(dir: string) => void} [writeEnv] Атомарная запись .env до завершения генерации
     * @returns {Promise<string | undefined>} Путь проекта, если он был создан
     * @public
     */
    async init(name = null, type = CreateController.T_DEFAULT, writeEnv) {
        const rawName = typeof name === 'string' && name.trim() ? name : '';
        // TS-идентификаторы не допускают дефис, поэтому для кода и имён файлов
        // заменяем разделители и спецсимволы на '_'.
        let correctName = rawName.replace(/[^\p{ID_Continue}_]/gu, '_');
        // Идентификатор не может начинаться с цифры/знака — префикс '_' делает
        // имя валидным для кода.
        if (correctName && !/^[\p{ID_Start}_]/u.test(correctName)) {
            correctName = `_${correctName}`;
        }
        correctName = limitNameLength(correctName, rawName);
        // Каталогу дефис допустим: `create my-app` создаёт папку `my-app`.
        const dirName = limitNameLength(rawName.replace(/[^\p{ID_Continue}_-]/gu, '_'), rawName);
        if (correctName) {
            this.#name = correctName;
            this.#packageName = utils.slugify(rawName, { fallback: 'bot', separator: '-' });
            this.#imageName = this.#packageName;
            this.#port = normalizePort(this.params?.port, 3000);
            this.#writtenFiles.clear();
            if (this.params && this.params.path) {
                const projectPath = path.resolve(this.params.path);
                const relative = path.relative(process.cwd(), projectPath);
                if (
                    relative === '..' ||
                    relative.startsWith(`..${path.sep}`) ||
                    path.isAbsolute(relative)
                ) {
                    console.warn(
                        `ВНИМАНИЕ / WARNING: params.path указывает вне текущего каталога / points outside the current directory: ${JSON.stringify(projectPath)}.`,
                    );
                }
                this.#path = projectPath;
            } else {
                this.#path = path.resolve(dirName);
                // Ссылка на месте имени проекта увела бы генерацию из cwd без
                // явного указания пути: запись разрешена только через --force.
                if (utils.isSymlink(this.#path) && !this.flags.includes('--force')) {
                    throw new Error(
                        `Каталог проекта "${this.#path}" является символической ссылкой. Укажите --force, чтобы писать по ссылке.`,
                    );
                }
            }
            this._checkOutputDir(this.#path);
            const projectDirExisted = utils.isDir(this.#path);
            if (!projectDirExisted) {
                fs.mkdirSync(this.#path, { recursive: true });
            }
            // .env проекта не должен быть ссылкой или каталогом: конфиг читает
            // './.env', запись секрета иначе ушла бы наружу/не туда. Проверяем
            // до _create, чтобы не оставить частично созданный проект.
            const envPath = path.join(this.#path, '.env');
            if (utils.isSymlink(envPath)) {
                throw new Error(
                    `Файл "${envPath}" является символической ссылкой — запись отклонена.`,
                );
            }
            if (fs.existsSync(envPath) && !utils.isFile(envPath)) {
                throw new Error(`Путь "${envPath}" должен указывать на обычный файл.`);
            }
            this.#backups = new Map();
            this.#createdDirs = [];
            try {
                this._create(type);
                writeEnv?.(this.#path);
            } catch (error) {
                this.#rollbackWrites();
                if (!projectDirExisted) {
                    try {
                        fs.rmdirSync(this.#path);
                    } catch {
                        // Каталог не пуст (восстановить полностью не удалось) — не трогаем.
                    }
                }
                throw error;
            }
            this.#backups = null;
            this.#createdDirs = [];
            console.log(`Проект создан в директории / Project created in directory: ${this.#path}`);
            return this.#path;
        } else {
            console.error('Не указано имя проекта / Project name is not specified');
        }
    }
}

/**
 * Контроллер для создания новых проектов и компонентов.
 */
exports.create = CreateController;
