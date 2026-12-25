/**
 * Регрессионные тесты исправлений аудита 3.2.0 (CLI, генератор, шаблоны).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateFromFlow, validateFlowSchema } from '../../cli/flowGenerator';
import { loadEnvFile } from '../../src/utils';
import * as vm from 'node:vm';
import { main, computeLogStats } from '../../cli/controllers/ConsoleController.js';
import { addScaffold, parseName } from '../../cli/controllers/ScaffoldController.js';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';
import { expectProjectToTypeCheck } from '../helpers/typecheck';

const CreateController = require('../../cli/controllers/CreateController.js').create;

type CliMainParams = {
    command?: string | null;
    appName?: string | null;
    mode?: string;
    hostname?: string;
    port?: number;
    params?: Record<string, unknown>;
};

const runMain = main as (params: CliMainParams, argv: string[]) => Promise<void>;

function writeFlow(dir: string, name: string, doc: Record<string, unknown>): string {
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(doc), 'utf8');
    return file;
}

describe('CLI: валидация flow.json', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('audit-cli-flow');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('отклоняет нестроковые action.field, node.buttons и node.card.images', () => {
        const file = writeFlow(dir, 'bad', {
            name: 'test',
            nodes: [
                {
                    type: 'action',
                    id: 'a1',
                    name: 'act',
                    actions: [{ type: 'set_variable', field: 123, value: 'x' }],
                    buttons: [{ title: 1 }],
                    card: { images: 'not-array' },
                },
            ],
            edges: [],
        });
        const errors = validateFlowSchema(file).join('\n');
        expect(errors).toContain('actions[0].field: должно быть строкой');
        expect(errors).toContain('nodes[0].buttons[0].title');
        expect(errors).toContain('nodes[0].card.images');
    });

    it('принимает JSON-массив в action.body и tokens: null', () => {
        const file = writeFlow(dir, 'body-array', {
            name: 'body-array',
            tokens: null,
            nodes: [
                {
                    type: 'action',
                    id: 'a1',
                    actions: [
                        {
                            type: 'http_request',
                            url: 'https://api.example.com/items',
                            method: 'POST',
                            body: [{ id: 1 }],
                        },
                    ],
                },
            ],
            edges: [],
        });

        expect(validateFlowSchema(file)).toEqual([]);
    });

    it('отклоняет массив в action.headers', () => {
        const file = writeFlow(dir, 'headers-array', {
            name: 'headers-array',
            nodes: [
                {
                    type: 'action',
                    id: 'a1',
                    actions: [
                        {
                            type: 'http_request',
                            url: 'https://api.example.com/items',
                            method: 'GET',
                            headers: [],
                        },
                    ],
                },
            ],
            edges: [],
        });

        expect(validateFlowSchema(file).join('\n')).toContain(
            'actions[0].headers: должно быть строкой или объектом',
        );
    });
});

describe('CLI: from-flow исправления', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('audit-cli-gen');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('заполняет пустые плейсхолдеры .env кредами MongoDB', () => {
        const file = writeFlow(dir, 'mongo', {
            name: 'mongo-bot',
            nodes: [],
            edges: [],
            database: {
                type: 'mongo',
                config: { host: 'localhost', database: 'bot', user: 'dbuser', pass: 'dbpass' },
            },
        });
        const out = path.join(dir, 'out');
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, '.env'), 'DB_USER=\nDB_PASSWORD=\n', 'utf8');
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out, { force: true });
        } finally {
            warn.mockRestore();
        }
        const env = fs.readFileSync(path.join(out, '.env'), 'utf8');
        expect(env).toMatch(/^DB_USER=dbuser$/m);
        expect(env).toMatch(/^DB_PASSWORD=dbpass$/m);
    });

    it('не дублирует токен платформы в .env пустым плейсхолдером', () => {
        const file = writeFlow(dir, 'env-token', {
            name: 'env-token',
            platforms: ['telegram'],
            tokens: { telegram: '123:ABC' },
            nodes: [],
            edges: [],
        });
        const out = path.join(dir, 'env-token-out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out, { force: true });
        } finally {
            log.mockRestore();
            warn.mockRestore();
        }
        const env = fs.readFileSync(path.join(out, '.env'), 'utf8');
        expect(env.match(/^TELEGRAM_TOKEN=/gm)).toHaveLength(1);
        expect(loadEnvFile(path.join(out, '.env')).data?.TELEGRAM_TOKEN).toBe('123:ABC');
    });

    it.each(["p@ss #1 'q'", "p\"ass #1 'q'"])(
        'пароль Mongo с кавычками читается без искажения',
        (pass) => {
            const file = writeFlow(dir, 'mongo-quote', {
                name: 'mongo-quote',
                nodes: [],
                edges: [],
                database: {
                    type: 'mongo',
                    config: { host: 'localhost', database: 'bot', user: 'dbuser', pass },
                },
            });
            const out = path.join(dir, 'mongo-quote-out');
            const log = jest.spyOn(console, 'log').mockImplementation(() => {});
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                generateFromFlow(file, out);
            } finally {
                log.mockRestore();
                warn.mockRestore();
            }
            const envPath = path.join(out, '.env');
            const loaded = loadEnvFile(envPath).data as Record<string, string> | undefined;
            expect(loaded?.DB_PASSWORD).toBe(pass);
            const raw = fs.readFileSync(envPath, 'utf8');
            expect(raw).toContain('DB_PASSWORD=');
        },
    );

    it('platforms: [] согласует README и .env с fullPlatforms', () => {
        const file = writeFlow(dir, 'all-platforms', {
            name: 'all-platforms',
            platforms: [],
            nodes: [],
            edges: [],
        });
        const out = path.join(dir, 'all');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out);
        } finally {
            log.mockRestore();
            warn.mockRestore();
        }
        const env = fs.readFileSync(path.join(out, '.env'), 'utf8');
        for (const name of [
            'TELEGRAM_TOKEN',
            'VK_TOKEN',
            'MAX_TOKEN',
            'VIBER_TOKEN',
            'ALISA_TOKEN',
            'MARUSIA_TOKEN',
            'SMARTAPP_TOKEN',
        ]) {
            expect(env).toContain(`${name}=`);
        }
        const readme = fs.readFileSync(path.join(out, 'README.md'), 'utf8');
        expect(readme).toContain('TELEGRAM_TOKEN');
        expect(readme).toContain('ALISA_TOKEN');
        expect(readme).not.toContain('платформы в flow.json не выбраны');
    });

    it('строит валидное имя npm-пакета из кириллицы и спецсимволов', () => {
        for (const [name, expected] of [
            ['Мой бот', 'moy-bot'],
            ['Cloud bot!', 'cloud-bot'],
        ] as const) {
            const slug = `slug-${expected}`;
            const file = writeFlow(dir, slug, { name, nodes: [], edges: [] });
            const out = path.join(dir, slug);
            const log = jest.spyOn(console, 'log').mockImplementation(() => {});
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                generateFromFlow(file, out);
            } finally {
                log.mockRestore();
                warn.mockRestore();
            }
            const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')) as {
                name: string;
            };
            expect(pkg.name).toBe(expected);
        }
    });

    it('cloud handler не превращает пустое GET-тело в JSON-строку', () => {
        const file = writeFlow(dir, 'cloud', { name: 'cloud', nodes: [], edges: [] });
        const out = path.join(dir, 'cloud-out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out, { useCloud: true });
        } finally {
            log.mockRestore();
            warn.mockRestore();
        }
        const code = fs.readFileSync(path.join(out, 'src/index.ts'), 'utf8');
        expect(code).toContain('event.body === undefined || event.body === null');
        expect(code).toContain(': JSON.stringify(event.body);');
    });

    it('сгенерированный cloud handler передаёт пустое GET-тело пустой строкой', async () => {
        const file = writeFlow(dir, 'cloud-exec', { name: 'cloud-exec', nodes: [], edges: [] });
        const out = path.join(dir, 'cloud-exec-out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out, { useCloud: true });
        } finally {
            log.mockRestore();
            warn.mockRestore();
        }
        const source = fs.readFileSync(path.join(out, 'src/index.ts'), 'utf8');
        const ts = require('typescript') as typeof import('typescript');
        const js = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        }).outputText;
        const captured: Array<{ content: unknown; method: string | undefined }> = [];
        class BotStub {
            setAppMode(): this {
                return this;
            }
            setAppConfig(): this {
                return this;
            }
            setPlatformParams(): this {
                return this;
            }
            use(): this {
                return this;
            }
            addCommand(): this {
                return this;
            }
            async webhookEvent(
                content: unknown,
                _headers: unknown,
                _ip: unknown,
                options?: { method?: string },
            ): Promise<{ statusCode: number; headers?: Record<string, string>; body: unknown }> {
                captured.push({ content, method: options?.method });
                return { statusCode: 200, headers: {}, body: { ok: true } };
            }
        }
        const exportsObj: { handler?: (event: Record<string, unknown>) => Promise<unknown> } = {};
        const mod = { exports: exportsObj };
        const req = (name: string): unknown => {
            if (name === 'umbot') {
                return {
                    Bot: BotStub,
                    BotController: class {},
                    FALLBACK_COMMAND: '*',
                };
            }
            if (name === 'umbot/plugins') {
                return {
                    TelegramAdapter: class {},
                    FileAdapter: class {},
                };
            }
            if (name === './utils') {
                return { setText: (): void => {} };
            }
            throw new Error(`unexpected import ${name}`);
        };
        vm.runInNewContext(js, {
            require: req,
            exports: exportsObj,
            module: mod,
            Buffer,
            URLSearchParams,
            console,
        });
        const handler = mod.exports.handler;
        expect(handler).toBeDefined();
        const res = await handler?.({ httpMethod: 'GET', path: '/', headers: {} });
        expect(res).toMatchObject({ statusCode: 200 });
        expect(captured[0]?.content).toBe('');
        expect(captured[0]?.method).toBe('GET');
    });

    it('шаблоны create содержат /start в welcome и FileAdapter в минимальных шаблонах', () => {
        const root = path.resolve(__dirname, '../..');
        const defaultParams = require(path.join(root, 'cli/template/config/defaultParams.js')) as {
            params: { intents: Array<{ name: string; slots: string[] }> };
        };
        const quizParams = require(path.join(root, 'cli/template/config/quizParams.js')) as {
            params: { intents: Array<{ name: string; slots: string[] }> };
        };
        expect(defaultParams.params.intents.find((i) => i.name === 'welcome')?.slots).toContain(
            '/start',
        );
        expect(quizParams.params.intents.find((i) => i.name === 'welcome')?.slots).toContain(
            '/start',
        );
        for (const template of ['indexMin.ts.text', 'indexDevMin.ts.text']) {
            const code = fs.readFileSync(path.join(root, 'cli/template', template), 'utf8');
            expect(code).toContain('FileAdapter');
            expect(code).toContain('bot.use(new FileAdapter());');
        }
    });
});

describe('CLI: CreateController имена и add docker/deploy', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('audit-create');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('кириллическое имя проекта: каталог и TS-имена сохраняются, пакет и образ валидны', async () => {
        const ctrl = new CreateController();
        ctrl.params = { path: dir };
        await ctrl.init('Мой бот', CreateController.T_DEFAULT);

        const files = fs.readdirSync(path.join(dir, 'src/config'));
        expect(files).toContain('Мой_ботConfig.ts');
        expect(fs.existsSync(path.join(dir, 'src/controller/Мой_ботController.ts'))).toBe(true);
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
            name: string;
        };
        expect(pkg.name).toBe('moy-bot');
        expectProjectToTypeCheck(dir);
    });

    it('Unicode-цифры и символы категории No дают компилируемые TS-имена', async () => {
        for (const [rawName, expectedName] of [
            ['²bot', '_bot'],
            ['١٢٣', '_١٢٣'],
        ] as const) {
            const projectDir = path.join(dir, `u-${expectedName}`);
            const ctrl = new CreateController();
            ctrl.params = { path: projectDir };
            await ctrl.init(rawName, CreateController.T_DEFAULT);
            expect(
                fs.existsSync(
                    path.join(projectDir, 'src', 'controller', `${expectedName}Controller.ts`),
                ),
            ).toBe(true);
            expectProjectToTypeCheck(projectDir);
        }
    });

    it('add docker/deploy читает имя пакета и порт из существующего проекта', () => {
        fs.writeFileSync(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'my-service', version: '1.0.0' }),
            'utf8',
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'src/index.ts'),
            "import { Bot } from 'umbot';\nconst bot = new Bot();\nbot.start('0.0.0.0', 4123);\n",
            'utf8',
        );
        const ctrl = new CreateController();
        ctrl.createDockerFile(dir);
        ctrl.createDeployFile(dir);
        const docker = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
        const deploy = fs.readFileSync(path.join(dir, '.github/workflows/deploy.yml'), 'utf8');
        expect(docker).toContain('EXPOSE 4123');
        expect(deploy).toContain('my-service');
        expect(deploy).toContain('-p 4123:4123');
    });

    it('add deploy сохраняет «_» в имени образа проекта старого формата', () => {
        fs.writeFileSync(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'my_service', version: '1.0.0' }),
            'utf8',
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'src/index.ts'),
            "import { Bot } from 'umbot';\nconst bot = new Bot();\nbot.start('0.0.0.0', 4123);\n",
            'utf8',
        );
        const ctrl = new CreateController();
        ctrl.createDockerFile(dir);
        ctrl.createDeployFile(dir);
        const deploy = fs.readFileSync(path.join(dir, '.github/workflows/deploy.yml'), 'utf8');
        expect(deploy).toContain('my_service');
        expect(deploy).not.toContain('my-service');
    });
});

describe('CLI: разбор флагов, коды выхода и stats', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('audit-console');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    function withExitCode(): { restore: () => void } {
        const prev = process.exitCode;
        process.exitCode = undefined;
        return {
            restore: (): void => {
                process.exitCode = prev;
            },
        };
    }

    it('create from-flow понимает --output=path', async () => {
        const flow = writeFlow(dir, 'flow', { name: 'flag-eq', nodes: [], edges: [] });
        const out = path.join(dir, 'out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await runMain({ command: 'create' }, [
                'node',
                'umbot',
                'create',
                'from-flow',
                flow,
                `--output=${out}`,
            ]);
            expect(fs.existsSync(path.join(out, 'src/index.ts'))).toBe(true);
        } finally {
            log.mockRestore();
            warn.mockRestore();
        }
    });

    it('ошибки значения флага и неизвестная команда дают код 1', async () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const exit = withExitCode();
        try {
            await runMain({ command: 'create' }, [
                'node',
                'umbot',
                'create',
                'from-flow',
                'f.json',
                '--output',
            ]);
            expect(process.exitCode).toBe(1);
            process.exitCode = undefined;

            await runMain({ command: 'doctor' }, ['node', 'umbot', 'doctor', '--env']);
            expect(process.exitCode).toBe(1);
            process.exitCode = undefined;

            await runMain({ command: 'stats' }, ['node', 'umbot', 'stats', '--log']);
            expect(process.exitCode).toBe(1);
            process.exitCode = undefined;

            await runMain({ command: 'unknown-cmd' }, ['node', 'umbot', 'unknown-cmd']);
            expect(process.exitCode).toBe(1);
            expect(error).toHaveBeenCalled();
        } finally {
            exit.restore();
            error.mockRestore();
            log.mockRestore();
        }
    });

    it('stats читает JSON-логи и не считает предупреждение ошибкой из-за слова error', () => {
        const logFile = path.join(dir, 'app.log');
        fs.writeFileSync(
            logFile,
            [
                JSON.stringify({
                    time: 't',
                    level: 'warn',
                    msg: 'request error handled',
                    meta: { duration: 12 },
                }),
                JSON.stringify({ time: 't', level: 'error', msg: 'boom', meta: { latency: 20 } }),
                'WARN: error text inside warning',
            ].join('\n'),
            'utf8',
        );
        const stats = computeLogStats(logFile);
        expect(stats.total).toBe(3);
        expect(stats.errors).toBe(1);
        expect(stats.warnings).toBe(2);
        expect(stats.p50).toBe(12);
        expect(stats.p99).toBe(20);
    });

    it('stats понимает русские маркеры уровня и единицу «мс»', () => {
        const logFile = path.join(dir, 'unicode.log');
        fs.writeFileSync(
            logFile,
            ['Ошибка отправки сообщения', 'Предупреждение: Duration: 45мс'].join('\n'),
            'utf8',
        );
        const stats = computeLogStats(logFile);
        expect(stats.total).toBe(2);
        expect(stats.errors).toBe(1);
        expect(stats.warnings).toBe(1);
        expect(stats.p50).toBe(45);
    });

    it('stats --log=path работает', async () => {
        const logFile = path.join(dir, 'app.log');
        fs.writeFileSync(logFile, 'ERROR boom\n', 'utf8');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const prevExitCode = process.exitCode;
        process.exitCode = undefined;
        try {
            await runMain({ command: 'stats' }, ['node', 'umbot', 'stats', `--log=${logFile}`]);
            const output = log.mock.calls.map((call) => String(call[0])).join('\n');
            expect(output).toMatch(/Записей всего:\s+1/);
            expect(output).toMatch(/Ошибок:\s+1/);
            expect(process.exitCode ?? 0).toBe(0);
        } finally {
            process.exitCode = prevExitCode;
            log.mockRestore();
        }
    });
});

describe('CLI: scaffold', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('audit-scaffold');
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('отклоняет зарезервированные слова TypeScript/JavaScript', () => {
        for (const word of ['constructor', 'async', 'type', 'readonly']) {
            expect(() => parseName(word, [])).toThrow('зарезервированное слово');
        }
    });

    it('каркас платформы проверяет типы полей «грязного» запроса', () => {
        const res = addScaffold('platform', 'discord', { cwd: dir });
        const source = fs.readFileSync(path.join(dir, res.files[0]!), 'utf8');
        expect(source).toContain("typeof query === 'object'");
        expect(source).toContain("typeof query.user_id === 'string'");
        expect(source).toContain("typeof query.text === 'string'");
        expect(source).toContain('Number.isInteger(query.message_id)');
        expect(source).not.toContain('query.text ??');
    });
});
