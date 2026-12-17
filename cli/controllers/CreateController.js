'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const utils = require(path.join(__dirname, '..', 'utils.js')).utils;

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
     * @returns {string}
     * @private
     */
    _initParams(defaultParams) {
        let params;
        if (this.params && this.params.params) {
            params = { ...defaultParams, ...this.params.params };
        } else {
            params = defaultParams;
        }

        let content = this._getHeaderContent();
        content += "import { IAppParam } from 'umbot';\n\n";
        content += 'export default function(): IAppParam {\n';
        content += '\treturn ';
        content += JSON.stringify(params, null, '\t');
        content += ';\n';
        content += '}\n';

        return content;
    }

    /**
     * Инициализирует конфигурации приложения
     * @param defaultConfig
     * @returns {string}
     * @private
     */
    _initConfig(defaultConfig) {
        let config;
        if (this.params && this.params.config) {
            config = { ...defaultConfig, ...this.params.config };
        } else {
            config = defaultConfig;
        }
        // .env читается всегда: туда пишут токены пользователь и `npx umbot webhook` (секрет вебхука).
        // Без файла (Docker, serverless) фреймворк берёт переменные из окружения процесса.
        config.env = './.env';
        let content = this._getHeaderContent();
        content += "import { IAppConfig } from 'umbot';\n\n";
        content += 'export default function (): IAppConfig {\n';
        content += '\treturn ';
        content += JSON.stringify(config, null, '\t');
        content += ';\n';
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
     * Генерирует файл из шаблона
     * @param {string} templateContent Содержимое шаблона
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
            this.#packageName || utils.slugify(rawName, { fallback: 'bot', separator: '_' });
        // Имя Docker-образа обязано быть в нижнем регистре и состоять из [a-z0-9_-]
        const imageName =
            this.#imageName || utils.slugify(rawName, { fallback: 'bot', separator: '_' });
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
        const content = this._replace(find, replace, templateContent);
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
            configContent = this._initConfig(config.config);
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
            paramsContent = this._initParams(param.params);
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
                const pkg = JSON.parse(utils.read(packageFile));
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
        this.#imageName = utils.slugify(projectName, { fallback: 'project', separator: '_' });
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
            utils.ensureDir(this.#path, srcPath);
            const configFile = `${srcPath}/config`;
            utils.ensureDir(this.#path, configFile);
            const typeToLower = type.toLowerCase();

            this._getConfigFile(standardPath);
            this._getParamsFile(standardPath, typeToLower);

            if (!(this.flags.includes('--minimal') && type === CreateController.T_DEFAULT)) {
                let controllerFile = `${srcPath}/controller`;
                utils.ensureDir(this.#path, controllerFile);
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
            utils.ensureDir(this.#path, scriptsDir);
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

            console.log(`Проект создан в директории / Project created in directory: ${this.#path}`);
        }
    }

    /**
     * Генерирует .env файл в корне проекта (с единственным фактическим вызовом — .env)
     * @param fileName
     * @param content
     */
    generateFile(fileName, content) {
        const filePath = path.resolve(this.#path, fileName);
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
     * @returns {Promise<string | undefined>} Путь проекта, если он был создан
     * @public
     */
    async init(name = null, type = CreateController.T_DEFAULT) {
        const rawName = typeof name === 'string' ? name : '';
        // Буквы и цифры Unicode, допустимые в идентификаторах ECMAScript/TypeScript,
        // сохраняем; разделители и спецсимволы заменяем на '_'.
        let correctName = rawName.replace(/[^\p{ID_Continue}_]/gu, '_');
        // Идентификатор не может начинаться с цифры/знака — префикс '_' делает
        // имя валидным и для директории, и для кода.
        if (correctName && !/^[\p{ID_Start}_]/u.test(correctName)) {
            correctName = `_${correctName}`;
        }
        if (correctName) {
            this.#name = correctName;
            this.#packageName = utils.slugify(rawName, { fallback: 'bot', separator: '_' });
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
                this.#path = path.resolve(correctName);
                // Ссылка на месте имени проекта увела бы генерацию из cwd без
                // явного указания пути: запись разрешена только через --force.
                if (utils.isSymlink(this.#path) && !this.flags.includes('--force')) {
                    throw new Error(
                        `Каталог проекта "${this.#path}" является символической ссылкой. Укажите --force, чтобы писать по ссылке.`,
                    );
                }
            }
            this._checkOutputDir(this.#path);
            if (!utils.isDir(this.#path)) {
                fs.mkdirSync(this.#path, { recursive: true });
            }
            this._create(type);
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
