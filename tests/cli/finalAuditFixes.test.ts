/**
 * Регрессионные тесты финальных исправлений CLI и генератора from-flow:
 * защита env-секретов, арифметика/литералы, BOM, откат записи, конфиг create.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { generateFromFlow, validateFlowSchema } from '../../cli/flowGenerator';
import { utils } from '../../cli/utils.js';
import { main } from '../../cli/controllers/ConsoleController.js';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';
import { canSymlinkFile } from '../helpers/envCaps';

const CreateController = require('../../cli/controllers/CreateController.js').create;
const itFileSymlink = canSymlinkFile ? it : it.skip;

type CliMainParams = {
    command?: string | null;
    appName?: string | null;
    mode?: string;
    hostname?: string;
    port?: number;
    params?: Record<string, unknown>;
};
const runMain = main as (params: CliMainParams, argv: string[]) => Promise<void>;

function writeFlow(dir: string, name: string, doc: unknown, bom = false): string {
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, `${bom ? '\uFEFF' : ''}${JSON.stringify(doc)}`, 'utf8');
    return file;
}

/** Документ с одним http_request-действием. */
function httpDoc(headers: unknown, body?: unknown): Record<string, unknown> {
    return {
        name: 'http-bot',
        nodes: [
            {
                type: 'command',
                id: 'c1',
                name: 'ask',
                slots: ['ask'],
                actions: [
                    {
                        type: 'http_request',
                        url: 'https://api.example.com/data',
                        method: body !== undefined ? 'POST' : 'GET',
                        headers,
                        ...(body !== undefined ? { body } : {}),
                    },
                ],
                response: { text: 'ok', buttons: [] },
            },
        ],
        edges: [],
    };
}

describe('CLI: flowGenerator — env-секреты и BOM', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('final-cli-flow');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it.each([
        'TELEGRAM_TOKEN',
        'DB_PASSWORD',
        'DATABASE_URL',
        'PGPASSWORD',
        'MONGO_URI',
        'REDIS_URL',
        'SENTRY_DSN',
        'API_BASE',
        'http_proxy',
        'HTTP_PROXY',
        'HTTP_HOST',
        'HTTP_COOKIE',
        'HTTP_AUTHORIZATION',
    ])('запрещает {{env.%s}} в flow', (name) => {
        const file = writeFlow(dir, `env-${name}`, httpDoc({ 'X-Key': `{{env.${name}}}` }));
        const errors = validateFlowSchema(file).join('\n');
        expect(errors).toContain('только переменные с префиксом HTTP_');
        expect(() => generateFromFlow(file, path.join(dir, 'out'))).toThrow(
            'Некорректный flow.json',
        );
        expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
    });

    it.each([
        ['headers', '{"X-K":"\\u007b\\u007benv.TELEGRAM_TOKEN\\u007d\\u007d"}', undefined],
        ['body', { 'X-Id': '1' }, '{"x":"\\u007b\\u007b\\u0065nv.TELEGRAM_TOKEN\\u007d\\u007d"}'],
    ])('не обходит validate экранированным именем в JSON-строке %s', (_kind, headers, body) => {
        const file = writeFlow(dir, 'env-escaped', httpDoc(headers, body));
        const errors = validateFlowSchema(file).join('\n');
        expect(errors).toContain('TELEGRAM_TOKEN');
        expect(() => generateFromFlow(file, path.join(dir, 'out'))).toThrow(
            'Некорректный flow.json',
        );
        expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
    });

    it('разрешает собственные HTTP_* переменные http_request', () => {
        const file = writeFlow(dir, 'env-http', httpDoc({ 'X-Key': '{{env.HTTP_MY_KEY}}' }));
        expect(validateFlowSchema(file)).toEqual([]);
        const out = path.join(dir, 'out');
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out);
        } finally {
            warn.mockRestore();
        }
        const code = fs.readFileSync(path.join(out, 'src', 'index.ts'), 'utf8');
        expect(code).toContain("env('HTTP_MY_KEY')");
    });

    it('сгенерированный env() читает только имена из flow с префиксом HTTP_', () => {
        const file = writeFlow(
            dir,
            'env-runtime',
            httpDoc(
                { 'X-Key': '{{env.HTTP_MY_KEY}}' },
                '{"x":"\\u007b\\u007b\\u0065nv.HTTP_BODY_KEY\\u007d\\u007d"}',
            ),
        );
        const out = path.join(dir, 'out');
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            generateFromFlow(file, out);
        } finally {
            warn.mockRestore();
        }
        const source = fs.readFileSync(path.join(out, 'src', 'utils.ts'), 'utf8');
        const js = ts.transpileModule(source, {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const values: Record<string, string> = {
            TELEGRAM_TOKEN: 'secret',
            DATABASE_URL: 'postgres://user:pass@host/db',
            HTTP_PROXY: 'http://proxy',
            HTTP_MY_KEY: 'from-env',
            HTTP_BODY_KEY: 'body',
        };
        const prevEnv = { ...process.env };
        Object.assign(process.env, values);
        try {
            const envPath = path.join(dir, 'utils.cjs');
            fs.writeFileSync(
                envPath,
                js.replace(
                    /require\("umbot"\)/g,
                    `{ loadEnvFile: () => ({ data: { HTTP_MY_KEY: 'from-file' } }) }`,
                ),
            );
            const { env } = require(envPath) as { env: (name: string) => string };
            expect(env('TELEGRAM_TOKEN')).toBe('');
            expect(env('DATABASE_URL')).toBe('');
            expect(env('HTTP_PROXY')).toBe('');
            expect(env('HTTP_MY_KEY')).toBe('from-file');
            expect(env('HTTP_BODY_KEY')).toBe('body');
        } finally {
            for (const key of Object.keys(values)) {
                if (prevEnv[key] === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = prevEnv[key];
                }
            }
        }
    });

    it('чтение flow.json с BOM не ломает validate и генерацию', () => {
        const file = writeFlow(dir, 'bom', { name: 'bom-bot', nodes: [], edges: [] }, true);
        expect(validateFlowSchema(file)).toEqual([]);
        const out = path.join(dir, 'out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            generateFromFlow(file, out);
        } finally {
            log.mockRestore();
        }
        expect(fs.existsSync(path.join(out, 'src', 'index.ts'))).toBe(true);
    });
});

describe('CLI: flowGenerator — арифметика и литералы условий', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('final-cli-expr');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('канонизирует числа и оборачивает унарные операторы в скобки', () => {
        const file = writeFlow(dir, 'arith', {
            name: 'arith-bot',
            nodes: [
                {
                    type: 'command',
                    id: 'c1',
                    name: 'calc',
                    slots: ['calc'],
                    actions: [
                        { type: 'set_variable', field: 'a', value: '007 + 1' },
                        { type: 'set_variable', field: 'b', value: '--1' },
                        { type: 'set_variable', field: 'c', value: '++1' },
                    ],
                    conditions: [
                        {
                            variable: 'code',
                            operator: 'eq',
                            value: '01',
                            responseTrue: { text: 'yes' },
                            responseFalse: { text: 'no' },
                        },
                    ],
                    response: { text: 'ok', buttons: [] },
                },
            ],
            edges: [],
        });
        const out = path.join(dir, 'out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            generateFromFlow(file, out);
        } finally {
            log.mockRestore();
        }
        const code = fs.readFileSync(path.join(out, 'src', 'index.ts'), 'utf8');
        expect(code).toContain('7 + 1');
        expect(code).not.toMatch(/=\s*007/);
        expect(code).toContain('-(-(1))');
        expect(code).toContain('+(+(1))');
        // «01» — строка, а не восьмеричный литерал.
        expect(code).toContain("isEqual(ctrl.userData.code, '01')");
        expect(code).not.toContain('isEqual(ctrl.userData.code, 01)');
    });
});

describe('CLI: flowGenerator — откат файлов при ошибке', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('final-cli-rollback');
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        await removeTestDir(dir);
    });

    it('возвращает перезаписанные файлы и удаляет новые при сбое записи', () => {
        const file = writeFlow(dir, 'rollback', { name: 'rollback-bot', nodes: [], edges: [] });
        const out = path.join(dir, 'out');
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'package.json'), 'ORIGINAL');
        const original = utils.writeProjectFile.bind(utils);
        jest.spyOn(utils, 'writeProjectFile').mockImplementation((root, target, content) => {
            if (String(target).endsWith('README.md')) {
                throw new Error('disk full');
            }
            original(root, target, content);
        });
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            expect(() => generateFromFlow(file, out, { force: true })).toThrow('disk full');
        } finally {
            log.mockRestore();
        }
        expect(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).toBe('ORIGINAL');
        expect(fs.existsSync(path.join(out, 'src', 'index.ts'))).toBe(false);
        expect(fs.existsSync(path.join(out, 'tsconfig.json'))).toBe(false);
    });
});

describe('CLI: create config.json — частичный db, лишние поля и токены', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('final-cli-create');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('мержит частичный db, добавляет as IAppConfig/IAppParam и чистит токены', async () => {
        const ctrl = new CreateController();
        ctrl.params = { config: { db: { host: 'mongo-host' }, extra: 1 }, params: { extra: 2 } };
        const config = ctrl._initConfig({ db: { host: 'localhost', database: 'bot' } });
        expect(config).toContain('"host": "mongo-host"');
        expect(config).toContain('"database": "bot"');
        expect(config).toContain('as IAppConfig');
        const params = ctrl._initParams({ welcome_text: 'Привет' });
        expect(params).toContain('as IAppParam');
        expect(params).toContain('"extra": 2');
    });

    it('проверяет строковые слоты с флагами рантайма', () => {
        const file = writeFlow(dir, 'unicode', {
            name: 'bot',
            nodes: [
                {
                    type: 'command',
                    id: 'test',
                    name: 'test',
                    slots: ['a{'],
                    isPattern: true,
                    response: { text: 'ok' },
                },
            ],
            edges: [],
        });
        expect(validateFlowSchema(file).join(' ')).toContain('некорректное регулярное выражение');
    });

    it('откатывает create --force при ошибке записи .env', async () => {
        const out = path.join(dir, 'failed-env');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'package.json'), 'original');
        const write = jest.spyOn(utils, 'writeEnvSecure').mockImplementation(() => {
            throw new Error('env failure');
        });
        try {
            await expect(
                runMain({ command: 'create', appName: 'bot', params: { path: out } }, [
                    'node',
                    'umbot',
                    'create',
                    'bot',
                    '--force',
                ]),
            ).rejects.toThrow('env failure');
        } finally {
            write.mockRestore();
        }
        expect(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).toBe('original');
        expect(fs.readdirSync(out)).toEqual(['package.json']);
    });

    it('длинное имя проекта укорачивается без потери уникальности', async () => {
        const longPrefix = 'a'.repeat(120);
        const initLong = async (suffix: string): Promise<string[]> => {
            const ctrl = new CreateController();
            const out = path.join(dir, `long-name-${suffix}`);
            ctrl.params = { path: out };
            await ctrl.init(`${longPrefix}_${suffix}`, CreateController.T_DEFAULT);
            return fs.readdirSync(path.join(out, 'src', 'config'));
        };
        const configsOne = await initLong('one');
        const configsTwo = await initLong('two');
        expect(configsOne.length).toBeGreaterThan(0);
        expect(Math.max(...configsOne.map((name) => name.length))).toBeLessThanOrEqual(75);
        // Хэш-суффикс сохраняет различие имён с одинаковым длинным префиксом.
        expect(configsOne).not.toEqual(configsTwo);
    });

    itFileSymlink('отклоняет .env-симлинк до создания проекта', async () => {
        const out = path.join(dir, 'env-link-project');
        fs.mkdirSync(out, { recursive: true });
        fs.symlinkSync(path.join(dir, 'outside.env'), path.join(out, '.env'));
        const ctrl = new CreateController();
        ctrl.params = { path: out };
        ctrl.flags = ['--force'];
        await expect(ctrl.init('envlink', CreateController.T_DEFAULT)).rejects.toThrow(
            'символической ссылкой',
        );
        expect(fs.existsSync(path.join(out, 'src', 'index.ts'))).toBe(false);
    });

    it('isEnv переносит smartapp_token в .env и сохраняет db.options', async () => {
        const out = path.join(dir, 'smartapp-env');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await runMain(
                {
                    command: 'create',
                    appName: 'smartapp_env',
                    mode: 'prod',
                    hostname: '0.0.0.0',
                    port: 3000,
                    params: {
                        path: out,
                        isEnv: true,
                        params: { smartapp_token: 'SECRET-SMARTAPP' },
                        config: {
                            db: {
                                host: 'mongo-host',
                                user: 'mongo-user',
                                pass: 'mongo-pass',
                                database: 'bot',
                                options: { port: 27017, tls: true },
                            },
                        },
                    },
                },
                ['node', 'umbot', 'create', 'smartapp_env'],
            );
        } finally {
            log.mockRestore();
            warn.mockRestore();
        }
        const paramsFile = fs.readFileSync(
            path.join(out, 'src', 'config', 'smartapp_envParams.ts'),
            'utf8',
        );
        expect(paramsFile).not.toContain('SECRET-SMARTAPP');
        expect(paramsFile).not.toContain('smartapp_token');
        const configFile = fs.readFileSync(
            path.join(out, 'src', 'config', 'smartapp_envConfig.ts'),
            'utf8',
        );
        expect(configFile).not.toContain('mongo-host');
        expect(configFile).not.toContain('mongo-pass');
        expect(configFile).toContain('27017');
        expect(configFile).toContain('tls');
        const env = fs.readFileSync(path.join(out, '.env'), 'utf8');
        expect(env).toContain('SMARTAPP_TOKEN=SECRET-SMARTAPP');
        expect(env).toContain('DB_PASSWORD=mongo-pass');
    });
});

describe('CLI: flowGenerator — строгая валидация действий и типов', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('final-cli-strict');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('требует непустой url у http_request и проверяет типы fallback/database/version/conditions', () => {
        const file = writeFlow(dir, 'strict', {
            name: 'strict-bot',
            version: 5,
            fallback: 'oops',
            database: { type: 'postgres' },
            nodes: [
                {
                    type: 'command',
                    id: 'c1',
                    name: 'ask',
                    slots: ['ask'],
                    actions: [{ type: 'http_request', url: '   ', method: 'GET' }],
                    conditions: [
                        {
                            variable: { a: 1 },
                            operator: 'eq',
                            value: { b: 2 },
                            responseTrue: { text: 'y' },
                        },
                    ],
                    response: { text: 'ok', buttons: [] },
                },
            ],
            edges: [],
        });
        const errors = validateFlowSchema(file).join('\n');
        expect(errors).toContain('требуется непустой URL');
        expect(errors).toContain('fallback');
        expect(errors).toContain('version');
        expect(errors).toContain('database.type');
        expect(errors).toContain('conditions[0].variable');
        expect(errors).toContain('conditions[0].value');
    });

    it('database без type считается file и проходит валидацию', () => {
        const file = writeFlow(dir, 'db-default', {
            name: 'db-bot',
            database: {},
            nodes: [],
            edges: [],
        });
        expect(validateFlowSchema(file)).toEqual([]);
        const out = path.join(dir, 'db-out');
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            generateFromFlow(file, out);
        } finally {
            log.mockRestore();
        }
        const code = fs.readFileSync(path.join(out, 'src', 'index.ts'), 'utf8');
        expect(code).toContain('FileAdapter');
    });

    it('не ставит Content-Type: application/json не-JSON телу и ставит его JSON', () => {
        const makeDoc = (body: string): Record<string, unknown> => ({
            name: 'body-bot',
            nodes: [
                {
                    type: 'command',
                    id: 'c1',
                    name: 'send',
                    slots: ['send'],
                    actions: [
                        {
                            type: 'http_request',
                            url: 'https://api.example.com/data',
                            method: 'POST',
                            body,
                        },
                    ],
                    response: { text: 'ok', buttons: [] },
                },
            ],
            edges: [],
        });
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            const rawFile = writeFlow(dir, 'raw-body', makeDoc('a=1&b=2'));
            const rawOut = path.join(dir, 'raw-out');
            generateFromFlow(rawFile, rawOut);
            const rawCode = fs.readFileSync(path.join(rawOut, 'src', 'index.ts'), 'utf8');
            expect(rawCode).not.toContain('application/json');
            expect(rawCode).toContain('a=1&b=2');

            const jsonFile = writeFlow(dir, 'json-body', makeDoc('{"a":1}'));
            const jsonOut = path.join(dir, 'json-out');
            generateFromFlow(jsonFile, jsonOut);
            const jsonCode = fs.readFileSync(path.join(jsonOut, 'src', 'index.ts'), 'utf8');
            expect(jsonCode).toContain('Content-Type');
            expect(jsonCode).toContain('application/json');
        } finally {
            log.mockRestore();
        }
    });

    it('create с нестроковым type завершается понятной ошибкой', async () => {
        await expect(
            runMain(
                {
                    command: 'create',
                    appName: 'bad_type',
                    params: { path: path.join(dir, 'bad-type'), type: 123 },
                },
                ['node', 'umbot', 'create'],
            ),
        ).rejects.toThrow('должно быть строкой');
        expect(fs.existsSync(path.join(dir, 'bad-type'))).toBe(false);
    });

    it('откатывает перезаписанные файлы create при ошибке записи', async () => {
        const out = path.join(dir, 'rollback-project');
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'package.json'), 'ORIGINAL');
        const original = utils.writeProjectFile.bind(utils);
        const spy = jest
            .spyOn(utils, 'writeProjectFile')
            .mockImplementation((root, target, content) => {
                if (String(target).endsWith('.gitignore')) {
                    throw new Error('disk full');
                }
                original(root, target, content);
            });
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const ctrl = new CreateController();
        ctrl.params = { path: out };
        ctrl.flags = ['--force'];
        try {
            await expect(ctrl.init('rollback_proj', CreateController.T_DEFAULT)).rejects.toThrow(
                'disk full',
            );
        } finally {
            spy.mockRestore();
            log.mockRestore();
        }
        expect(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).toBe('ORIGINAL');
        expect(fs.existsSync(path.join(out, 'src', 'index.ts'))).toBe(false);
        expect(fs.existsSync(path.join(out, '.gitignore'))).toBe(false);
    });
});
