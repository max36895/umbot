import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { AppContext } from '../../src';
import {
    computeLogStats,
    generateEnv,
    getDefaultOutputDir,
    main,
} from '../../cli/controllers/ConsoleController.js';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

afterEach(() => {
    jest.restoreAllMocks();
});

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
 * Читает сгенерированный файл конфигурации проекта, сверяя имя с учётом регистра.
 * На Windows/macOS ФС регистронезависима, и неверный регистр в пути проходил
 * локально, но падал в CI на Linux — проверка через readdirSync ловит это везде.
 */
function readGeneratedConfig(projectDir: string, fileName: string): string {
    const configDir = path.join(projectDir, 'src', 'config');
    expect(fs.readdirSync(configDir)).toContain(fileName);
    return fs.readFileSync(path.join(configDir, fileName), 'utf8');
}

describe('CLI stats (computeLogStats)', () => {
    let tmpDir: string;
    let logFile: string;

    beforeEach(() => {
        tmpDir = createTestDir('cli-stats');
        logFile = path.join(tmpDir, 'app.log');
    });
    afterEach(async () => {
        await removeTestDir(tmpDir);
    });

    /** Пишет реальные файлы логов встроенного AppContext в tmpDir. */
    async function writeLogs(
        logFormat: 'text' | 'json',
        write: (ctx: AppContext) => void,
    ): Promise<void> {
        const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const ctx = new AppContext();
        ctx.appMode = 'prod';
        ctx.appConfig.error_log = tmpDir;
        ctx.appConfig.logFormat = logFormat;
        try {
            write(ctx);
            await ctx.close();
        } finally {
            stderrSpy.mockRestore();
        }
    }

    it('текстовые логи AppContext: записи, ошибки и предупреждения с русским текстом', async () => {
        await writeLogs('text', (ctx) => {
            ctx.logError('Ошибка подключения к БД', { host: 'db-host' });
            ctx.logWarn('Текст обрезан до лимита', { original: 'long' });
        });

        // Блок meta/trace с отступами — часть записи, а не отдельные строки.
        expect(computeLogStats(path.join(tmpDir, 'error.log'))).toEqual({
            total: 1,
            errors: 1,
            warnings: 0,
            p50: null,
            p95: null,
            p99: null,
        });
        expect(computeLogStats(path.join(tmpDir, 'warn.log'))).toEqual({
            total: 1,
            errors: 0,
            warnings: 1,
            p50: null,
            p95: null,
            p99: null,
        });
    });

    it('время ответа из предупреждения переводится из секунд в миллисекунды', async () => {
        await writeLogs('text', (ctx) => {
            ctx.logWarn(
                'AlisaAdapter:getContent(): Время ответа составило: 2.6 сек, рекомендуется проверить нагрузку на сервер.',
            );
        });

        const stats = computeLogStats(path.join(tmpDir, 'warn.log'));
        expect(stats.warnings).toBe(1);
        expect(stats.p50).toBe(2600);
        expect(stats.p95).toBe(2600);
        expect(stats.p99).toBe(2600);
    });

    it('JSON-логи AppContext: уровень берётся из поля level, русские сообщения не теряются', async () => {
        await writeLogs('json', (ctx) => {
            ctx.logError('Ошибка сети');
            ctx.logWarn('Время ответа составило: 1.5 сек.');
            ctx.logWarn('Предупреждение о лимите');
        });

        expect(computeLogStats(path.join(tmpDir, 'error.log'))).toEqual({
            total: 1,
            errors: 1,
            warnings: 0,
            p50: null,
            p95: null,
            p99: null,
        });
        const warn = computeLogStats(path.join(tmpDir, 'warn.log'));
        expect(warn.total).toBe(2);
        expect(warn.errors).toBe(0);
        expect(warn.warnings).toBe(2);
        expect(warn.p50).toBe(1500);
    });

    it('русские маркеры уровня распознаются в произвольном текстовом логе', () => {
        fs.writeFileSync(
            logFile,
            [
                '2026-01-01T00:00:00.000Z Ошибка отправки сообщения',
                '2026-01-01T00:00:00.000Z Предупреждение: медленный ответ',
                '2026-01-01T00:00:00.000Z Обычная строка',
            ].join('\n'),
        );

        const stats = computeLogStats(logFile);
        expect(stats.total).toBe(3);
        expect(stats.errors).toBe(1);
        expect(stats.warnings).toBe(1);
    });

    it('смешанный текстовый и JSON-лог не теряет следующую JSON-запись', () => {
        fs.writeFileSync(
            logFile,
            [
                '[2026-01-01T00:00:00.000Z]: Текстовая запись',
                JSON.stringify({
                    time: '2026-01-01T00:00:01.000Z',
                    level: 'warn',
                    msg: 'Время ответа составило: 2 сек.',
                }),
            ].join('\n'),
        );

        const stats = computeLogStats(logFile);
        expect(stats.total).toBe(2);
        expect(stats.warnings).toBe(1);
        expect(stats.p50).toBe(2000);
    });

    it('кидает ошибку при отсутствии файла', () => {
        expect(() => computeLogStats(path.join(tmpDir, 'absent.log'))).toThrow('Файл не найден');
    });

    it('корректно работает с пустым файлом', () => {
        fs.writeFileSync(logFile, '');
        const stats = computeLogStats(logFile);
        expect(stats.total).toBe(0);
        expect(stats.p50).toBeNull();
        expect(stats.errors).toBe(0);
        expect(stats.warnings).toBe(0);
    });

    it('не перезаписывает .env без --force', () => {
        const envFile = path.join(tmpDir, '.env');
        fs.writeFileSync(envFile, 'USER_TOKEN=keep');

        expect(() => generateEnv(false, envFile)).toThrow('Укажите --force');
        expect(fs.readFileSync(envFile, 'utf8')).toBe('USER_TOKEN=keep');

        generateEnv(true, envFile);
        expect(fs.readFileSync(envFile, 'utf8')).toMatch(/^TELEGRAM_TOKEN=$/m);
    });

    it('generateEnv пишет пустые значения: заглушка VK_SECRET_KEY отклоняла бы все запросы VK', () => {
        const envFile = path.join(tmpDir, '.env');
        generateEnv(true, envFile);
        const content = fs.readFileSync(envFile, 'utf8');

        expect(content).not.toContain('your-');
        expect(content).toMatch(/^VK_SECRET_KEY=$/m);
        expect(content).toMatch(/^TELEGRAM_WEBHOOK_SECRET=$/m);
        expect(content).toMatch(/^MAX_WEBHOOK_SECRET=$/m);
        expect(content).toMatch(/^SMARTAPP_TOKEN=$/m);
    });

    it('create без isEnv создаёт .env из шаблона и не перезаписывает существующий', async () => {
        const projectDir = path.join(tmpDir, 'env-template-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
        const createArgs = {
            command: 'create',
            appName: 'env_template_bot',
            mode: 'prod',
            hostname: '0.0.0.0',
            port: 3000,
            params: { path: projectDir },
        };

        await runMain(createArgs, ['node', 'umbot', 'create', 'env_template_bot']);

        const envPath = path.join(projectDir, '.env');
        expect(fs.readFileSync(envPath, 'utf8')).toMatch(/^TELEGRAM_TOKEN=$/m);
        // Конфиг проекта читает этот файл — иначе секрет `umbot webhook` не подхватится
        // Кавычки зависят от того, отформатировал ли проект prettier
        expect(readGeneratedConfig(projectDir, 'env_template_botConfig.ts')).toMatch(
            /["']?env["']?: ["']\.\/\.env["']/,
        );

        fs.writeFileSync(envPath, 'TELEGRAM_TOKEN=real-token\n');
        await runMain(createArgs, ['node', 'umbot', 'create', 'env_template_bot', '--force']);
        expect(fs.readFileSync(envPath, 'utf8')).toBe('TELEGRAM_TOKEN=real-token\n');

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('заполняет пустой TELEGRAM_TOKEN при повторном create с isEnv', async () => {
        const projectDir = path.join(tmpDir, 'env-fill-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
        const createArgs = {
            command: 'create',
            appName: 'env_fill_bot',
            mode: 'prod',
            hostname: '0.0.0.0',
            port: 3000,
            params: { path: projectDir },
        };

        await runMain(createArgs, ['node', 'umbot', 'create', 'env_fill_bot']);
        const envPath = path.join(projectDir, '.env');
        expect(fs.readFileSync(envPath, 'utf8')).toMatch(/^TELEGRAM_TOKEN=$/m);

        await runMain(
            {
                ...createArgs,
                params: {
                    path: projectDir,
                    isEnv: true,
                    params: { telegram_token: 'SECRET-TG' },
                },
            },
            ['node', 'umbot', 'create', 'env_fill_bot', '--force'],
        );
        const envContent = fs.readFileSync(envPath, 'utf8');
        expect(envContent).toMatch(/^TELEGRAM_TOKEN=SECRET-TG$/m);
        expect(envContent).not.toMatch(/^TELEGRAM_TOKEN=$/m);

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('не сохраняет токены в Params.ts при create с isEnv (утечка секретов)', async () => {
        const projectDir = path.join(tmpDir, 'leak-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

        await runMain(
            {
                command: 'create',
                appName: 'leak_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    isEnv: true,
                    params: {
                        welcome_text: 'Привет!',
                        alisa_token: 'SECRET-ALISA-TOKEN',
                        yandex_token: 'SECRET-YANDEX-TOKEN',
                        telegram_token: 'SECRET-TELEGRAM-TOKEN',
                        vk_token: 'SECRET-VK-TOKEN',
                        speech_kit_token: 'speech-flat',
                    },
                    config: {
                        host: 'localhost',
                        port: 3000,
                        db: { host: 'db-host', user: 'db-user', pass: 'db-pass', database: 'db' },
                    },
                },
            },
            ['node', 'umbot', 'create', 'leak_bot'],
        );

        // Токены попадают в .env (который в .gitignore), а не в коммитящийся Params.ts
        const envContent = fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
        expect(envContent).toContain('ALISA_TOKEN=SECRET-ALISA-TOKEN');
        expect(envContent).toContain('TELEGRAM_TOKEN=SECRET-TELEGRAM-TOKEN');
        expect(envContent).toContain('SPEECH_KIT_TOKEN=speech-flat');
        expect(envContent).toContain('DB_HOST=db-host');

        const paramsContent = readGeneratedConfig(projectDir, 'leak_botParams.ts');
        expect(paramsContent).toContain('Привет!');
        expect(paramsContent).not.toContain('SECRET-ALISA-TOKEN');
        expect(paramsContent).not.toContain('SECRET-YANDEX-TOKEN');
        expect(paramsContent).not.toContain('SECRET-TELEGRAM-TOKEN');
        expect(paramsContent).not.toContain('SECRET-VK-TOKEN');
        expect(paramsContent).not.toContain('speech-flat');

        // db-конфиг с паролем также не должен попасть в коммитящийся Config.ts
        const configContent = readGeneratedConfig(projectDir, 'leak_botConfig.ts');
        expect(configContent).not.toContain('db-pass');
        expect(configContent).toContain('./.env');

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('не сохраняет config.tokens в Config.ts при create с isEnv (README-формат токенов)', async () => {
        // Вложенный формат config.tokens.{platform}.token задокументирован в README CLI.
        // Раньше он не мигрировал в .env и сериализовался литералом в коммитящийся Config.ts.
        const projectDir = path.join(tmpDir, 'tokens-leak-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

        await runMain(
            {
                command: 'create',
                appName: 'tokens_leak_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    isEnv: true,
                    params: {
                        welcome_text: 'Привет!',
                    },
                    config: {
                        tokens: {
                            telegram: {
                                token: 'SECRET-TG-BY-CONFIG-TOKEN',
                                speech_kit_token: 'speech-test',
                            },
                            vk: { speech_kit_token: 'speech-test' },
                            viber: {
                                token: 'SECRET-VIBER-BY-CONFIG-TOKEN',
                                speech_kit_token: 'unsupported',
                            },
                            max_app: { token: 'SECRET-MAX-BY-CONFIG-TOKEN' },
                        },
                        db: { host: 'db-host', user: 'u', pass: 'p', database: 'db' },
                    },
                },
            },
            ['node', 'umbot', 'create', 'tokens_leak_bot'],
        );

        const envContent = fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
        expect(envContent).toContain('TELEGRAM_TOKEN=SECRET-TG-BY-CONFIG-TOKEN');
        expect(envContent).toContain('VIBER_TOKEN=SECRET-VIBER-BY-CONFIG-TOKEN');
        expect(envContent).toContain('MAX_TOKEN=SECRET-MAX-BY-CONFIG-TOKEN');
        expect(envContent.match(/^SPEECH_KIT_TOKEN=.*$/gm)).toEqual([
            'SPEECH_KIT_TOKEN=speech-test',
        ]);

        const configContent = readGeneratedConfig(projectDir, 'tokens_leak_botConfig.ts');
        expect(configContent).not.toContain('SECRET-TG-BY-CONFIG-TOKEN');
        expect(configContent).not.toContain('SECRET-VIBER-BY-CONFIG-TOKEN');
        expect(configContent).not.toContain('SECRET-MAX-BY-CONFIG-TOKEN');
        expect(configContent).not.toContain('speech-test');
        expect(configContent).not.toContain('tokens');

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it.each([{ token: 'demo' }, false, ['demo'], '  ', 'a\nb', 'a\0b', 123])(
        'отклоняет некорректный ключ SpeechKit %# до записи проекта',
        async (value) => {
            const projectDir = path.join(tmpDir, 'speech-invalid');
            for (const source of [
                { params: { speech_kit_token: value } },
                { config: { tokens: { telegram: { speech_kit_token: value } } } },
            ]) {
                const params = { path: projectDir, isEnv: true, ...source };
                await expect(
                    runMain({ command: 'create', appName: 'speech', params }, [
                        'node',
                        'umbot',
                        'create',
                        'speech',
                    ]),
                ).rejects.toThrow('SPEECH_KIT_TOKEN');
                expect(fs.existsSync(projectDir)).toBe(false);
            }
        },
    );

    it('не выбирает произвольный ключ SpeechKit при конфликте платформ', async () => {
        const projectDir = path.join(tmpDir, 'speech-conflict');
        const params = {
            path: projectDir,
            isEnv: true,
            config: {
                tokens: {
                    max_app: { speech_kit_token: 'first' },
                    vk: { speech_kit_token: 'second' },
                },
            },
        };
        await expect(
            runMain({ command: 'create', appName: 'speech', params }, [
                'node',
                'umbot',
                'create',
                'speech',
            ]),
        ).rejects.toThrow('SPEECH_KIT_TOKEN');
        expect(fs.existsSync(projectDir)).toBe(false);
    });

    it('не сохраняет config.tokens в Config.ts при create БЕЗ isEnv (токены вычищаются с предупреждением)', async () => {
        // Раньше миграция работала только при isEnv: без флага токены из config.tokens
        // сериализовались литералом в коммит-файл Config.ts.
        const projectDir = path.join(tmpDir, 'tokens-noenv-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

        await runMain(
            {
                command: 'create',
                appName: 'tokens_noenv_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    // isEnv не задан — токены из конфига в .env не переносятся
                    params: {
                        welcome_text: 'Привет!',
                    },
                    config: {
                        tokens: {
                            telegram: {
                                token: 'SECRET-TG-NO-ENV',
                                speech_kit_token: 'speech-test',
                            },
                        },
                    },
                },
            },
            ['node', 'umbot', 'create', 'tokens_noenv_bot'],
        );

        // Без isEnv секреты не мигрируют в .env, поэтому обязаны исчезнуть
        // из сериализуемой конфигурации
        const configContent = readGeneratedConfig(projectDir, 'tokens_noenv_botConfig.ts');
        expect(configContent).not.toContain('SECRET-TG-NO-ENV');
        expect(configContent).not.toContain('speech-test');
        expect(fs.readFileSync(path.join(projectDir, '.env'), 'utf8')).not.toContain('speech-test');
        expect(configContent).not.toContain('tokens');
        expect(fs.readFileSync(path.join(projectDir, '.env'), 'utf8')).not.toContain(
            'SECRET-TG-NO-ENV',
        );

        // Пользователь должен узнать, что токены удалены и как их задать
        const warnCalls = warnSpy.mock.calls.map((c) => String(c[0]));
        expect(
            warnCalls.find((w) => w.includes('config.tokens') || w.includes('isEnv=true')),
        ).toBeDefined();

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('не сохраняет плоские *_token и db.pass в коммит-файлы при create БЕЗ isEnv', async () => {
        // Без isEnv плоские params.*_token и config.db.pass не должны попасть
        // plaintext в Params.ts/Config.ts (как и config.tokens).
        const projectDir = path.join(tmpDir, 'flat-noenv-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

        await runMain(
            {
                command: 'create',
                appName: 'flat_noenv_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    params: {
                        welcome_text: 'Привет!',
                        telegram_token: 'SUPERSECRET-TG-123',
                        vk_token: 'SUPERSECRET-VK-456',
                        speech_kit_token: 'speech-flat',
                    },
                    config: {
                        db: {
                            host: 'db-host',
                            user: 'db-user',
                            pass: 'SUPERSECRET-DB',
                            database: 'db',
                        },
                    },
                },
            },
            ['node', 'umbot', 'create', 'flat_noenv_bot'],
        );

        const paramsContent = readGeneratedConfig(projectDir, 'flat_noenv_botParams.ts');
        expect(paramsContent).toContain('Привет!');
        expect(paramsContent).not.toContain('SUPERSECRET-TG-123');
        expect(paramsContent).not.toContain('SUPERSECRET-VK-456');
        expect(paramsContent).not.toContain('speech-flat');

        const configContent = readGeneratedConfig(projectDir, 'flat_noenv_botConfig.ts');
        expect(configContent).not.toContain('SUPERSECRET-DB');
        // Несекретные параметры подключения остаются.
        expect(configContent).toContain('db-host');

        const warnCalls = warnSpy.mock.calls.map((c) => String(c[0]));
        expect(warnCalls.find((w) => w.includes('params.telegram_token'))).toBeDefined();
        expect(warnCalls.find((w) => w.includes('config.db.pass'))).toBeDefined();

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('пропускает неизвестный ключ платформы config.tokens (инъекция переменной)', async () => {
        const projectDir = path.join(tmpDir, 'tokens-envname-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

        await runMain(
            {
                command: 'create',
                appName: 'tokens_envname_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    isEnv: true,
                    params: { welcome_text: 'Привет!' },
                    config: {
                        // Ключ с переводом строки пытается стать именем env-переменной;
                        // allowlist платформ такие ключи не записывает.
                        tokens: { 'x\nEVIL_INJECTED=1': 'v' },
                    },
                },
            },
            ['node', 'umbot', 'create', 'tokens_envname_bot'],
        );

        const envContent = fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
        expect(envContent).not.toMatch(/^EVIL_INJECTED=1$/m);
        expect(envContent).not.toContain('X_EVIL_INJECTED_1');
        expect(warnSpy.mock.calls.flat().join(' ')).toContain('неизвестной платформы');

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('санитизирует переводы строк в значениях .env при create (инъекция переменных)', async () => {
        const projectDir = path.join(tmpDir, 'env-inject-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

        await runMain(
            {
                command: 'create',
                appName: 'env_inject_bot',
                mode: 'prod',
                hostname: '0.0.0.0',
                port: 3000,
                params: {
                    path: projectDir,
                    isEnv: true,
                    params: {
                        welcome_text: 'Привет!',
                        // Значение из недоверенного JSON с попыткой дописать
                        // произвольную переменную в .env
                        telegram_token: 'x\nMALICIOUS_VAR=pwned',
                    },
                },
            },
            ['node', 'umbot', 'create', 'env_inject_bot'],
        );

        const envContent = fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
        expect(envContent).toContain('TELEGRAM_TOKEN=xMALICIOUS_VAR=pwned');
        // Значение дописано в ту же строку, отдельной переменной не стало
        expect(envContent).not.toContain('\nMALICIOUS_VAR=');

        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('возвращает ненулевой код при ошибке from-flow', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation();
        const originalExitCode = process.exitCode;
        process.exitCode = undefined;
        try {
            await runMain(
                { command: 'create', appName: null, mode: 'prod', hostname: '0.0.0.0', port: 3000 },
                ['node', 'umbot', 'create', 'from-flow', path.join(tmpDir, 'missing-flow.json')],
            );

            expect(process.exitCode).toBe(1);
            expect(errorSpy).toHaveBeenCalled();
        } finally {
            process.exitCode = originalExitCode;
            errorSpy.mockRestore();
        }
    });

    it('принимает flow.json после флагов в create from-flow', async () => {
        const flowPath = path.join(tmpDir, 'flow.json');
        fs.writeFileSync(
            flowPath,
            JSON.stringify({
                name: 'flag-order',
                nodes: [
                    {
                        type: 'command',
                        id: 'c1',
                        name: 'greeting',
                        slots: ['привет'],
                        isPattern: false,
                        response: { text: 'Привет!', buttons: [], sounds: [] },
                    },
                ],
                edges: [],
                fallback: { text: 'Не понял' },
                welcome: { text: 'Привет!' },
                database: { type: 'file', config: {} },
                isLocalStorage: true,
            }),
        );
        const outputDir = path.join(tmpDir, 'flag-order-bot');
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
        const errorSpy = jest.spyOn(console, 'error').mockImplementation();
        const originalExitCode = process.exitCode;
        process.exitCode = undefined;
        try {
            await runMain(
                { command: 'create', appName: null, mode: 'prod', hostname: '0.0.0.0', port: 3000 },
                ['node', 'umbot', 'create', 'from-flow', '--output', outputDir, flowPath],
            );

            expect(fs.existsSync(path.join(outputDir, 'src', 'index.ts'))).toBe(true);
            expect(process.exitCode ?? 0).toBe(0);
        } finally {
            process.exitCode = originalExitCode;
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });
});

describe('CLI umbot.js: разбор аргументов', () => {
    let tmpDir: string;
    const cliPath = path.join(__dirname, '..', '..', 'cli', 'umbot.js');

    beforeEach(() => {
        tmpDir = createTestDir('cli-entry');
    });
    afterEach(async () => {
        await removeTestDir(tmpDir);
    });

    it('validate сам сообщает об ошибках flow.json, а не как create об «имени проекта»', () => {
        const flowPath = path.join(tmpDir, 'flow.json');
        fs.writeFileSync(flowPath, JSON.stringify({ nodes: [{ type: 'command' }] }));
        const result = spawnSync(process.execPath, [cliPath, 'validate', flowPath], {
            encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).not.toContain('Проект не создан');
        expect(result.stderr).toContain('`name`');
        expect(result.stderr).toContain('`id`');
    });

    it('validate показывает ошибку разбора битого JSON', () => {
        const flowPath = path.join(tmpDir, 'broken.json');
        fs.writeFileSync(flowPath, '{ "name": ');
        const result = spawnSync(process.execPath, [cliPath, 'validate', flowPath], {
            encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Найдены ошибки');
        expect(result.stderr).toContain('Не удалось прочитать');
    });

    it('create --minimal без имени проекта — ошибка использования, каталог не создаётся', () => {
        const result = spawnSync(process.execPath, [cliPath, 'create', '--minimal'], {
            cwd: tmpDir,
            encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Не указано имя проекта');
        expect(fs.existsSync(path.join(tmpDir, '__minimal'))).toBe(false);
    });

    it.each([
        ['create без имени', ['create'], 'Не указано имя проекта'],
        ['create с пробелами вместо имени', ['create', '   '], 'Не указано имя проекта'],
        ['from-flow без пути', ['create', 'from-flow'], 'Укажите путь к flow.json'],
        ['validate без пути', ['validate'], 'Укажите путь к flow.json'],
        ['stats без пути', ['stats'], 'Укажите путь к log-файлу'],
    ])('usage-ошибка: %s — код 1 и сообщение', (_label, args, message) => {
        const result = spawnSync(process.execPath, [cliPath, ...args], {
            cwd: tmpDir,
            encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(`${result.stdout}${result.stderr}`).toContain(message);
    });
});

describe('CLI from-flow: безопасное авто-имя выходной папки', () => {
    it.each([
        ['...json', './my-bot'],
        ['..json', './my-bot'],
        ['flow.json', './flow'],
        [path.join('some', 'my.flow.json'), './my.flow'],
    ])('%s → %s', (file, expected) => {
        expect(getDefaultOutputDir(file)).toBe(expected);
    });

    it('...json не пишет проект в родительский каталог', async () => {
        const root = createTestDir('cli-flow-output');
        const child = path.join(root, 'child');
        fs.mkdirSync(child, { recursive: true });
        fs.writeFileSync(
            path.join(child, '...json'),
            JSON.stringify({
                name: 'safe-output',
                nodes: [],
                edges: [],
                fallback: { text: 'no' },
                welcome: { text: 'hi' },
                database: { type: 'none', config: {} },
                isLocalStorage: true,
            }),
        );
        const cwd = process.cwd();
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
        const errorSpy = jest.spyOn(console, 'error').mockImplementation();
        const originalExitCode = process.exitCode;
        process.exitCode = undefined;
        try {
            process.chdir(child);
            await runMain(
                { command: 'create', appName: null, mode: 'prod', hostname: '0.0.0.0', port: 3000 },
                ['node', 'umbot', 'create', 'from-flow', '...json', '--force'],
            );
            expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
            expect(fs.existsSync(path.join(child, 'my-bot', 'src', 'index.ts'))).toBe(true);
        } finally {
            process.chdir(cwd);
            process.exitCode = originalExitCode;
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
            await removeTestDir(root);
        }
    });
});
