import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { expectProjectToTypeCheck } from '../helpers/typecheck';
import { canSymlinkDir } from '../helpers/envCaps';

const itDirLink = canSymlinkDir ? it : it.skip;

const CreateController = require('../../cli/controllers/CreateController.js').create;

let TEST_DIR: string;

beforeEach(() => {
    // Не hidden-каталог (tests/.tmp): prettier CLI пропускает файлы внутри точечных папок
    // и не подхватил бы .prettierrc проекта. Уникальное имя изолирует параллельные прогоны.
    TEST_DIR = fs.mkdtempSync(path.join(__dirname, '__create_output__-'));
});

afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('CreateController', () => {
    describe('init()', () => {
        it('сохраняет маркеры шаблона в пользовательском JSON', async () => {
            const ctrl = new CreateController();
            const text = '{{name}} {{port}} {{date}} {{packageName}} {{}}';
            const dir = path.join(TEST_DIR, 'markers');
            ctrl.params = { path: dir, params: { welcome_text: text }, config: { name: text } };
            await ctrl.init('markers', CreateController.T_DEFAULT);
            for (const suffix of ['Params', 'Config']) {
                expect(
                    fs.readFileSync(
                        path.join(dir, 'src', 'config', 'markers' + suffix + '.ts'),
                        'utf8',
                    ),
                ).toContain(text);
            }
        });

        it('создаёт структуру папок с именем проекта', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'full') };
            await ctrl.init('test_bot', CreateController.T_DEFAULT);

            const projectDir = path.join(TEST_DIR, 'full');
            expect(fs.existsSync(path.join(projectDir, 'src', 'index.ts'))).toBe(true);
            expect(fs.existsSync(path.join(projectDir, 'src', 'config', 'test_botConfig.ts'))).toBe(
                true,
            );
            expect(fs.existsSync(path.join(projectDir, 'src', 'config', 'test_botParams.ts'))).toBe(
                true,
            );
            expect(
                fs.existsSync(path.join(projectDir, 'src', 'controller', 'Test_botController.ts')),
            ).toBe(true);
            expect(fs.existsSync(path.join(projectDir, 'package.json'))).toBe(true);
            // Единое требование create/from-flow: сгенерированный проект на Node 24.
            expect(
                JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')).engines
                    .node,
            ).toBe('>=24.0.0');
            expect(fs.existsSync(path.join(projectDir, 'tsconfig.json'))).toBe(true);
            expect(fs.existsSync(path.join(projectDir, '.gitignore'))).toBe(true);
            // Пустой .gitignore отправил бы .env с токенами и json/ с данными в git.
            const gitignore = fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
            expect(gitignore).toContain('.env');
            expect(gitignore).toContain('/json/*');
        });

        it('сохраняет дефис в каталоге и пакете, а идентификаторы делает валидными', async () => {
            const cwd = process.cwd();
            process.chdir(TEST_DIR);
            try {
                const ctrl = new CreateController();
                await ctrl.init('my-app', CreateController.T_DEFAULT);
                const projectDir = path.join(TEST_DIR, 'my-app');
                expect(fs.existsSync(path.join(projectDir, 'src', 'index.ts'))).toBe(true);
                expect(
                    fs.existsSync(path.join(projectDir, 'src', 'config', 'my_appConfig.ts')),
                ).toBe(true);
                expect(
                    fs.existsSync(
                        path.join(projectDir, 'src', 'controller', 'My_appController.ts'),
                    ),
                ).toBe(true);
                const pkg = JSON.parse(
                    fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'),
                ) as { name: string };
                expect(pkg.name).toBe('my-app');
                expect(fs.existsSync(path.join(TEST_DIR, 'my_app'))).toBe(false);

                const digit = new CreateController();
                await digit.init('2025bot', CreateController.T_DEFAULT);
                const digitDir = path.join(TEST_DIR, '2025bot');
                expect(
                    fs.existsSync(path.join(digitDir, 'src', 'config', '_2025botConfig.ts')),
                ).toBe(true);
            } finally {
                process.chdir(cwd);
            }
        });

        it('build собирает бандл: package.json ссылается на scripts/bundle.js', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'bundle') };
            await ctrl.init('bundle_bot', CreateController.T_DEFAULT);

            const projectDir = path.join(TEST_DIR, 'bundle');
            // Файл обязан существовать: npm run build вызывает его безусловно
            expect(fs.existsSync(path.join(projectDir, 'scripts', 'bundle.js'))).toBe(true);
            const pkg = JSON.parse(
                fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'),
            ) as { scripts: Record<string, string>; devDependencies: Record<string, string> };
            expect(pkg.scripts.build).toBe('tsc && node ./scripts/bundle.js');
            expect(pkg.devDependencies.esbuild).toBe(
                require('../../package.json').devDependencies.esbuild,
            );

            const bundleScript = fs.readFileSync(
                path.join(projectDir, 'scripts', 'bundle.js'),
                'utf8',
            );
            expect(bundleScript).toContain("entryPoints: ['dist/index.js']");
            expect(bundleScript).toContain("external: ['mongodb', 're2']");
            // keepNames замедляет обработку запроса (per-instance defineProperty)
            expect(bundleScript).not.toContain('keepNames: true');
        });

        it('создаёт проект по вложенному пути', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'nested', 'deep', 'project') };
            await ctrl.init('test-bot', CreateController.T_DEFAULT);

            const projectDir = path.join(TEST_DIR, 'nested', 'deep', 'project');
            expect(fs.existsSync(path.join(projectDir, 'src', 'index.ts'))).toBe(true);
            expect(fs.existsSync(path.join(projectDir, 'package.json'))).toBe(true);
        });

        it('имя проекта, начинающееся с цифры, получает префикс "_"', async () => {
            // '2025bot' без префикса давало import { 2025botController } —
            // сгенерированный проект не собирался компилятором TypeScript
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'digit') };
            await ctrl.init('2025bot', CreateController.T_DEFAULT);

            const projectDir = path.join(TEST_DIR, 'digit');
            expect(fs.existsSync(path.join(projectDir, 'src', 'config', '_2025botConfig.ts'))).toBe(
                true,
            );
            expect(
                fs.existsSync(path.join(projectDir, 'src', 'controller', '_2025botController.ts')),
            ).toBe(true);
            const indexContent = fs.readFileSync(path.join(projectDir, 'src', 'index.ts'), 'utf8');
            expect(indexContent).toContain('_2025botConfig');
            // Идентификатор начинается с '_': голого '2025bot' в коде быть не должно
            expect(indexContent).not.toMatch(/[^_\d\w]2025bot/);
        });

        it('шаблон загружает конфигурацию (env) до подключения платформ', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'env-first') };
            await ctrl.init('env-first', CreateController.T_DEFAULT);

            const index = fs.readFileSync(
                path.join(TEST_DIR, 'env-first', 'src', 'index.ts'),
                'utf8',
            );
            // init адаптера (webhook secret MAX, токены) читает appConfig в
            // момент bot.use(); конфигурация обязана быть уже загружена.
            expect(index.indexOf('bot.setAppConfig(')).toBeGreaterThanOrEqual(0);
            expect(index.indexOf('bot.setAppConfig(')).toBeLessThan(
                index.indexOf('bot.use(fullPlatforms)'),
            );
        });

        it.each([null, undefined])('выводит ошибку при отсутствии имени проекта', (name) => {
            const ctrl = new CreateController();
            const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
            ctrl.init(name, CreateController.T_DEFAULT);
            expect(consoleSpy).toHaveBeenCalledWith(
                'Не указано имя проекта / Project name is not specified',
            );
            consoleSpy.mockRestore();
        });

        it('создаёт QuizController при type=Quiz', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'quiz') };
            await ctrl.init('quiz-test', CreateController.T_QUIZ);

            const controllerDir = path.join(TEST_DIR, 'quiz', 'src', 'controller');
            expect(fs.existsSync(controllerDir)).toBe(true);
            // init() заменяет не-буквенные символы на '_' и капитализирует имя.
            expect(fs.existsSync(path.join(controllerDir, 'Quiz_testController.ts'))).toBe(true);
        });

        it('шаблон quizParams содержит интенты welcome и help', () => {
            // Массив intents в setPlatformParams полностью заменяет встроенные
            // welcome/help. Раньше в quizParams был только replay, из-за чего
            // приветствие QuizController было недостижимо, а «помощь» уходила
            // в fallback.
            const quizParams = require('../../cli/template/config/quizParams.js').params as {
                intents: Array<{ name: string; slots: string[] }>;
            };
            const names = quizParams.intents.map((intent) => intent.name);
            expect(names).toEqual(expect.arrayContaining(['welcome', 'help', 'replay']));
            const welcome = quizParams.intents.find((intent) => intent.name === 'welcome');
            expect(welcome?.slots.length).toBeGreaterThan(0);
        });

        it('с --minimal не создаёт controller папку для default типа', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'minimal') };
            ctrl.flags = ['--minimal'];
            await ctrl.init('minimal-test', CreateController.T_DEFAULT);

            const controllerDir = path.join(TEST_DIR, 'minimal', 'src', 'controller');
            expect(fs.existsSync(controllerDir)).toBe(false);
            expect(fs.existsSync(path.join(TEST_DIR, 'minimal', 'src', 'index.ts'))).toBe(true);
        });

        it('с --minimal и Quiz типом всё равно создаёт controller', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'minimal-quiz') };
            ctrl.flags = ['--minimal'];
            await ctrl.init('minimal-quiz', CreateController.T_QUIZ);

            const controllerDir = path.join(TEST_DIR, 'minimal-quiz', 'src', 'controller');
            expect(fs.existsSync(controllerDir)).toBe(true);
        });

        it('с --prod создаёт Dockerfile, .dockerignore и deploy.yml', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'prod') };
            ctrl.flags = ['--prod'];
            await ctrl.init('prod-test', CreateController.T_DEFAULT);

            const projectDir = path.join(TEST_DIR, 'prod');
            expect(fs.existsSync(path.join(projectDir, 'Dockerfile'))).toBe(true);
            expect(fs.existsSync(path.join(projectDir, '.dockerignore'))).toBe(true);
            expect(fs.existsSync(path.join(projectDir, '.github', 'workflows', 'deploy.yml'))).toBe(
                true,
            );

            // .dockerignore должен исключать секреты и артефакты из образа
            const dockerIgnore = fs.readFileSync(path.join(projectDir, '.dockerignore'), 'utf8');
            expect(dockerIgnore.split(/\r?\n/)).toEqual(
                expect.arrayContaining(['.env', '.env.*', '.ENV', '.ENV.*']),
            );
            expect(dockerIgnore).toContain('node_modules/');

            // Процесс работает от непривилегированного umbot, а /app принадлежит root:
            // каталоги данных и логов должны создаваться и отдаваться ему до USER.
            const dockerfile = fs.readFileSync(path.join(projectDir, 'Dockerfile'), 'utf8');
            const prepareDirs = dockerfile.indexOf(
                'RUN mkdir -p /app/json /app/logs && chown umbot:nodejs /app/json /app/logs',
            );
            expect(prepareDirs).toBeGreaterThan(-1);
            expect(prepareDirs).toBeLessThan(dockerfile.indexOf('USER umbot'));
            // Runtime-стадия — продакшен: umbot без setAppMode() работает в strict_prod.
            expect(dockerfile).toContain('ENV NODE_ENV=production');

            // deploy.yml не должен передавать секреты флагами -e (видны в ps),
            // а использовать --env-file; имя образа — slug с дефисом (prod-test).
            const deploy = fs.readFileSync(
                path.join(projectDir, '.github', 'workflows', 'deploy.yml'),
                'utf8',
            );
            expect(deploy).toContain('--env-file');
            expect(deploy).not.toContain('-e TELEGRAM_TOKEN=');
            expect(deploy).toContain('prod-test');
            expect(deploy).not.toContain('{{imageName}}');
        });
    });

    describe('_initConfig() и _initParams()', () => {
        it('генерирует конфиг с IAppConfig импортом', () => {
            const ctrl = new CreateController();
            const result = ctrl._initConfig({ host: 'localhost', port: 3000 });
            expect(result).toContain("import { IAppConfig } from 'umbot'");
            expect(result).toContain('localhost');
            expect(result).toContain('3000');
        });

        it('конфиг всегда читает .env — и без isEnv (туда пишет секрет `umbot webhook`)', () => {
            const ctrl = new CreateController();
            expect(ctrl._initConfig({ host: 'localhost' })).toContain('"env": "./.env"');
            ctrl.params = { isEnv: true };
            expect(ctrl._initConfig({ host: 'localhost' })).toContain('"env": "./.env"');
        });

        it('генерирует params с IAppParam импортом', () => {
            const ctrl = new CreateController();
            const result = ctrl._initParams({ welcome_text: 'Привет!' });
            expect(result).toContain("import { IAppParam } from 'umbot'");
            expect(result).toContain('Привет!');
        });

        it('мержит params с переданными значениями', () => {
            const ctrl = new CreateController();
            ctrl.params = { params: { welcome_text: 'Здравствуйте!' } };
            const result = ctrl._initParams({ welcome_text: 'Привет!', help_text: 'Помощь' });
            expect(result).toContain('Здравствуйте!');
            expect(result).toContain('Помощь');
        });
    });

    describe('безопасность при перезаписи (--force)', () => {
        it('с --force перезаписывает непустую директорию', async () => {
            const existingDir = path.join(TEST_DIR, 'existing-force');
            fs.mkdirSync(existingDir, { recursive: true });
            fs.writeFileSync(path.join(existingDir, 'old-file.txt'), 'old');

            const ctrl = new CreateController();
            ctrl.params = { path: existingDir };
            ctrl.flags = ['--force'];
            await ctrl.init('existing-force', CreateController.T_DEFAULT);

            expect(fs.existsSync(path.join(existingDir, 'old-file.txt'))).toBe(true);
            expect(fs.existsSync(path.join(existingDir, 'src', 'index.ts'))).toBe(true);
        });
    });

    describe('mode выбор шаблона index', () => {
        it('mode=dev создаёт index с BotTest', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'dev'), mode: 'dev' };
            await ctrl.init('dev-mode', CreateController.T_DEFAULT);

            const indexPath = path.join(TEST_DIR, 'dev', 'src', 'index.ts');
            const content = fs.readFileSync(indexPath, 'utf8');
            expect(content).toContain('BotTest');
        });

        it('mode=build создаёт index с run()', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'build'), mode: 'build' };
            await ctrl.init('build-mode', CreateController.T_DEFAULT);

            const indexPath = path.join(TEST_DIR, 'build', 'src', 'index.ts');
            const content = fs.readFileSync(indexPath, 'utf8');
            expect(content).toContain('run(config, mode, "0.0.0.0", 3000);');
        });

        it('--minimal + mode=dev создаёт минимальный dev-шаблон', async () => {
            const ctrl = new CreateController();
            ctrl.params = { path: path.join(TEST_DIR, 'dev-min'), mode: 'dev' };
            ctrl.flags = ['--minimal'];
            await ctrl.init('dev-min', CreateController.T_DEFAULT);

            // Минимальный шаблон не создаёт отдельный файл контроллера
            const controllerDir = path.join(TEST_DIR, 'dev-min', 'src', 'controller');
            expect(fs.existsSync(controllerDir)).toBe(false);

            const indexPath = path.join(TEST_DIR, 'dev-min', 'src', 'index.ts');
            const content = fs.readFileSync(indexPath, 'utf8');
            expect(content).toContain('BotTest');
        });
    });

    describe('генерация и безопасность артефактов', () => {
        it('требует --force для непустой директории', async () => {
            const projectDir = path.join(TEST_DIR, 'existing');
            fs.mkdirSync(projectDir, { recursive: true });
            fs.writeFileSync(path.join(projectDir, 'user-file.txt'), 'keep');

            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };

            await expect(ctrl.init('existing', CreateController.T_DEFAULT)).rejects.toThrow(
                '--force',
            );
            expect(fs.readFileSync(path.join(projectDir, 'user-file.txt'), 'utf8')).toBe('keep');
        });

        it('не заменяет Dockerfile и workflow без --force', () => {
            const projectDir = path.join(TEST_DIR, 'existing-assets');
            const workflowDir = path.join(projectDir, '.github', 'workflows');
            fs.mkdirSync(workflowDir, { recursive: true });
            fs.writeFileSync(path.join(projectDir, 'Dockerfile'), 'user dockerfile');
            fs.writeFileSync(path.join(workflowDir, 'deploy.yml'), 'user workflow');

            const ctrl = new CreateController();

            expect(() => ctrl.createDockerFile(projectDir)).toThrow('Укажите --force');
            expect(() => ctrl.createDeployFile(projectDir)).toThrow('Укажите --force');
            // Исключение не должно оставить перезаписанные файлы.
            expect(fs.readFileSync(path.join(projectDir, 'Dockerfile'), 'utf8')).toBe(
                'user dockerfile',
            );
            expect(fs.readFileSync(path.join(workflowDir, 'deploy.yml'), 'utf8')).toBe(
                'user workflow',
            );
        });

        it('собирает сгенерированные варианты шаблонов', async () => {
            const variants = [
                {
                    name: 'default',
                    mode: undefined,
                    minimal: false,
                    type: CreateController.T_DEFAULT,
                },
                {
                    name: 'minimal',
                    mode: undefined,
                    minimal: true,
                    type: CreateController.T_DEFAULT,
                },
                { name: 'dev', mode: 'dev', minimal: false, type: CreateController.T_DEFAULT },
                {
                    name: 'dev-online',
                    mode: 'dev-online',
                    minimal: false,
                    type: CreateController.T_DEFAULT,
                },
                { name: 'build', mode: 'build', minimal: false, type: CreateController.T_DEFAULT },
                { name: 'quiz', mode: undefined, minimal: false, type: CreateController.T_QUIZ },
            ];

            for (const variant of variants) {
                const projectDir = path.join(TEST_DIR, `compile-${variant.name}`);
                const ctrl = new CreateController();
                ctrl.params = { path: projectDir, mode: variant.mode };
                ctrl.flags = variant.minimal ? ['--minimal'] : [];
                await ctrl.init(`compile-${variant.name}`, variant.type);

                expectProjectToTypeCheck(projectDir);
            }
        });

        it('escapes hostname and ignores an invalid port before writing TypeScript', async () => {
            const projectDir = path.join(TEST_DIR, 'safe-network-params');
            const ctrl = new CreateController();
            ctrl.params = {
                path: projectDir,
                hostname: 'api".example.test',
                port: '3000; invalid',
            };

            await ctrl.init('safe-network-params', CreateController.T_DEFAULT);

            const index = fs.readFileSync(path.join(projectDir, 'src', 'index.ts'), 'utf8');
            expect(index).toContain('bot.start("api\\".example.test", 3000);');
            expectProjectToTypeCheck(projectDir);
        });

        it('режим build передаёт hostname и порт в run() во всех вариантах шаблона', async () => {
            for (const minimal of [false, true]) {
                const projectDir = path.join(TEST_DIR, `build-params-${minimal ? 'min' : 'full'}`);
                const ctrl = new CreateController();
                ctrl.params = { path: projectDir, mode: 'build', port: 8080 };
                ctrl.flags = minimal ? ['--minimal'] : [];

                await ctrl.init(
                    `build-params-${minimal ? 'min' : 'full'}`,
                    CreateController.T_DEFAULT,
                );

                const index = fs.readFileSync(path.join(projectDir, 'src', 'index.ts'), 'utf8');
                // hostname по умолчанию — 0.0.0.0: контейнер должен слушать внешний интерфейс.
                expect(index).toContain('run(config, mode, "0.0.0.0", 8080);');
            }
        });

        it('использует выбранный порт и Node.js 24 во всех production-артефактах', async () => {
            const projectDir = path.join(TEST_DIR, 'production-port');
            const ctrl = new CreateController();
            ctrl.params = { path: projectDir, port: 8080 };
            ctrl.flags = ['--prod'];

            await ctrl.init('production-port', CreateController.T_DEFAULT);

            const dockerFile = fs.readFileSync(path.join(projectDir, 'Dockerfile'), 'utf8');
            const workflow = fs.readFileSync(
                path.join(projectDir, '.github', 'workflows', 'deploy.yml'),
                'utf8',
            );
            expect(dockerFile).toContain('FROM node:24-alpine');
            expect(dockerFile).toContain('EXPOSE 8080');
            expect(workflow).toContain("node-version: '24'");
            expect(workflow).toContain('-p 8080:8080');
            expect(workflow).toContain('npm install');
        });
    });

    describe('createDockerFile()', () => {
        it('проверяет оба файла до записи: занятый .dockerignore не оставляет Dockerfile', async () => {
            const projectDir = path.join(TEST_DIR, 'docker-precheck');
            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };
            ctrl.flags = ['--force', '--prod'];
            await ctrl.init('docker_precheck', CreateController.T_DEFAULT);
            fs.rmSync(path.join(projectDir, 'Dockerfile'), { force: true });

            ctrl.flags = [];
            expect(() => ctrl.createDockerFile(projectDir)).toThrow(/существует|--force/);
            expect(fs.existsSync(path.join(projectDir, 'Dockerfile'))).toBe(false);
        });

        it('оставляет существующий Dockerfile, когда второй путь занят каталогом', () => {
            const ctrl = new CreateController();
            ctrl.flags = ['--force'];
            const dockerFile = path.join(TEST_DIR, 'Dockerfile');
            fs.writeFileSync(dockerFile, 'FROM scratch\n');
            fs.mkdirSync(path.join(TEST_DIR, '.dockerignore'));

            expect(() => ctrl.createDockerFile(TEST_DIR)).toThrow('обычный файл');
            expect(fs.readFileSync(dockerFile, 'utf8')).toBe('FROM scratch\n');
        });
    });

    it.each([
        ['docker', ['Dockerfile', '.dockerignore']],
        ['deploy', ['.github/workflows/deploy.yml']],
    ])('add %s создаёт файлы в текущем проекте', (command, files) => {
        execFileSync(
            process.execPath,
            [path.resolve(__dirname, '../../cli/umbot.js'), 'add', command],
            {
                cwd: TEST_DIR,
            },
        );
        for (const file of files) {
            expect(fs.statSync(path.join(TEST_DIR, file)).size).toBeGreaterThan(0);
        }
    });

    describe('format()', () => {
        it('при --force не форматирует пользовательские файлы', async () => {
            const projectDir = path.join(TEST_DIR, 'keep-user-files');
            fs.mkdirSync(projectDir);
            const userFile = path.join(projectDir, 'user.ts');
            const userContent = 'const x=1\n';
            fs.writeFileSync(userFile, userContent);

            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };
            ctrl.flags = ['--force'];
            await ctrl.init('keep_user_files', CreateController.T_DEFAULT);

            ctrl.format();

            // prettier по каталогу переформатировал бы и этот файл.
            expect(fs.readFileSync(userFile, 'utf8')).toBe(userContent);
        });

        it('форматирует проект без предупреждений, когда prettier установлен', async () => {
            const projectDir = path.join(TEST_DIR, 'formatted');
            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };
            await ctrl.init('format-test', CreateController.T_DEFAULT);
            const indexFile = path.join(projectDir, 'src', 'index.ts');
            fs.writeFileSync(indexFile, 'import { Bot } from "umbot";\nexport const value={a:1}\n');

            const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
            try {
                ctrl.format();
                expect(warnSpy).not.toHaveBeenCalled();
                // Файл действительно переформатирован, а не пропущен молча.
                const formatted = fs.readFileSync(indexFile, 'utf8');
                expect(formatted).toContain("import { Bot } from 'umbot';");
                expect(formatted).toContain('export const value = { a: 1 };');
            } finally {
                warnSpy.mockRestore();
            }
        });

        it('молча пропускает форматирование, если prettier не установлен', async () => {
            const projectDir = path.join(TEST_DIR, 'no-prettier');
            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };
            await ctrl.init('no-prettier', CreateController.T_DEFAULT);
            const indexFile = path.join(projectDir, 'src', 'index.ts');
            const raw = 'import { Bot } from "umbot";\nexport const value={a:1}\n';
            fs.writeFileSync(indexFile, raw);

            ctrl._resolvePrettier = (): null => null;
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
            try {
                expect(() => ctrl.format()).not.toThrow();
                expect(warnSpy).not.toHaveBeenCalled();
                // Без prettier файл остаётся нетронутым.
                expect(fs.readFileSync(indexFile, 'utf8')).toBe(raw);
            } finally {
                warnSpy.mockRestore();
            }
        });

        itDirLink(
            'имя проекта — символическая ссылка: без --force запись отклоняется',
            async () => {
                const root = path.join(TEST_DIR, 'junction-root');
                const outside = path.join(root, 'outside');
                fs.mkdirSync(outside, { recursive: true });
                const link = path.join(root, 'leakbot');
                fs.symlinkSync(outside, link, 'junction');

                const ctrl = new CreateController();
                ctrl.params = {};
                const cwd = process.cwd();
                process.chdir(root);
                try {
                    await expect(ctrl.init('leakbot', CreateController.T_DEFAULT)).rejects.toThrow(
                        'символической ссылкой',
                    );
                } finally {
                    process.chdir(cwd);
                }
            },
        );

        it('предупреждает, если prettier завершился с ошибкой', async () => {
            const projectDir = path.join(TEST_DIR, 'bad-prettier');
            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };
            await ctrl.init('bad-prettier', CreateController.T_DEFAULT);

            const fakeBin = path.join(TEST_DIR, 'fake-prettier.js');
            fs.writeFileSync(fakeBin, "throw new Error('broken formatter');");
            ctrl._resolvePrettier = (): string => fakeBin;
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
            ctrl.format();
            expect(warnSpy).toHaveBeenCalledWith(
                'Не удалось отформатировать код / Could not format the code',
            );
            warnSpy.mockRestore();
        });
    });
});
