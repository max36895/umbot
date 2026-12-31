import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppContext } from '../../src';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

/**
 * logFormat: 'json' — каждая запись встроенного логгера одна строка JSON
 * (консоль и файлы error.log/warn.log), маскирование секретов работает в обоих
 * форматах, сообщения конвейера логирования остаются человекочитаемыми.
 *
 * Папка у каждого теста своя: afterEach удаляет артефакты предыдущего.
 */
const createdDirs: string[] = [];

function makeTestDir(): string {
    const dir = createTestDir('appctx-json-logs');
    createdDirs.push(dir);
    return dir;
}

afterEach(async () => {
    jest.restoreAllMocks();
    for (const dir of createdDirs.splice(0)) {
        await removeTestDir(dir);
    }
});

/** Контекст в JSON-режиме с логами в тестовой папке. */
function makeJsonContext(mode: 'dev' | 'prod' = 'prod'): AppContext {
    const ctx = new AppContext();
    ctx.appMode = mode;
    ctx.appConfig.logFormat = 'json';
    ctx.appConfig.error_log = makeTestDir();
    return ctx;
}

/** Собирает строки stderr-записей (каждая write — фрагмент). */
function stderrLines(spy: jest.Spied<typeof process.stderr.write>): string[] {
    return spy.mock.calls
        .map((call) => String(call[0]))
        .join('')
        .split('\n')
        .filter((line) => line.trim());
}

/** Разбирает файл лога построчно: каждая строка должна быть валидным JSON. */
function readJsonRecords(dir: string, name: string): Record<string, unknown>[] {
    return fs
        .readFileSync(path.join(dir, name), 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line, index) => {
            try {
                return JSON.parse(line) as Record<string, unknown>;
            } catch {
                throw new Error(`${name} строка ${index + 1} не JSON: ${line}`);
            }
        });
}

describe('AppContext: JSON-логи (logFormat: json)', () => {
    it('консольные записи log/warn/error — валидные строки JSON с полями time/level/msg', async () => {
        const ctx = makeJsonContext('dev');
        const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
        const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

        ctx.log('Запрос обработан за', 42, 'мс');
        ctx.logWarn('Текст обрезан', { original: 'long' });
        ctx.logError('БД недоступна', { host: 'localhost' });
        await ctx.close(); // буфер файловых логов печатается и пишется здесь

        expect(consoleLog).toHaveBeenCalledTimes(1);
        expect(consoleWarn).toHaveBeenCalledTimes(1);
        // В dev #saveLog печатает содержимое обоих файлов логов (warn.log + error.log).
        expect(consoleError).toHaveBeenCalledTimes(2);

        const logRecord = JSON.parse(consoleLog.mock.calls[0]![0] as string) as Record<
            string,
            unknown
        >;
        const warnRecord = JSON.parse(consoleWarn.mock.calls[0]![0] as string) as Record<
            string,
            unknown
        >;
        const errorRecords = consoleError.mock.calls.map(
            (call) => JSON.parse(call[0] as string) as Record<string, unknown>,
        );

        expect(logRecord).toMatchObject({ level: 'log', msg: 'Запрос обработан за 42 мс' });
        expect(warnRecord).toMatchObject({ level: 'warn', msg: 'Текст обрезан' });
        expect(warnRecord.meta).toEqual({ original: 'long' });
        // Среди напечатанных файлов логов есть запись ошибки (со stack)
        // и запись предупреждения — обе валидным JSON.
        expect(
            errorRecords.some(
                (r) =>
                    r.level === 'error' && r.msg === 'БД недоступна' && typeof r.stack === 'string',
            ),
        ).toBe(true);
        expect(errorRecords.some((r) => r.level === 'warn' && r.msg === 'Текст обрезан')).toBe(
            true,
        );
        expect(typeof logRecord.time).toBe('string');
        // stack положен только error: log/warn не раздуваем трейсами.
        expect(logRecord.stack).toBeUndefined();
        expect(warnRecord.stack).toBeUndefined();
    });

    it('файлы error.log и warn.log — по одной JSON-строке на запись', async () => {
        const ctx = makeJsonContext('prod');

        ctx.logWarn('первое предупреждение');
        ctx.logWarn('второе предупреждение', { detail: 1 });
        ctx.logError('первая ошибка', { userId: 'u1' });
        ctx.logError('вторая ошибка');
        await ctx.close();

        const dir = ctx.appConfig.error_log;
        const errors = readJsonRecords(dir, 'error.log');
        const warns = readJsonRecords(dir, 'warn.log');

        expect(errors).toHaveLength(2);
        expect(errors[0]!).toMatchObject({ level: 'error', msg: 'первая ошибка' });
        expect(errors[0]!.meta).toEqual({ userId: 'u1' });
        expect(errors[1]!).toMatchObject({ level: 'error', msg: 'вторая ошибка' });
        expect(errors[1]!.meta).toBeUndefined();
        expect(warns).toHaveLength(2);
        expect(warns[1]!).toMatchObject({ level: 'warn', msg: 'второе предупреждение' });
    });

    it('дубликация в stderr вне dev — та же JSON-строка', async () => {
        const ctx = makeJsonContext('prod');
        const stderr = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation(() => true as unknown as boolean);

        ctx.logError('упало', { platform: 'telegram' });
        ctx.logWarn('важное предупреждение', undefined, { stderr: true });
        await ctx.close();

        const lines = stderrLines(stderr);
        expect(lines).toHaveLength(2);
        expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', msg: 'упало' });
        expect(JSON.parse(lines[1]!)).toMatchObject({
            level: 'warn',
            msg: 'важное предупреждение',
        });
    });

    it.each(['json', 'text'] as const)(
        'записывает bigint в обычных метаданных логов формата %s',
        async (format) => {
            const ctx = makeJsonContext('prod');
            ctx.appConfig.logFormat = format;
            const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const meta = {
                orderId: 9_007_199_254_740_993n,
                items: [{ id: -9_007_199_254_740_994n }],
                password: 123n,
            };
            const expectedMeta = {
                orderId: '9007199254740993',
                items: [{ id: '-9007199254740994' }],
                password: '***',
            };

            ctx.logError('Ошибка заказа', meta);
            ctx.logWarn('Предупреждение заказа', meta, { stderr: true });
            await ctx.close();

            const dir = ctx.appConfig.error_log;
            if (format === 'json') {
                const errors = readJsonRecords(dir, 'error.log');
                const warnings = readJsonRecords(dir, 'warn.log');
                expect(errors).toMatchObject([
                    { level: 'error', msg: 'Ошибка заказа', meta: expectedMeta },
                ]);
                expect(warnings).toMatchObject([
                    { level: 'warn', msg: 'Предупреждение заказа', meta: expectedMeta },
                ]);
                expect(stderrLines(stderr).map((line) => JSON.parse(line) as unknown)).toEqual([
                    ...errors,
                    ...warnings,
                ]);
            } else {
                for (const file of ['error.log', 'warn.log']) {
                    const record = fs.readFileSync(path.join(dir, file), 'utf8');
                    expect(JSON.parse(record.slice(record.indexOf('\n') + 1))).toMatchObject(
                        expectedMeta,
                    );
                }
            }
        },
    );

    it('пишет cause с bigint в JSON-записи stderr и error.log без потери точности', async () => {
        const ctx = makeJsonContext('prod');
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const cause = 9_007_199_254_740_993n;

        ctx.logError('Сбой запроса', {
            error: new Error('fetch failed', { cause }),
            traceId: 'request-1',
        });
        await ctx.close();

        const lines = stderrLines(stderr);
        expect(lines).toHaveLength(1);
        const record = JSON.parse(lines[0]!) as Record<string, unknown>;
        expect(record).toMatchObject({
            level: 'error',
            msg: 'Сбой запроса',
            meta: {
                error: { message: 'fetch failed', cause: '9007199254740993' },
                traceId: 'request-1',
            },
        });
        expect(readJsonRecords(ctx.appConfig.error_log, 'error.log')).toEqual([record]);
    });

    it('сохраняет JSON-запись без вызова toJSON из объекта причины', async () => {
        const ctx = makeJsonContext('prod');
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const toJSON = jest.fn(() => {
            throw new Error('Причина не сериализуется');
        });
        const cause = { code: 'ECONNRESET', toJSON };

        ctx.logError('Сбой запроса', { error: new Error('fetch failed', { cause }) });
        await ctx.close();

        expect(toJSON).not.toHaveBeenCalled();
        const lines = stderrLines(stderr);
        expect(lines).toHaveLength(1);
        const record = JSON.parse(lines[0]!) as Record<string, unknown>;
        expect(record).toMatchObject({
            msg: 'Сбой запроса',
            meta: { error: { cause: { code: 'ECONNRESET' } } },
        });
        expect(readJsonRecords(ctx.appConfig.error_log, 'error.log')).toEqual([record]);
    });

    it('пишет cause в текстовый error.log, оставляя в stderr краткое сообщение', async () => {
        const ctx = new AppContext();
        ctx.appMode = 'prod';
        ctx.appConfig.error_log = makeTestDir();
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const cause = Object.assign(new Error('getaddrinfo ENOTFOUND example.test'), {
            code: 'ENOTFOUND',
        });

        ctx.logError('Сбой запроса', { error: new Error('fetch failed', { cause }) });
        await ctx.close();

        const log = fs.readFileSync(path.join(ctx.appConfig.error_log, 'error.log'), 'utf8');
        expect(log).toContain('"cause": {');
        expect(log).toContain('"code": "ENOTFOUND"');
        expect(stderrLines(stderr)).toEqual(['[umbot] Сбой запроса']);
    });

    it('маскирование секретов работает в JSON-режиме', async () => {
        const ctx = makeJsonContext('prod');
        const stderr = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation(() => true as unknown as boolean);

        ctx.logError('Не удалось выполнить запрос', {
            url: `https://api.telegram.org/bot123456:${'A'.repeat(40)}/getMe`,
            password: 'hunter2secret',
        });
        await ctx.close();

        const output = stderr.mock.calls.map((call) => String(call[0])).join('');
        expect(output).toContain('bot***');
        expect(output).not.toContain('123456:A');
        expect(output).toContain('"password":"***"');
        expect(output).not.toContain('hunter2secret');
    });

    it('сообщения конвейера логирования остаются человекочитаемыми', async () => {
        // Путь, который нельзя создать (файл вместо папки). Три цикла сброса с
        // неудачной записью — по одному на цикл — включают паузу конвейера.
        const dir = makeTestDir();
        const blocker = path.join(dir, 'blocker');
        fs.writeFileSync(blocker, 'не папка');
        const ctx = new AppContext();
        ctx.appMode = 'prod';
        ctx.appConfig.logFormat = 'json';
        ctx.appConfig.error_log = path.join(blocker, 'logs');
        const stderr = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation(() => true as unknown as boolean);

        for (let attempt = 0; attempt < 3; attempt++) {
            ctx.logError(`неудачная запись ${attempt}`);
            await ctx.close();
        }
        const report = stderrLines(stderr).join('\n');
        expect(report).toContain('[umbot] Не удалось записать логи');

        // Во время паузы записи отбрасываются, сообщение — человекочитаемое.
        ctx.logError('запись отброшена');
        const lines = stderrLines(stderr);
        const pausedLine = lines[lines.length - 1]!;
        expect(pausedLine.startsWith('[umbot] ')).toBe(true);
        expect(pausedLine).toContain('запись отброшена');
    });

    it('свой логгер получает text+meta как раньше, а не JSON-строку', () => {
        const ctx = makeJsonContext('prod');
        const error = jest.fn();
        const warn = jest.fn();
        ctx.setLogger({ error, warn });

        const orderId = 9_007_199_254_740_993n;
        ctx.logError('Ошибка API', { code: 429, orderId });
        ctx.logWarn('Предупреждение', { orderId });

        expect(error).toHaveBeenCalledWith('Ошибка API', { code: 429, orderId });
        expect(warn).toHaveBeenCalledWith('Предупреждение', { orderId });
    });

    it('дефолт text сохраняет прежний вывод', async () => {
        const ctx = new AppContext();
        ctx.appMode = 'dev';
        ctx.appConfig.error_log = makeTestDir();
        const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
        const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});

        ctx.log('a', 'b', 1);
        ctx.logWarn('просто текст', { k: 1 });
        await ctx.close();

        expect(consoleLog).toHaveBeenCalledWith('a', 'b', 1);
        expect(consoleWarn).toHaveBeenCalledWith('просто текст', { k: 1 });
    });
});
