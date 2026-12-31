import fs = require('node:fs');
import * as path from 'path';
import { main, generateEnv } from '../../cli/controllers/ConsoleController.js';
import { utils } from '../../cli/utils.js';

/**
 * main() в CLI не типизирован (JS): TS вывел param из значения по умолчанию,
 * где command/appName равны null. Обёртка описывает фактический контракт вызова.
 */
type CliMainParams = {
    command?: string | null;
    appName?: string | null;
    mode?: string;
    hostname?: string;
    port?: number;
    params?: Record<string, unknown>;
};

const runMain = main as (params: CliMainParams, argv: string[]) => Promise<void>;

/**
 * Security-тесты CLI: права .env с секретами, предупреждение о пути проекта
 * вне текущего каталога и внятное сообщение при переполнении стека в from-flow.
 */

// mode .env проверяем только на POSIX: на Windows chmod игнорируется файловой системой
const itPosix = process.platform === 'win32' ? it.skip : it;

describe('CLI security: права .env', () => {
    const tmpDir = path.join(__dirname, '__env_security_tmp__');

    beforeEach(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        fs.mkdirSync(tmpDir, { recursive: true });
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
    });
    afterEach(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        jest.restoreAllMocks();
    });

    itPosix('create с isEnv пишет .env с правами 0600 (секреты не читаемы другими)', async () => {
        const projectDir = path.join(tmpDir, 'env-mode-bot');
        await runMain(
            {
                command: 'create',
                appName: 'env_mode_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    isEnv: true,
                    params: { telegram_token: 'SECRET-TELEGRAM-TOKEN' },
                },
            },
            ['node', 'umbot', 'create', 'env_mode_bot'],
        );

        const envPath = path.join(projectDir, '.env');
        expect(fs.readFileSync(envPath, 'utf8')).toContain('TELEGRAM_TOKEN=SECRET-TELEGRAM-TOKEN');
        expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    });

    itPosix('generateEnv пишет .env с правами 0600', () => {
        const envPath = path.join(tmpDir, '.env');
        generateEnv(true, envPath);
        expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    });

    itPosix('writeEnvSecure с append ужесточает права ранее созданного файла', () => {
        const envPath = path.join(tmpDir, 'append.env');
        fs.writeFileSync(envPath, 'TOKEN=old\n', { mode: 0o644 });

        utils.writeEnvSecure(envPath, 'TOKEN2=new\n', { append: true });

        expect(fs.readFileSync(envPath, 'utf8')).toBe('TOKEN=old\nTOKEN2=new\n');
        expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    });

    it.each([false, true])(
        'отказ fchmod оставляет существующий .env целым (append=%s)',
        (append) => {
            const envPath = path.join(tmpDir, 'protected.env');
            fs.writeFileSync(envPath, 'TOKEN=existing\n');
            const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
            const denied = new Error('Невозможно выставить права');
            jest.spyOn(fs, 'fchmodSync').mockImplementation(() => {
                throw denied;
            });
            Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
            try {
                expect(() => utils.writeEnvSecure(envPath, 'TOKEN=new\n', { append })).toThrow(
                    denied,
                );
                expect(fs.readFileSync(envPath, 'utf8')).toBe('TOKEN=existing\n');
            } finally {
                Object.defineProperty(process, 'platform', platform);
            }
        },
    );

    itPosix('from-flow создаёт .env с правами 0600', async () => {
        const flowPath = path.join(tmpDir, 'flow.json');
        fs.writeFileSync(
            flowPath,
            JSON.stringify({
                name: 'env-append-flow',
                nodes: [{ id: 'start', type: 'response', response: { text: 'Привет' } }],
                edges: [],
            }),
        );
        const projectDir = path.join(tmpDir, 'env-append-bot');
        await runMain({ command: 'create' }, [
            'node',
            'umbot',
            'create',
            'from-flow',
            flowPath,
            '--output',
            projectDir,
        ]);

        expect(fs.existsSync(path.join(projectDir, '.env'))).toBe(true);
        expect(fs.statSync(path.join(projectDir, '.env')).mode & 0o777).toBe(0o600);
    });
});

describe('CLI security: предупреждение о params.path вне текущего каталога', () => {
    const tmpDir = path.join(__dirname, '__path_warning_tmp__');

    beforeEach(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        fs.mkdirSync(tmpDir, { recursive: true });
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
    });
    afterEach(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        jest.restoreAllMocks();
    });

    it('params.path вне cwd даёт предупреждение, проект создаётся по указанному пути', async () => {
        const workingDir = path.join(tmpDir, 'work');
        fs.mkdirSync(workingDir);
        jest.spyOn(process, 'cwd').mockReturnValue(workingDir);
        const outsideDir = path.join(tmpDir, 'outside');
        const existsAtWarning: boolean[] = [];
        (console.warn as jest.Mock).mockImplementation((msg: string) => {
            if (msg.includes('params.path')) {
                existsAtWarning.push(fs.existsSync(outsideDir));
            }
        });

        try {
            await runMain(
                {
                    command: 'create',
                    appName: 'outside_bot',
                    mode: 'prod',
                    hostname: '0.0.0.0',
                    port: 3000,
                    params: { path: outsideDir },
                },
                ['node', 'umbot', 'create', 'outside_bot'],
            );

            const warn = (console.warn as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n');
            expect(warn).toContain('ВНИМАНИЕ / WARNING: params.path');
            expect(warn).toContain('вне текущего каталога');
            expect(existsAtWarning).toEqual([false]);
            expect(fs.existsSync(path.join(outsideDir, 'package.json'))).toBe(true);
        } finally {
            if (fs.existsSync(outsideDir)) {
                fs.rmSync(outsideDir, { recursive: true, force: true });
            }
        }
    });

    it('params.path внутри cwd не даёт предупреждения', async () => {
        const projectDir = path.join(tmpDir, 'inside-bot');

        await runMain(
            {
                command: 'create',
                appName: 'inside_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: { path: projectDir },
            },
            ['node', 'umbot', 'create', 'inside_bot'],
        );

        expect(
            (console.warn as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n'),
        ).not.toContain('params.path');
    });
});

describe('CLI security: сообщение при переполнении стека в from-flow', () => {
    const tmpDir = path.join(__dirname, '__rangeerror_tmp__');
    const NODES_COUNT = 20000;

    beforeAll(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        fs.mkdirSync(tmpDir, { recursive: true });
        // Длинная цепочка executable-блоков: генератор идёт по ней рекурсивно
        const nodes = Array.from({ length: NODES_COUNT }, (_, i) => ({
            id: `n${i}`,
            type: 'response',
            response: { text: `шаг ${i}` },
        }));
        const edges = Array.from({ length: NODES_COUNT - 1 }, (_, i) => ({
            from: `n${i}`,
            to: `n${i + 1}`,
            type: 'next',
        }));
        fs.writeFileSync(
            path.join(tmpDir, 'chain-flow.json'),
            JSON.stringify({ name: 'chain-flow', nodes, edges }),
        );
    });
    afterAll(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('RangeError превращается в сообщение с решением, а не сырой текст V8', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
        const errorSpy = jest.spyOn(console, 'error').mockImplementation();
        const savedExitCode = process.exitCode;
        process.exitCode = 0;
        let exitCode: number | string | undefined;

        try {
            await runMain({ command: 'create' }, [
                'node',
                'umbot',
                'create',
                'from-flow',
                path.join(tmpDir, 'chain-flow.json'),
                '--output',
                path.join(tmpDir, 'chain-out'),
            ]);
            exitCode = process.exitCode;
        } finally {
            process.exitCode = savedExitCode;
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }

        const errors = errorSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
        errorSpy.mockRestore();
        expect(errors).toContain('сценарий слишком велик для генерации');
        expect(errors).toContain('command');
        expect(errors).not.toContain('Maximum call stack');
        expect(exitCode).toBe(1);
        // Аварийный путь не оставляет сгенерированных файлов проекта.
        expect(fs.existsSync(path.join(tmpDir, 'chain-out', 'src', 'index.ts'))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, 'chain-out', 'package.json'))).toBe(false);
    });
});

describe('CLI security: симлинк/junction в params.path', () => {
    const tmpDir = path.join(__dirname, '__symlink_tmp__');

    beforeEach(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        fs.mkdirSync(tmpDir, { recursive: true });
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
    });
    afterEach(() => {
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        jest.restoreAllMocks();
    });

    it('create через junction на непустую папку отклоняется без --force, файлы жертвы целы', async () => {
        // Junction на Windows создаётся без прав администратора; на POSIX — обычный dir-симлинк.
        const victimDir = path.join(tmpDir, 'victim-project');
        fs.mkdirSync(victimDir);
        fs.writeFileSync(path.join(victimDir, 'victim.txt'), 'VICTIM');

        const linkPath = path.join(tmpDir, 'link-to-victim');
        fs.symlinkSync(victimDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

        // Точка входа создаёт и каталог (mkdirSync), и .env: оба должны быть отклонены
        // проверкой непустоты через симлинк, как это делает прямой путь.
        await expect(
            runMain(
                {
                    command: 'create',
                    appName: 'via_link_bot',
                    mode: 'prod',
                    hostname: '0.0.0.0',
                    port: 3000,
                    params: { path: linkPath },
                },
                ['node', 'umbot', 'create', 'via_link_bot'],
            ),
        ).rejects.toThrow(/не пустая|--force/);

        // Файл жертвы не затронут
        expect(fs.readFileSync(path.join(victimDir, 'victim.txt'), 'utf8')).toBe('VICTIM');
        // И сгенерированный проект не попал в жертву через ссылку
        expect(fs.existsSync(path.join(victimDir, 'package.json'))).toBe(false);
    });

    it('create --force не пишет через junction src наружу', async () => {
        const victimDir = path.join(tmpDir, 'victim-src');
        fs.mkdirSync(victimDir);
        fs.writeFileSync(path.join(victimDir, 'keep.txt'), 'KEEP');

        const projectDir = path.join(tmpDir, 'project-with-src-link');
        fs.mkdirSync(projectDir);
        fs.symlinkSync(
            victimDir,
            path.join(projectDir, 'src'),
            process.platform === 'win32' ? 'junction' : 'dir',
        );

        await expect(
            runMain(
                {
                    command: 'create',
                    appName: 'linked_src_bot',
                    mode: 'prod',
                    hostname: '0.0.0.0',
                    port: 3000,
                    params: { path: projectDir },
                },
                ['node', 'umbot', 'create', 'linked_src_bot', '--force'],
            ),
        ).rejects.toThrow(/ссылк|за пределы/);

        expect(fs.readFileSync(path.join(victimDir, 'keep.txt'), 'utf8')).toBe('KEEP');
        expect(fs.existsSync(path.join(victimDir, 'index.ts'))).toBe(false);
    });
});
