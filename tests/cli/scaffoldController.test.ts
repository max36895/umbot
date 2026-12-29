/**
 * `umbot add platform|db|middleware`: генерация каркаса в проекте пользователя.
 *
 * Главная проверка — сквозная: каркас создаётся в проекте с tsconfig шаблона `create`,
 * компилируется против текущего dist/ и его собственные тесты (node:test) проходят.
 * Изменился контракт адаптера или middleware, а шаблон нет — падает здесь, а не у пользователя.
 */
import { execFileSync } from 'node:child_process';
import fs, {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
    addScaffold,
    parseName,
    runAddScaffold,
} from '../../cli/controllers/ScaffoldController.js';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';
import { expectProjectToTypeCheck } from '../helpers/typecheck';
import { compileTsProject, loadTypeScriptApi } from '../helpers/tsApi';

const PROJECT_ROOT = resolve(__dirname, '..', '..');

/**
 * Пустой проект umbot: папка src/ и tsconfig из шаблона `create`.
 * @param dir Папка проекта
 */
function createProject(dir: string): void {
    mkdirSync(join(dir, 'src'), { recursive: true });
    copyFileSync(
        join(PROJECT_ROOT, 'cli', 'template', 'tsconfig.json'),
        join(dir, 'tsconfig.json'),
    );
}

/**
 * Собирает проект в dist/ так, как это сделает `npm run build` у пользователя:
 * пакет umbot — ссылка на репозиторий, @types — из репозитория.
 * @param dir Папка проекта
 */
function buildProject(dir: string): void {
    const umbotLink = join(dir, 'node_modules', 'umbot');
    if (!existsSync(umbotLink)) {
        mkdirSync(join(dir, 'node_modules'), { recursive: true });
        symlinkSync(PROJECT_ROOT, umbotLink, 'junction');
    }
    const configPath = join(dir, 'tsconfig.umbot-build.json');
    writeFileSync(
        configPath,
        JSON.stringify({
            extends: './tsconfig.json',
            compilerOptions: { typeRoots: [join(PROJECT_ROOT, 'node_modules', '@types')] },
        }),
    );
    const tscBin = join(PROJECT_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    try {
        const ts = loadTypeScriptApi();
        if (ts) {
            compileTsProject(ts, configPath, dir, (filePath) => readFileSync(filePath, 'utf8'));
        } else {
            execFileSync(process.execPath, [tscBin, '-p', configPath], {
                encoding: 'utf8',
                stdio: 'pipe',
            });
        }
    } catch (error) {
        if (error instanceof Error && error.message.includes('не компилируется')) {
            throw error;
        }
        const execError = error as { stdout?: string; stderr?: string };
        throw new Error(
            `Каркас не компилируется:\n${execError.stdout ?? ''}${execError.stderr ?? ''}`,
            {
                cause: error,
            },
        );
    }
}

/**
 * Запускает сгенерированный тест так, как подсказывает CLI (`node --test dist/...`).
 * @param dir Папка проекта
 * @param testFile Путь к собранному тесту относительно проекта
 * @returns Вывод node:test в формате TAP (без цветов, итоги — строками `# pass N`, `# fail N`)
 */
function runNodeTest(dir: string, testFile: string): string {
    try {
        return execFileSync(process.execPath, ['--test', '--test-reporter=tap', testFile], {
            cwd: dir,
            encoding: 'utf8',
            stdio: 'pipe',
        });
    } catch (error) {
        const execError = error as { stdout?: string; stderr?: string };
        throw new Error(
            `Тесты каркаса не прошли:\n${execError.stdout ?? ''}${execError.stderr ?? ''}`,
            {
                cause: error,
            },
        );
    }
}

describe('umbot add: разбор имени', () => {
    it.each([
        [
            'my-chat-adapter',
            ['Adapter'],
            { Name: 'MyChat', platformName: 'my_chat', ENV_NAME: 'MY_CHAT' },
        ],
        ['discord', ['Adapter'], { Name: 'Discord', name: 'discord', platformName: 'discord' }],
        [
            'DiscordAdapter',
            ['Adapter'],
            { Name: 'Discord', name: 'discord', platformName: 'discord' },
        ],
        [
            'my-platform',
            ['Adapter'],
            { Name: 'MyPlatform', name: 'myPlatform', platformName: 'my_platform' },
        ],
        ['postgresDbAdapter', ['DbAdapter', 'Adapter'], { Name: 'Postgres', name: 'postgres' }],
        ['auth_guard', [], { Name: 'AuthGuard', name: 'authGuard' }],
    ])('%s', (raw, suffixes, expected) => {
        expect(parseName(raw, suffixes)).toEqual(expect.objectContaining(expected));
    });

    it('не отрезает суффикс, если от имени ничего не останется', () => {
        expect(parseName('Adapter', ['Adapter']).Name).toBe('Adapter');
    });

    it.each(['1discord', 'my platform', 'имя', '../evil', ''])('отклоняет «%s»', (raw) => {
        expect(() => parseName(raw, [])).toThrow('Некорректное имя');
    });

    it('отклоняет зарезервированное слово', () => {
        expect(() => parseName('delete', [])).toThrow('зарезервированное слово');
    });
});

describe('umbot add: файлы проекта', () => {
    let dir: string;

    beforeEach(() => {
        dir = createTestDir('scaffold');
        createProject(dir);
    });

    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('создаёт адаптер и тест в src/platforms', () => {
        const res = addScaffold('platform', 'discord', { cwd: dir });
        expect(res.files).toEqual([
            'src/platforms/DiscordAdapter.ts',
            'src/platforms/DiscordAdapter.test.ts',
        ]);
        expect(res.testCommand).toBe(
            'npm run build && node --test dist/platforms/DiscordAdapter.test.js',
        );
        expect(res.hint).toContain('bot.use(new DiscordAdapter(discordToken));');
        const adapter = readFileSync(join(dir, 'src/platforms/DiscordAdapter.ts'), 'utf8');
        expect(adapter).toContain("platformName = 'discord';");
        // Каркас показывает и опциональные возможности, а не только базовый текст.
        expect(adapter).toContain('getAttachments');
        expect(adapter).toContain('makeAttachment');
        // IAttachment экспортируется из umbot/plugins, а не из umbot: пример
        // должен компилироваться после раскомментирования.
        expect(adapter).toContain("import type { IAttachment } from 'umbot/plugins';");
        expect(adapter).toContain('sendEphemeral');
        expect(adapter).not.toMatch(/sendEphemeral\([^]*?return this\.send\(/);
        expect(adapter).toContain('handleIngress');
        expect(adapter).not.toMatch(/\{\{\w+\}\}/);
    });

    it('примеры адресации компилируются после раскомментирования', () => {
        addScaffold('platform', 'discord', { cwd: dir });
        const file = join(dir, 'src/platforms/DiscordAdapter.ts');
        let source = readFileSync(file, 'utf8');
        source = source.replace(
            / {4}\/\/ (getSentMessageId\([^]*?)(?= {4}\/\*\*)/,
            (_, block: string) => '    ' + block.replace(/^ {4}\/\/ ?/gm, '    '),
        );
        source = "import type { IMessageRef } from 'umbot';\n" + source;
        writeFileSync(file, source);
        expectProjectToTypeCheck(dir);
    });

    it('создаёт адаптер БД и middleware', () => {
        expect(addScaffold('db', 'Postgres', { cwd: dir }).files).toEqual([
            'src/db/PostgresDbAdapter.ts',
            'src/db/PostgresDbAdapter.test.ts',
        ]);
        expect(addScaffold('middleware', 'auth-check', { cwd: dir }).files).toEqual([
            'src/middleware/authCheck.ts',
            'src/middleware/authCheck.test.ts',
        ]);
    });

    it('каркас БД содержит ensureSchema — для баз со схемой это обязательный метод контракта', () => {
        addScaffold('db', 'Postgres', { cwd: dir });
        const adapter = readFileSync(join(dir, 'src/db/PostgresDbAdapter.ts'), 'utf8');
        // Базовая реализация — no-op с true: без заглушки тесты каркаса не заметят,
        // что автор SQL-адаптера не реализовал создание таблиц.
        expect(adapter).toMatch(/^ {4}ensureSchema\(/m);
        const test = readFileSync(join(dir, 'src/db/PostgresDbAdapter.test.ts'), 'utf8');
        expect(test).toContain('db.ensureSchema(DB_TABLES_SCHEMA)');
    });

    it('не перезаписывает файлы без force и не пишет вторую половину пары', () => {
        const adapterPath = join(dir, 'src/platforms/DiscordAdapter.ts');
        mkdirSync(join(dir, 'src/platforms'));
        writeFileSync(adapterPath, '// код пользователя');

        expect(() => addScaffold('platform', 'discord', { cwd: dir })).toThrow(
            'Файл уже существует: src/platforms/DiscordAdapter.ts',
        );
        expect(readFileSync(adapterPath, 'utf8')).toBe('// код пользователя');
        expect(existsSync(join(dir, 'src/platforms/DiscordAdapter.test.ts'))).toBe(false);
    });

    it('перезаписывает с force', () => {
        mkdirSync(join(dir, 'src/platforms'));
        writeFileSync(join(dir, 'src/platforms/DiscordAdapter.ts'), '// код пользователя');
        addScaffold('platform', 'discord', { cwd: dir, force: true });
        expect(readFileSync(join(dir, 'src/platforms/DiscordAdapter.ts'), 'utf8')).toContain(
            'class DiscordAdapter',
        );
    });

    it('восстанавливает первый файл, если перезапись второго с force прервалась', () => {
        const dbDir = join(dir, 'src/db');
        mkdirSync(dbDir);
        const adapter = join(dbDir, 'DemoDbAdapter.ts');
        const target = join(dbDir, 'DemoDbAdapter.test.ts');
        writeFileSync(adapter, '// старый адаптер');
        writeFileSync(target, '// старый тест');
        const rename = fs.renameSync;
        const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((source, dest) => {
            if (dest === target) {
                throw new Error('test file locked');
            }
            return rename(source, dest);
        });
        try {
            expect(() => addScaffold('db', 'demo', { cwd: dir, force: true })).toThrow(
                'test file locked',
            );
            expect(readFileSync(adapter, 'utf8')).toBe('// старый адаптер');
            expect(readFileSync(target, 'utf8')).toBe('// старый тест');
            expect(fs.readdirSync(dbDir).sort()).toEqual([
                'DemoDbAdapter.test.ts',
                'DemoDbAdapter.ts',
            ]);
        } finally {
            renameSpy.mockRestore();
        }
    });

    it('сохраняет резервную копию, когда файловая система отклоняет откат', () => {
        const dbDir = join(dir, 'src/db');
        mkdirSync(dbDir);
        const adapter = join(dbDir, 'DemoDbAdapter.ts');
        const target = join(dbDir, 'DemoDbAdapter.test.ts');
        writeFileSync(adapter, '// старый адаптер');
        writeFileSync(target, '// старый тест');
        const rename = fs.renameSync;
        const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((source, dest) => {
            if (dest === target || String(source).endsWith('.old')) {
                throw new Error('file locked');
            }
            return rename(source, dest);
        });
        try {
            expect(() => addScaffold('db', 'demo', { cwd: dir, force: true })).toThrow(
                /Временные файлы сохранены/,
            );
            const stage = fs.readdirSync(dbDir).find((name) => name.startsWith('.umbot-scaffold-'));
            expect(stage).toBeDefined();
            expect(readFileSync(join(dbDir, stage!, '0.old'), 'utf8')).toBe('// старый адаптер');
            expect(readFileSync(target, 'utf8')).toBe('// старый тест');
        } finally {
            renameSpy.mockRestore();
        }
    });

    it.each([false, true])(
        'отклоняет занятый каталогом путь теста до записи каркаса (force: %s)',
        (force) => {
            const dbDir = join(dir, 'src/db');
            const target = join(dbDir, 'DemoDbAdapter.test.ts');
            mkdirSync(target, { recursive: true });
            const adapter = join(dbDir, 'DemoDbAdapter.ts');
            if (force) {
                writeFileSync(adapter, '// код пользователя');
            }

            expect(() => addScaffold('db', 'demo', { cwd: dir, force })).toThrow(/обычный файл/);
            if (force) {
                expect(readFileSync(adapter, 'utf8')).toBe('// код пользователя');
            } else {
                expect(existsSync(adapter)).toBe(false);
            }
            expect(fs.statSync(target).isDirectory()).toBe(true);
        },
    );

    it('не публикует каркас, если подготовка второго файла прервалась', () => {
        const dbDir = join(dir, 'src/db');
        const target = join(dbDir, 'DemoDbAdapter.test.ts');
        const adapter = join(dbDir, 'DemoDbAdapter.ts');
        const write = fs.writeFileSync;
        const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
            if (String(file).endsWith('1.new')) {
                write(file, 'partial data');
                throw new Error('ENOSPC');
            }
            return write(file, ...args);
        });
        try {
            expect(() => addScaffold('db', 'demo', { cwd: dir })).toThrow('ENOSPC');
            expect(existsSync(adapter)).toBe(false);
            expect(existsSync(target)).toBe(false);
            expect(fs.readdirSync(dbDir)).toEqual([]);
        } finally {
            writeSpy.mockRestore();
        }
    });

    it('откатывает свой файл, сохраняя второй файл, созданный другим процессом', () => {
        const dbDir = join(dir, 'src/db');
        const target = join(dbDir, 'DemoDbAdapter.test.ts');
        const copy = fs.copyFileSync;
        const copySpy = jest.spyOn(fs, 'copyFileSync').mockImplementation((source, dest, mode) => {
            if (dest === target && mode === fs.constants.COPYFILE_EXCL) {
                writeFileSync(target, '// параллельная запись');
            }
            return copy(source, dest, mode);
        });
        try {
            expect(() => addScaffold('db', 'demo', { cwd: dir })).toThrow('EEXIST');
            expect(existsSync(join(dbDir, 'DemoDbAdapter.ts'))).toBe(false);
            expect(readFileSync(target, 'utf8')).toBe('// параллельная запись');
        } finally {
            copySpy.mockRestore();
        }
    });

    it('предупреждает о совпадении со встроенной платформой', () => {
        expect(addScaffold('platform', 'telegram', { cwd: dir }).warnings[0]).toContain(
            'совпадает со встроенной платформой',
        );
    });

    it('требует папку src/ и известный вид каркаса', async () => {
        const empty = createTestDir('scaffold-empty');
        try {
            expect(() => addScaffold('platform', 'discord', { cwd: empty })).toThrow(
                'Папка src/ не найдена',
            );
        } finally {
            await removeTestDir(empty);
        }
        expect(() => addScaffold('plugin' as 'db', 'x', { cwd: dir })).toThrow(
            'Неизвестный вид каркаса',
        );
        expect(() => addScaffold('db', '', { cwd: dir })).toThrow('Укажите имя');
    });

    it('runAddScaffold: ошибка — сообщение и код выхода 1', () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation();
        const prevExitCode = process.exitCode;
        try {
            const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(dir);
            expect(runAddScaffold('db', ['node', 'umbot', 'add', 'db', '1bad'])).toBe(false);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Некорректное имя'));
            expect(process.exitCode).toBe(1);
            cwdSpy.mockRestore();
        } finally {
            errorSpy.mockRestore();
            process.exitCode = prevExitCode;
        }
    });

    it('runAddScaffold: печатает созданные файлы, подключение и команду проверки', () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation();
        const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(dir);
        try {
            expect(
                runAddScaffold('middleware', [
                    'node',
                    'umbot',
                    'add',
                    'middleware',
                    'guard',
                    '--force',
                ]),
            ).toBe(true);
            const output = logSpy.mock.calls.flat().join('\n');
            expect(output).toContain('src/middleware/guard.ts');
            expect(output).toContain('bot.use(guard());');
            expect(output).toContain('node --test dist/middleware/guard.test.js');
        } finally {
            logSpy.mockRestore();
            cwdSpy.mockRestore();
        }
    });
});

describe('umbot add: имена каркасов не дают дублей в сгенерированном коде', () => {
    let dir: string;

    beforeAll(() => {
        dir = createTestDir('scaffold-names');
        createProject(dir);
        // Имена совпадают с импортами node:test/node:assert и хелперами теста middleware.
        for (const name of ['test', 'assert', 'createBot', 'reply']) {
            addScaffold('middleware', name, { cwd: dir });
        }
        // Имена совпадают с импортируемыми базовыми классами.
        addScaffold('platform', 'base-platform', { cwd: dir });
        addScaffold('db', 'base', { cwd: dir });
    });

    afterAll(async () => {
        await removeTestDir(dir);
    });

    it('компилируется под tsconfig шаблона create', () => {
        expectProjectToTypeCheck(dir);
    });

    it('сгенерированные тесты проходят', () => {
        buildProject(dir);
        for (const testFile of [
            'dist/middleware/test.test.js',
            'dist/middleware/assert.test.js',
            'dist/middleware/createBot.test.js',
            'dist/middleware/reply.test.js',
            'dist/platforms/BasePlatformAdapter.test.js',
            'dist/db/BaseDbAdapter.test.js',
        ]) {
            const output = runNodeTest(dir, testFile);
            expect(output).toMatch(/^# pass [1-9]/m);
            expect(output).toMatch(/^# fail 0$/m);
        }
    });
});

describe('umbot add: каркас компилируется и его тесты проходят', () => {
    let dir: string;

    beforeAll(() => {
        dir = createTestDir('scaffold-build');
        createProject(dir);
        addScaffold('platform', 'my-chat', { cwd: dir });
        addScaffold('db', 'Postgres', { cwd: dir });
        addScaffold('middleware', 'guard', { cwd: dir });
        // Сборка один раз на сьют: тесты ниже запускают сгенерированный dist
        // и не должны зависеть от порядка выполнения тестов.
        buildProject(dir);
    });

    afterAll(async () => {
        await removeTestDir(dir);
    });

    it('проходит typecheck с tsconfig шаблона create', () => {
        expectProjectToTypeCheck(dir);
    });

    it('тесты каркасов зелёные сразу после генерации', () => {
        for (const testFile of [
            'dist/platforms/MyChatAdapter.test.js',
            'dist/db/PostgresDbAdapter.test.js',
            'dist/middleware/guard.test.js',
        ]) {
            // Упавший тест даёт ненулевой код выхода — runNodeTest бросит исключение с выводом.
            const output = runNodeTest(dir, testFile);
            expect(output).toMatch(/^# pass [1-9]/m);
            expect(output).toMatch(/^# fail 0$/m);
        }
    });

    it('адаптер без токена не отправляет ответ и не роняет запрос', () => {
        // Отдельный процесс: модуль umbot из dist видит свой fetch, подмена в jest до него не дойдёт.
        const script = `
            let calls = 0;
            globalThis.fetch = async () => { calls++; return new Response('{}'); };
            const { Bot } = require('umbot');
            const { MyChatAdapter } = require('./dist/platforms/MyChatAdapter.js');
            const bot = new Bot();
            bot.use(new MyChatAdapter());
            bot.setLogger({ error() {}, warn() {}, log() {} });
            bot.addCommand('hi', ['привет'], (_, ctx) => { ctx.text = 'Привет!'; });
            const query = { type: 'message', user_id: '1', chat_id: '1', text: 'привет' };
            bot.run('my_chat', JSON.stringify(query)).then((res) => {
                process.stdout.write(JSON.stringify({ res, calls }));
            });
        `;
        const stdout = execFileSync(process.execPath, ['-e', script], {
            cwd: dir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(JSON.parse(stdout)).toEqual({ res: 'ok', calls: 0 });
    });

    it('проактивная отправка каркаса использует нового адресата, а не чат исходного запроса', () => {
        const script = `
            const { Bot, BaseBotController } = require('umbot');
            const { MyChatAdapter } = require('./dist/platforms/MyChatAdapter.js');
            const bot = new Bot();
            const adapter = new MyChatAdapter('fake');
            bot.use(adapter);
            bot.setLogger({ error() {}, warn() {}, log() {} });
            const calls = [];
            bot.getAppContext().httpClient = async (_url, options) => {
                calls.push(JSON.parse(options.body).chat_id);
                return Response.json({ message_id: 1 });
            };
            const ctx = new BaseBotController(bot.getAppContext());
            adapter.setQueryData({ type: 'message', user_id: 'actor', chat_id: 'source', text: 'hello' }, ctx);
            ctx.text = 'Сообщение';
            (async () => {
                await bot.send('destination', ctx, 'my_chat');
                await bot.close();
                process.stdout.write(JSON.stringify(calls));
            })().catch((error) => { process.stderr.write(String(error)); process.exitCode = 1; });
        `;
        const stdout = execFileSync(process.execPath, ['-e', script], {
            cwd: dir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(JSON.parse(stdout)).toEqual(['destination']);
    });
});
