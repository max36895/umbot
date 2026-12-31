import {
    Bot,
    BotController,
    Request,
    type IPlatformAdapter,
    type IRequestDiagnostics,
    type ISafeDiagnosticEvent,
    type IErrorReport,
} from '../../src';
import { TelegramAdapter } from '../../src/plugins';
import { BotTest } from '../../src/test';
import { createMockReq, createMockRes } from '../helpers/transportAdapters';
import { Redactor } from '../../src/core/utils/diagnostics/Redactor';
import { STAGE_INDEX } from '../../src/core/utils/diagnostics/Diagnostics';
import { requestId } from '../../src/middleware';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

function update(text = 'hello', id = 42): object {
    return {
        update_id: id,
        message: {
            message_id: id,
            from: { id, first_name: 'U' },
            chat: { id, type: 'private' },
            text,
        },
    };
}

class Controller extends BotController {
    action(): void | Promise<void> {
        this.skipAutoReply = true;
        this.text = 'ok';
        if (this.userCommand === 'fail') {
            throw new TypeError('failed');
        }
        if (this.userCommand === 'reject') {
            return Promise.reject(new Error('rejected'));
        }
    }
}

function setup(
    enabled = true,
    trace = false,
): { bot: Bot; events: ISafeDiagnosticEvent[]; errors: IErrorReport[] } {
    const bot = new Bot().use(new TelegramAdapter());
    bot.initBotController(Controller);
    bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
    bot.setAppConfig({ diagnostics: { enabled, trace, slowRequestMs: 0 } });
    const events: ISafeDiagnosticEvent[] = [];
    const errors: IErrorReport[] = [];
    bot.onDiagnostic((event) => {
        events.push(event);
    });
    bot.onError((report) => {
        errors.push(report);
    });
    return { bot, events, errors };
}

describe('диагностика конвейера', () => {
    it('связывает логи обёрток методов адаптера с запросом при выключенном trace', async () => {
        const { bot } = setup();
        const app = bot.getAppContext();
        const adapter = app.platforms.telegram as TelegramAdapter;
        const warn = jest.fn();
        bot.setLogger({ log: jest.fn(), warn, error: jest.fn() });
        bot.setAppConfig({ isLocalStorage: true });
        jest.spyOn(adapter, 'isLocalStorage').mockReturnValue(true);
        jest.spyOn(adapter, 'getLocalStorage').mockReturnValue({});
        bot.addCommand('hello', ['hello'], (_, ctx) => {
            ctx.skipAutoReply = true;
            ctx.userData.flag = true;
        });

        for (const name of ['setQueryData', 'getContent', 'setLocalStorage'] as const) {
            const method = adapter[name];
            Object.defineProperty(adapter, name, {
                get() {
                    app.logWarn(name);
                    return method;
                },
            });
        }

        try {
            await bot.run('telegram', update());
            expect(warn.mock.calls).toEqual([
                ['setQueryData', { diagnostics: expect.objectContaining({ stage: 'parse' }) }],
                ['getContent', { diagnostics: expect.objectContaining({ stage: 'response' }) }],
                [
                    'setLocalStorage',
                    { diagnostics: expect.objectContaining({ stage: 'response' }) },
                ],
            ]);
        } finally {
            await bot.close();
        }
    });

    it('изолирует ошибки логгера без диагностики', async () => {
        const { bot } = setup(false);
        const fail = (): never => {
            throw new Error('logger');
        };
        bot.setLogger({ log: fail, error: fail, warn: fail, metric: fail });
        const app = bot.getAppContext();
        try {
            app.log('test');
            app.logWarn('test');
            app.logError('test');
            // Упавший логгер не должен подменять ответ платформе или ронять запрос.
            await expect(bot.run('telegram', update())).resolves.toBe('ok');
        } finally {
            await bot.close();
        }
    });

    it('ограничивает длину после экранирования управляющих символов', () => {
        expect(new Redactor((s) => s).text('\u0001'.repeat(3000)).length).toBeLessThanOrEqual(2048);
    });

    it('явный пустой ввод не переиспользует сохранённый запрос, auto выбирает адаптер', async () => {
        const { bot } = setup(false);
        bot.setContent(update());
        try {
            await expect(bot.run('telegram', '')).rejects.toThrow(/пустое содержимое/);
            await expect(bot.run('auto', update())).resolves.toBe('ok');
        } finally {
            await bot.close();
        }
    });

    it('сообщает об исключении getUpdates до повторной попытки', async () => {
        const { bot, errors } = setup();
        const adapter = bot.getAppContext().platforms.telegram as TelegramAdapter;
        jest.spyOn(adapter, 'getUpdates').mockRejectedValue(new Error('offline'));
        const pending = bot.startPolling();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await bot.stopPolling();
        await pending;
        expect(errors.map((e) => e.event.name)).toContain('polling.error');
        await bot.close();
    });

    it('доставляет ошибку из подписчика один раз, пресекая рекурсию', async () => {
        const { bot, events, errors } = setup();
        bot.onDiagnostic(({ trace }) => trace.reportError('action', new Error('test')));
        await bot.run('telegram', update());
        expect(events.map((e) => e.name)).toEqual(['request.end', 'action.error']);
        expect(errors).toHaveLength(1);
        await bot.close();
    });

    it('ошибка в режиме не выключает строгую проверку', () => {
        const { bot } = setup(false);
        bot.setAppMode('strict_prod');
        expect(() => Reflect.apply(bot.setAppMode, bot, ['strict_prodd'])).toThrow(TypeError);
        expect(bot.getAppContext().command.strictMode).toBe(true);
    });

    it('выключена по умолчанию, подписка не включает сервис', async () => {
        const bot = new Bot().use(new TelegramAdapter());
        bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
        bot.initBotController(Controller);
        const hook = jest.fn();
        bot.onDiagnostic(hook);
        await bot.run('telegram', update('fail'));
        expect(bot.getAppContext().diagnostics).toBeNull();
        expect(hook).not.toHaveBeenCalled();
        await bot.close();
    });

    it('предупреждает один раз при подписке без включённой диагностики', async () => {
        const warn = jest.fn();
        const bot = new Bot().use(new TelegramAdapter());
        bot.setLogger({ log: jest.fn(), warn, error: jest.fn() });
        bot.initBotController(Controller);
        const events: ISafeDiagnosticEvent[] = [];
        const offDiagnostic = bot.onDiagnostic((event) => {
            events.push(event);
        });
        const offError = bot.onError(() => {});
        const offSlow = bot.onSlowRequest(() => {});

        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain('diagnostics.enabled');

        // Подписка, сделанная до включения, начинает получать события после него.
        bot.setAppConfig({ diagnostics: { enabled: true, trace: false, slowRequestMs: 0 } });
        await bot.run('telegram', update());
        expect(events).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
        offDiagnostic();
        offError();
        offSlow();
        await bot.close();
    });

    it('подписка при включённой диагностике не пишет предупреждение', async () => {
        const warn = jest.fn();
        const bot = new Bot().use(new TelegramAdapter());
        bot.setLogger({ log: jest.fn(), warn, error: jest.fn() });
        bot.setAppConfig({ diagnostics: { enabled: true, trace: false } });
        const off = bot.onDiagnostic(() => {});
        expect(warn).not.toHaveBeenCalled();
        off();
        await bot.close();
    });

    it.each(['fail', 'reject'])('передаёт %s в onError и сохраняет результат run', async (text) => {
        const { bot, events, errors } = setup();
        await expect(bot.run('telegram', update(text))).resolves.toBe('ok');
        expect(errors).toHaveLength(1);
        expect(errors[0]?.stage).toBe('action');
        expect(events.map((event) => event.name)).toEqual(['action.error', 'request.end']);
        expect(errors[0]?.trace.userId).toBe('42');
        expect(JSON.stringify(events)).not.toContain('first_name');
        await bot.close();
    });

    it('не смешивает параллельные запросы и связывает legacy-логи в trace-режиме', async () => {
        const { bot, errors } = setup(true, true);
        const logs: Record<string, unknown>[] = [];
        bot.setLogger({
            error: (_text, meta): void => {
                if (meta) {
                    logs.push(meta);
                }
            },
            warn: jest.fn(),
            log: jest.fn(),
        });
        bot.use(async (ctx, next) => {
            await Promise.resolve();
            await next();
            ctx.appContext.logError('context');
        });
        await Promise.all([
            bot.run('telegram', update('fail', 1)),
            bot.run('telegram', update('fail', 2)),
        ]);
        expect(errors.map((report) => report.trace.userId).sort()).toEqual(['1', '2']);
        expect(new Set(errors.map((report) => report.trace.traceId)).size).toBe(2);
        const contexts = logs
            .map((meta) => meta.diagnostics as { userId: string } | undefined)
            .filter(Boolean);
        expect(contexts.map((ctx) => ctx?.userId)).toContain('1');
        expect(contexts.map((ctx) => ctx?.userId)).toContain('2');
        await bot.close();
    });

    it('переиспользует requestId и возвращает неизменяемый снимок', async () => {
        const { bot, errors } = setup();
        bot.setAppConfig({ diagnostics: { requestIdFactory: () => 'test-id' } });
        bot.use(requestId());
        bot.use(async (ctx, next) => {
            expect(ctx.traceId).toBe(ctx.platformOptions.requestId);
            await next();
        });
        await bot.run('telegram', update('fail'));
        expect(errors[0]?.trace.traceId).toBe('test-id');
        expect(Object.isFrozen(errors[0]?.trace)).toBe(true);
        await bot.close();
    });

    it.each(['off', 'hash'] as const)(
        'применяет identifiers:%s до всех получателей',
        async (identifiers) => {
            const { bot, errors } = setup();
            bot.setAppConfig({ diagnostics: { identifiers, hashSalt: 'a'.repeat(32) } });
            await bot.run('telegram', update('fail'));
            const id = errors[0]?.trace.userId;
            expect(identifiers === 'off' ? id === undefined : id?.startsWith('h1_')).toBe(true);
            expect(JSON.stringify(errors[0]?.event)).not.toContain('"userId":"42"');
            await bot.close();
        },
    );

    it('не откатывается к raw при отсутствии соли', async () => {
        const previous = process.env.UMBOT_DIAGNOSTICS_SALT;
        delete process.env.UMBOT_DIAGNOSTICS_SALT;
        const { bot, errors } = setup();
        try {
            bot.setAppConfig({ diagnostics: { identifiers: 'hash' } });
            await bot.run('telegram', update('fail'));
            expect(errors[0]?.trace.userId).toBeUndefined();
        } finally {
            if (previous === undefined) {
                delete process.env.UMBOT_DIAGNOSTICS_SALT;
            } else {
                process.env.UMBOT_DIAGNOSTICS_SALT = previous;
            }
            await bot.close();
        }
    });

    it('сбой подписки не меняет ответ и не вызывает рекурсию', async () => {
        const { bot, events } = setup();
        bot.onDiagnostic(() => {
            throw new Error('sink failed');
        });
        bot.onDiagnostic(() => Promise.reject(new Error('async sink failed')));
        await expect(bot.run('telegram', update())).resolves.toBe('ok');
        await bot.close();
        expect(events.map((event) => event.name)).toEqual(['request.end']);
    });

    it('ограничивает незавершённые хуки и время close', async () => {
        const { bot } = setup();
        bot.setAppConfig({ diagnostics: { maxInFlightHooks: 1, flushOnCloseMs: 1 } });
        const hook = jest.fn(() => new Promise<void>(() => {}));
        bot.onDiagnostic(hook);
        await bot.run('telegram', update());
        await bot.run('telegram', update());
        await bot.close();
        expect(hook).toHaveBeenCalledTimes(1);
    });

    it('отписка и отключение конфигурацией прекращают события', async () => {
        const { bot, events } = setup();
        const hook = jest.fn();
        const off = bot.onDiagnostic(hook);
        off();
        await bot.run('telegram', update());
        bot.setAppConfig({ diagnostics: { enabled: false } });
        await bot.run('telegram', update('fail'));
        expect(hook).not.toHaveBeenCalled();
        expect(events).toHaveLength(1);
        await bot.close();
    });

    it('различает HTTP-отказ и пустой ответ, не дублирует outbound.failed', async () => {
        const { bot, events } = setup();
        bot.setAppConfig({ tokens: { telegram: { token: '123456:fake_token' } } });
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            new Response('{}', { status: 403 });
        await bot.send(42, 'hello', 'telegram');
        const failed = events.filter((event) => event.name === 'outbound.failed');
        expect(failed).toHaveLength(1);
        expect(failed[0]?.trace.recipient).toBe('42');
        expect(failed[0]?.attributes.reason).toBe('permission');
        expect(
            events.some((event) => event.name === 'response.empty' || event.name === 'api.error'),
        ).toBe(false);
        await bot.close();
    });

    it('прямой Request сообщает об ошибке, не меняя контракт результата', async () => {
        const { bot, events } = setup();
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            new Response('{}', { status: 429 });
        const result = await new Request(bot.getAppContext()).send('https://example.test/api');
        expect(result.status).toBe(false);
        expect(events.filter((event) => event.name === 'api.error')).toHaveLength(1);
        await bot.close();
    });

    it('выдаёт slow один раз с именем команды и временем этапов', async () => {
        const { bot, events } = setup();
        const onSlow = jest.fn();
        bot.onSlowRequest(onSlow);
        bot.setAppConfig({ diagnostics: { slowRequestMs: 0.000001 } });
        bot.addCommand('hello', ['hello'], (_text, ctx) => {
            ctx.text = 'hello';
            ctx.skipAutoReply = true;
        });
        await bot.run('telegram', update());
        const slow = events.filter((event) => event.name === 'request.slow');
        expect(slow).toHaveLength(1);
        expect(slow[0]?.trace.commandName).toBe('hello');
        expect(slow[0]?.attributes.totalMs).toBeGreaterThan(0);
        expect(onSlow).toHaveBeenCalledTimes(1);
        expect(onSlow.mock.calls[0]?.[0]).toEqual(
            expect.objectContaining({ trace: slow[0]?.trace }),
        );
        await bot.close();
    });
    it('пустой ответ после middleware отличается от отказа API', async () => {
        const { bot, events } = setup();
        bot.setAppConfig({ tokens: { telegram: { token: '123456:fake_token' } } });
        bot.use(() => {});
        await bot.run('telegram', update());
        const empty = events.filter((event) => event.name === 'response.empty');
        expect(empty).toHaveLength(1);
        expect(empty[0]?.trace.stage).toBe('middleware');
        expect(events.some((event) => event.name === 'outbound.failed')).toBe(false);
        await bot.close();
    });

    it('ошибка middleware видна центральному хуку', async () => {
        const { bot, errors } = setup();
        bot.use(() => {
            throw new Error('middleware');
        });
        await bot.run('telegram', update());
        expect(errors[0]?.stage).toBe('middleware');
        await bot.close();
    });

    it('явный ответ через API-фасад сохраняет контекст в minimal', async () => {
        const { bot, events } = setup();
        bot.setAppConfig({ tokens: { telegram: { token: '123456:fake_token' } } });
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            new Response('{}', { status: 429 });
        bot.use(async (ctx) => {
            await ctx.api?.sendPhoto('https://example.test/photo');
        });
        await bot.run('telegram', update());
        const failure = events.find((event) => event.name === 'outbound.failed');
        const end = events.find((event) => event.name === 'request.end');
        expect(failure?.trace.traceId).toBe(end?.trace.traceId);
        expect(failure?.trace.operationId).not.toBe(end?.trace.operationId);
        expect(failure?.trace.parentOperationId).toBe(end?.trace.operationId);
        await bot.close();
    });

    it('ошибка пользовательского логгера не подменяет результат', async () => {
        const { bot, errors } = setup();
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            bot.setLogger({
                error: () => {
                    throw new Error('logger');
                },
                warn: jest.fn(),
                log: jest.fn(),
            });
            await expect(bot.run('telegram', update('fail'))).resolves.toBe('ok');
            expect(errors).toHaveLength(1);
        } finally {
            stderr.mockRestore();
            await bot.close();
        }
    });

    it('kind-only убирает текст ошибки из хуков и legacy-логов', async () => {
        const { bot, errors } = setup();
        const logs: string[] = [];
        bot.setAppConfig({ diagnostics: { errorMessages: 'kind-only', trace: true } });
        bot.setLogger({
            error: (message, meta): void => {
                logs.push(message + JSON.stringify(meta));
            },
            warn: jest.fn(),
            log: jest.fn(),
        });
        await bot.run('telegram', update('fail'));
        expect(errors[0]?.safeError.message).not.toContain('failed');
        expect(logs.join('')).not.toContain('TypeError: failed');
        await bot.close();
    });

    it('маскирует известный секрет в safeError даже при maskSecrets:false', async () => {
        const { bot, errors } = setup();
        bot.setLogger({ maskSecrets: false, error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        bot.setAppConfig({ tokens: { telegram: { token: 'short-secret' } } });
        bot.use((ctx) => {
            ctx.diagnostics?.reportError('action', new Error('short-secret'));
        });
        await bot.run('telegram', update());
        expect(errors[0]?.safeError.message).toBe('***');
        await bot.close();
    });

    it('проверяет пустой ответ в BotTest без сетевой отправки', async () => {
        const tester = new BotTest().use(new TelegramAdapter());
        tester.initBotController(Controller);
        tester.setLogger({ error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        tester.setAppConfig({ diagnostics: { enabled: true, trace: false } });
        const events: ISafeDiagnosticEvent[] = [];
        tester.onDiagnostic((event) => {
            events.push(event);
        });
        tester.use(() => {});
        await tester.simulate('hello', { platform: 'telegram' });
        expect(events.find((event) => event.name === 'response.empty')?.attributes.simulated).toBe(
            true,
        );
        await tester.close();
    });

    it('вебхук включает очередь и отдаёт единственный request.end', async () => {
        const { bot, events } = setup();
        const req = createMockReq(JSON.stringify(update()));
        const res = createMockRes();
        await bot.webhookHandle(req, res);
        expect(res.statusCode).toBe(200);
        expect(events.filter((event) => event.name === 'request.end')).toHaveLength(1);
        await bot.close();
    });

    it('счётчики не включают ID и traceId даже в trace-режиме', async () => {
        const { bot } = setup(true, true);
        const metric = jest.fn();
        bot.setLogger({ metric, error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        await bot.run('telegram', update('fail'));
        const diagnosticMetrics = metric.mock.calls.filter(([name]) =>
            String(name).startsWith('umbot_diagnostic_'),
        );
        expect(diagnosticMetrics.length).toBeGreaterThan(0);
        for (const [, , label] of diagnosticMetrics) {
            expect(JSON.stringify(label)).not.toMatch(/userId|chatId|traceId|operationId/);
        }
        await bot.close();
    });

    it('редактор экранирует управляющие символы и не обходит циклические ошибки', () => {
        const redactor = new Redactor((value) => value);
        expect(redactor.text('a\nb\u001b')).toBe('a\\u000ab\\u001b');
        const error = new Error('message');
        error.cause = error;
        expect(redactor.error(error, {}).message).toBe('message');
        const broken = Object.create(Error.prototype) as Error;
        Object.defineProperty(broken, 'message', {
            get: (): never => {
                throw new Error('getter');
            },
        });
        expect(redactor.error(broken, {}).message).toBe('[unserializable]');
    });
    it('не теряет параллельные отказы прямого Request в одной async-цепочке', async () => {
        const { bot, events } = setup(true, true);
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            new Response('{}', { status: 500 });
        bot.use(async (ctx) => {
            await Promise.all([
                new Request(ctx.appContext).send('https://example.test/a'),
                new Request(ctx.appContext).send('https://example.test/b'),
            ]);
            ctx.skipAutoReply = true;
        });
        await bot.run('telegram', update());
        expect(events.filter((event) => event.name === 'api.error')).toHaveLength(2);
        await bot.close();
    });
    it('отказ очереди сохраняет контекст отклонённого запроса в minimal', async () => {
        const { bot, events } = setup();
        bot.setAppConfig({ turnConcurrency: { mode: 'drop' } });
        let release: () => void = (): void => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        bot.use(async (_ctx, next) => {
            await gate;
            await next();
        });
        const first = bot.run('telegram', update());
        const dropped = bot.run('telegram', update());
        await dropped;
        release();
        await first;
        const event = events.find((item) => item.name === 'queue.dropped');
        expect(event?.trace.userId).toBe('42');
        expect(
            events.filter(
                (item) =>
                    item.name === 'request.end' && item.trace.traceId === event?.trace.traceId,
            ),
        ).toHaveLength(1);
        await bot.close();
    });

    it('параллельные получатели рассылки имеют общий trace и разные operationId', async () => {
        const { bot, events } = setup();
        bot.setAppConfig({ tokens: { telegram: { token: '123456:fake_token' } } });
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            new Response('{}', { status: 403 });
        await bot.broadcast([1, 2], 'message', 'telegram');
        const failed = events.filter((event) => event.name === 'outbound.failed');
        expect(failed).toHaveLength(2);
        expect(new Set(failed.map((event) => event.trace.traceId)).size).toBe(1);
        expect(new Set(failed.map((event) => event.trace.operationId)).size).toBe(2);
        expect(failed.map((event) => event.trace.recipient).sort()).toEqual(['1', '2']);
        expect(events.find((event) => event.name === 'broadcast.end')?.attributes.failed).toBe(2);
        await bot.close();
    });
    it('сохранённый снимок не запускает хуки после close', async () => {
        const { bot, events } = setup();
        await bot.run('telegram', update());
        const snapshot = events[0]?.trace;
        await bot.close();
        const count = events.length;
        snapshot?.reportError('action', new Error('late'));
        expect(events).toHaveLength(count);
    });
    it('ранний отказ неподключённого адаптера попадает в onError без смены контракта', async () => {
        const { bot, errors } = setup();
        await expect(bot.send(42, 'message', 'missing')).resolves.toBe(false);
        await expect(
            bot.editMessage({ platform: 'missing', chatId: 42, messageId: 1 }, 'text'),
        ).rejects.toThrow('не поддерживает');
        expect(errors).toHaveLength(2);
        expect(errors.map((report) => report.event.attributes.reason)).toEqual([
            'unsupported',
            'unsupported',
        ]);
        await bot.close();
    });
    it('UUID из requestIdFactory не маскируется в одинаковый ID разных запросов', async () => {
        const { bot, events } = setup();
        let n = 0;
        bot.setAppConfig({
            diagnostics: {
                requestIdFactory: () => `00000000-0000-0000-0000-${String(++n).padStart(12, '0')}`,
            },
        });
        await bot.run('telegram', update());
        await bot.run('telegram', update());
        const ids = events
            .filter((event) => event.name === 'request.end')
            .map((event) => event.trace.traceId);
        expect(new Set(ids).size).toBe(2);
        expect(ids.every((id) => id.startsWith('d_'))).toBe(true);
        await bot.close();
    });

    it.each(['error', 'slow'] as const)(
        'подавление логов сохраняет отчёт для подписки %s без onDiagnostic',
        (subscription) => {
            const bot = new Bot();
            const log = jest.fn();
            bot.setLogger({ log, error: log, warn: log });
            bot.setAppConfig({
                diagnostics: { enabled: true, logRateLimit: { burst: 0, perMinute: 0 } },
            });
            const report = jest.fn();
            const diagnostics = bot.getAppContext().ensureDiagnostics();
            const host = diagnostics.create('telegram', 'action');
            host.userId = 42;
            if (subscription === 'error') {
                bot.onError(report);
                diagnostics.error(host, 'action', new Error('failure'));
            } else {
                bot.onSlowRequest(report);
                diagnostics.emit(host, 'request.slow', { totalMs: 20, thresholdMs: 10 });
            }
            expect(report).toHaveBeenCalledTimes(1);
            expect(report).toHaveBeenCalledWith(
                expect.objectContaining({ trace: expect.objectContaining({ userId: '42' }) }),
            );
            expect(log).not.toHaveBeenCalled();
        },
    );

    it('агрегатные метрики маскируют строки даже без подписчиков событий', () => {
        const bot = new Bot();
        const metric = jest.fn();
        bot.setLogger({ metric, maskSecrets: false });
        bot.setAppConfig({
            tokens: { telegram: { token: 'local-secret' } },
            diagnostics: { enabled: true },
        });
        const diagnostics = bot.getAppContext().ensureDiagnostics();
        const host = diagnostics.create('local-secret', 'action');
        host.intentName = 'local-secret';
        diagnostics.emit(host, 'request.end', { totalMs: 'local-secret' }, true);
        expect(metric).toHaveBeenCalledWith('umbot_diagnostic_request_end', '***', {
            platform: '***',
            stage: 'action',
            outcome: 'ok',
            commandName: undefined,
            intentName: '***',
        });
    });

    it.each([false, true])(
        'диагностические метрики маскируют имена при maskSecrets:false, подписка=%s',
        async (subscribed) => {
            const bot = new Bot().use(new TelegramAdapter());
            bot.initBotController(Controller);
            const metric = jest.fn();
            bot.setLogger({
                metric,
                maskSecrets: false,
                warn: jest.fn(),
                error: jest.fn(),
                log: jest.fn(),
            });
            bot.setAppConfig({
                tokens: { telegram: { token: 'short-secret' } },
                diagnostics: { enabled: true },
            });
            bot.addCommand('short-secret', ['hello'], (_text, ctx) => {
                ctx.text = 'ok';
                ctx.skipAutoReply = true;
            });
            if (subscribed) {
                bot.onDiagnostic(() => {});
            }
            await bot.run('telegram', update());
            const labels = metric.mock.calls
                .filter(([name]) => String(name).startsWith('umbot_diagnostic_'))
                .map((call) => call[2]);
            expect(labels.length).toBeGreaterThan(0);
            expect(JSON.stringify(labels)).not.toContain('short-secret');
            await bot.close();
        },
    );
    it('публичный reportError не превращает произвольную строку в имя метрики', async () => {
        const { bot, events } = setup();
        const metric = jest.fn();
        bot.setLogger({ metric, log: jest.fn(), warn: jest.fn(), error: jest.fn() });
        bot.use((ctx) => {
            const report = ctx.diagnostics;
            if (report) {
                Reflect.apply(report.reportError, report, [
                    'arbitrary-input',
                    new Error('failure'),
                ]);
            }
            ctx.skipAutoReply = true;
        });
        await bot.run('telegram', update());
        expect(events.find((event) => event.name === 'action.error')?.trace.stage).toBe('action');
        expect(JSON.stringify(metric.mock.calls)).not.toContain('arbitrary-input');
        await bot.close();
    });
    it('сбой logger.metric не создаёт поток одинаковых предупреждений', async () => {
        const { bot } = setup();
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            bot.setLogger({
                log: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                metric: () => {
                    throw new Error('metrics unavailable');
                },
            });
            await bot.run('telegram', update());
            await bot.run('telegram', update());
            expect(stderr).toHaveBeenCalledTimes(1);
        } finally {
            stderr.mockRestore();
            await bot.close();
        }
    });
    it.each([
        ['xoxb-a', 'xox*-***'],
        ['https://hooks.slack.com/actions/a', 'https://hooks.slack.com/actions/***'],
        ['bot1:' + 'a'.repeat(35), 'bot***'],
        ['123456:' + 'a'.repeat(34), '***'],
        ['eyJ' + 'a'.repeat(8) + '.' + 'a'.repeat(8) + '.' + 'a'.repeat(8), '***'],
        ['t1.' + 'a'.repeat(10) + '.' + 'a'.repeat(10), 't1.***'],
        ['00000000-0000-0000-0000-000000000001', '***'],
        ['f'.repeat(32), '***'],
        ['"' + 'Z'.repeat(30) + '"', '"***"'],
        ['Z'.repeat(40), '***'],
        ['pass:"12345678"', 'pass:"***"'],
        ['"pass":"12345678"', '"pass":"***"'],
        ['password: "12345678"', 'password:"***"'],
        ['y0_' + 'a'.repeat(20), '***'],
        ['vk1.a.' + 'a'.repeat(20), 'vk1.a.***'],
        ['command', 'command'],
    ])('быстрый путь метрик сохраняет маскирование %s', (candidate, expected) => {
        const bot = new Bot();
        const metric = jest.fn();
        bot.setLogger({ metric });
        bot.getAppContext().logMetric('probe', 1, { candidate });
        expect(metric.mock.calls[0]?.[2]).toEqual({ candidate: expected });
    });
    it('загружает соль из env при конфигурации и не читает её на пути запроса', async () => {
        const previous = process.env.UMBOT_DIAGNOSTICS_SALT;
        process.env.UMBOT_DIAGNOSTICS_SALT = 'g'.repeat(32);
        const { bot, errors } = setup();
        try {
            bot.setAppConfig({ diagnostics: { identifiers: 'hash' } });
            delete process.env.UMBOT_DIAGNOSTICS_SALT;
            await bot.run('telegram', update('fail'));
            expect(errors[0]?.trace.userId).toMatch(/^h1_/);
            expect(bot.getAppContext().appConfig.diagnostics?.hashSalt).toBe('g'.repeat(32));
        } finally {
            if (previous === undefined) {
                delete process.env.UMBOT_DIAGNOSTICS_SALT;
            } else {
                process.env.UMBOT_DIAGNOSTICS_SALT = previous;
            }
            await bot.close();
        }
    });

    it('legacy-логгер маскирует hashSalt по имени поля', () => {
        const bot = new Bot();
        const error = jest.fn();
        bot.setLogger({ error });
        bot.getAppContext().logError('configuration', {
            diagnostics: { hashSalt: 'g'.repeat(32) },
        });
        expect(error.mock.calls[0]?.[1]).toEqual({ diagnostics: { hashSalt: '***' } });
    });

    it('traceId создаёт только ID, не проецируя идентификаторы запроса', async () => {
        const bot = new Bot().use(new TelegramAdapter());
        bot.setLogger({ error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        bot.initBotController(Controller);
        const factory = jest.fn(() => 'lazy-id');
        bot.setAppConfig({
            diagnostics: { enabled: true, trace: false, requestIdFactory: factory },
        });
        const identifier = jest.spyOn(Redactor.prototype, 'identifier');
        try {
            bot.use((ctx) => {
                expect(ctx.traceId).toBe('lazy-id');
                expect(ctx.traceId).toBe('lazy-id');
                ctx.skipAutoReply = true;
            });
            await bot.run('telegram', update());
            expect(factory).toHaveBeenCalledTimes(1);
            expect(identifier).not.toHaveBeenCalled();
        } finally {
            identifier.mockRestore();
            await bot.close();
        }
    });

    it('не читает stack ошибки без onError, сохраняя безопасное событие', async () => {
        const bot = new Bot().use(new TelegramAdapter());
        bot.setLogger({ error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        bot.initBotController(Controller);
        bot.setAppConfig({ diagnostics: { enabled: true, trace: false } });
        const error = new Error('private message');
        const stack = jest.fn(() => 'private stack');
        Object.defineProperty(error, 'stack', { get: stack });
        const events: ISafeDiagnosticEvent[] = [];
        bot.onDiagnostic((event) => {
            events.push(event);
        });
        bot.use((ctx) => {
            ctx.diagnostics?.reportError('action', error);
            ctx.skipAutoReply = true;
        });
        await bot.run('telegram', update());
        expect(events.some((event) => event.name === 'action.error')).toBe(true);
        expect(stack).not.toHaveBeenCalled();
        const reports: IErrorReport[] = [];
        bot.onError((report) => {
            reports.push(report);
        });
        await bot.run('telegram', update());
        expect(reports[0]?.safeError.stack).toBe('private stack');
        expect(stack).toHaveBeenCalledTimes(1);
        await bot.close();
    });

    it.each([
        [42, 42, 1],
        [7, 7, 2],
        [7, 9, 3],
    ])(
        'проецирует каждый различный ID один раз: chat=%s, recipient=%s',
        (chatId, recipient, count) => {
            const bot = new Bot();
            bot.setAppConfig({
                diagnostics: { enabled: true, identifiers: 'hash', hashSalt: 'z'.repeat(32) },
            });
            const diagnostics = bot.getAppContext().ensureDiagnostics();
            const host = diagnostics.create('telegram', 'outbound');
            host.userId = 42;
            host.chatId = chatId;
            host.recipient = recipient;
            const identifier = jest.spyOn(Redactor.prototype, 'identifier');
            try {
                const snapshot = diagnostics.snapshot(host);
                expect(snapshot.userId).toMatch(/^h1_/);
                expect(snapshot.chatId === snapshot.userId).toBe(chatId === 42);
                expect(snapshot.recipient === snapshot.chatId).toBe(recipient === chatId);
                expect(identifier).toHaveBeenCalledTimes(count);
                expect(Object.isFrozen(snapshot)).toBe(true);
                expect(Object.isFrozen(snapshot.timings)).toBe(true);
            } finally {
                identifier.mockRestore();
            }
        },
    );

    it('off исключает поля ID, а сохранённый снимок не меняется вместе с запросом', () => {
        const bot = new Bot();
        bot.setAppConfig({ diagnostics: { enabled: true, identifiers: 'off' } });
        const diagnostics = bot.getAppContext().ensureDiagnostics();
        const parent = diagnostics.create('telegram', 'action');
        const host = diagnostics.create('telegram', 'outbound', parent);
        Object.assign(host, {
            userId: 42,
            chatId: 42,
            recipient: 7,
            commandName: 'first',
            intentName: 'intent',
        });
        host.timings[STAGE_INDEX.action] = 2;
        const snapshot = diagnostics.snapshot(host);
        const toLogMeta = snapshot.toLogMeta;
        host.commandName = 'second';
        host.timings[STAGE_INDEX.action] = 10;
        expect(toLogMeta()).toEqual({
            diagnostics: expect.objectContaining({ commandName: 'first' }),
        });
        const meta = toLogMeta().diagnostics;
        expect(toLogMeta().diagnostics).toBe(meta);
        expect(Object.isFrozen(meta)).toBe(true);
        expect(meta).toEqual(JSON.parse(JSON.stringify(snapshot)));
        expect(meta).not.toHaveProperty('toLogMeta');
        expect(meta).not.toHaveProperty('reportError');
        expect(snapshot.parentOperationId).toBe(snapshot.traceId);
        for (const key of ['userId', 'chatId', 'recipient']) {
            expect(Object.hasOwn(snapshot, key)).toBe(false);
        }
        expect(snapshot.commandName).toBe('first');
        expect(snapshot.intentName).toBe('intent');
        expect(snapshot.timings.action).toBe(2);
    });

    it('отложенные метаданные используют уже очищенный снимок, а не новые настройки или raw host', () => {
        const bot = new Bot();
        bot.setAppConfig({
            tokens: { telegram: { token: 'local-secret' } },
            diagnostics: { enabled: true, identifiers: 'hash', hashSalt: 'x'.repeat(32) },
        });
        const diagnostics = bot.getAppContext().ensureDiagnostics();
        const host = diagnostics.create('telegram', 'command');
        Object.assign(host, { userId: 42, commandName: 'local-secret' });
        const snapshot = diagnostics.snapshot(host);
        bot.setAppConfig({
            tokens: { telegram: { token: 'replacement' } },
            diagnostics: { identifiers: 'off', hashSalt: 'y'.repeat(32) },
        });
        host.commandName = 'changed';
        expect(snapshot.toLogMeta()).toEqual({
            diagnostics: expect.objectContaining({
                commandName: '***',
                userId: snapshot.userId,
            }),
        });
        expect(snapshot.userId).toMatch(/^h1_/);
        expect(JSON.stringify(snapshot.toLogMeta())).not.toContain('local-secret');
    });

    it('не запускает часы поиска при выключенном пороге и отсутствии метрик', () => {
        class SearchController extends Controller {
            search(): void {
                this._getIntent('hello');
            }
        }
        const bot = new Bot();
        bot.setAppConfig({ diagnostics: { enabled: true, slowStepMs: 0 } });
        const controller = new SearchController(bot.getAppContext());
        const clock = jest.spyOn(performance, 'now');
        try {
            controller.search();
            expect(clock).not.toHaveBeenCalled();
        } finally {
            clock.mockRestore();
        }
    });

    it('время подписчика пустого ответа не превращает быстрый запрос в медленный', () => {
        /** Контракта адаптера достаточно: важны только события диагностики. */
        const adapter = new TelegramAdapter() as unknown as IPlatformAdapter;
        const bot = new Bot().use(adapter);
        bot.setLogger({ error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        bot.setAppConfig({ diagnostics: { enabled: true, trace: false, slowRequestMs: 100 } });
        const controller = new Controller(bot.getAppContext());
        controller.appType = 'telegram';
        const diagnostics = bot.getAppContext().ensureDiagnostics();
        const events: ISafeDiagnosticEvent[] = [];
        let now = 10;
        const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            diagnostics.attach(controller);
            bot.onDiagnostic((event) => {
                events.push(event);
                if (event.name === 'response.empty') {
                    now += 1000;
                }
            });
            now = 30;
            diagnostics.finish(controller, true, adapter);
            expect(events.map((event) => event.name)).toEqual(['response.empty', 'request.end']);
            expect(events.map((event) => event.trace.durationMs)).toEqual([20, 20]);
            expect(events[1]?.trace.timings.parse).toBe(20);
        } finally {
            clock.mockRestore();
        }
    });

    it('суммирует повторные этапы в таймингах', () => {
        const bot = new Bot();
        bot.setAppConfig({ diagnostics: { enabled: true } });
        const diagnostics = bot.getAppContext().ensureDiagnostics();
        let now = 10;
        const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            const host = diagnostics.create('telegram', 'action');
            diagnostics.stage(host, 'command');
            now = 15;
            diagnostics.stage(host, 'action');
            now = 25;
            diagnostics.stage(host, 'command');
            host.finished = 30;
            diagnostics.stage(host, 'response');
            const snapshot = diagnostics.snapshot(host);
            expect(snapshot.timings).toEqual({ action: 10, command: 10 });
        } finally {
            clock.mockRestore();
        }
    });

    it('timings: off сохраняет durationMs и stage, но не собирает разбивку', async () => {
        let actionSnapshot: IRequestDiagnostics | null = null;
        class SnapshotController extends BotController {
            action(): void {
                actionSnapshot = this.diagnostics;
                this.text = 'ok';
                this.skipAutoReply = true;
            }
        }
        const bot = new Bot().use(new TelegramAdapter());
        bot.initBotController(SnapshotController);
        bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
        bot.setAppConfig({
            diagnostics: { enabled: true, slowRequestMs: 0, timings: 'off' },
        });
        const events: ISafeDiagnosticEvent[] = [];
        bot.onDiagnostic((event) => {
            events.push(event);
        });
        await bot.run('telegram', update());
        await bot.close();

        // Присвоение в action() не сужает поток в analysis: читаем через явный тип.
        const snapshot = actionSnapshot as IRequestDiagnostics | null;
        expect(snapshot).not.toBeNull();
        if (snapshot === null) {
            throw new Error('снимок контекста не создан');
        }
        expect(snapshot.timings).toEqual({});
        expect(snapshot.stage).toBe('action');
        expect(typeof snapshot.durationMs).toBe('number');

        const end = events.find((event) => event.name === 'request.end');
        expect(end?.trace.timings).toEqual({});
        expect(Object.isFrozen(end?.trace.timings)).toBe(true);
        expect(typeof end?.trace.durationMs).toBe('number');
    });

    it('не отмечает сохранение после ответа, когда сохранять данные не требуется', async () => {
        const { bot, events } = setup();
        await bot.run('telegram', update());
        expect(events.find((event) => event.name === 'request.end')?.trace.stage).toBe('response');
        await bot.close();
    });

    it('ошибка разбора завершает диагностику ровно один раз', async () => {
        const { bot, events, errors } = setup();
        await expect(bot.run('telegram', '{')).rejects.toThrow();
        expect(errors).toHaveLength(1);
        expect(errors[0]?.stage).toBe('parse');
        const end = events.filter((event) => event.name === 'request.end');
        expect(end).toHaveLength(1);
        expect(end[0]?.trace.outcome).toBe('error');
        expect(end[0]?.trace.timings.parse).toBeGreaterThanOrEqual(0);
        await bot.close();
    });

    it('повторное создание и закрытие ботов не удерживает AsyncLocalStorage', () => {
        const program = `
            const hooks = require('node:async_hooks');
            const refs = [];
            Object.defineProperty(hooks, 'AsyncLocalStorage', {
                value: new Proxy(hooks.AsyncLocalStorage, {
                    construct(target, args, newTarget) {
                        const storage = Reflect.construct(target, args, newTarget);
                        refs.push(new WeakRef(storage));
                        return storage;
                    },
                }),
                configurable: true,
            });
            const root = ${JSON.stringify(resolve(__dirname, '../../dist'))};
            const { Bot, BotController } = require(root);
            const { TelegramAdapter } = require(root + '/plugins');
            class Controller extends BotController {
                async action() {
                    await Promise.resolve();
                    this.text = 'ok';
                    this.skipAutoReply = true;
                }
            }
            async function cycle(query) {
                const bot = new Bot();
                bot.setLogger({ log() {}, warn() {}, error() {} });
                bot.use(new TelegramAdapter());
                bot.initBotController(Controller);
                bot.setAppConfig({ diagnostics: { enabled: true, trace: false } });
                await bot.run('telegram', query);
                await bot.close();
            }
            async function main() {
                const query = {
                    update_id: 1,
                    message: { message_id: 1, from: { id: 42 }, chat: { id: 42 }, text: 'hello' },
                };
                for (let i = 0; i < 100; i++) {
                    await cycle(query);
                }
                for (let i = 0; i < 3; i++) {
                    await new Promise(resolve => setImmediate(resolve));
                    global.gc();
                }
                const retained = refs.filter(ref => ref.deref()).length;
                console.log(JSON.stringify({
                    instrumented: refs.length > 0,
                    bounded: retained <= 1,
                    allocated: refs.length,
                    retained,
                }));
            }
            main().catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const result: unknown = JSON.parse(
            execFileSync(process.execPath, ['--expose-gc', '-e', program], {
                encoding: 'utf8',
                timeout: 20_000,
            }),
        );
        expect(result).toEqual(expect.objectContaining({ instrumented: true, bounded: true }));
    });

    it.each(['middleware', 'slow'] as const)(
        'отключение сбора из %s останавливает итоговую метрику без onDiagnostic',
        async (disableAt) => {
            const bot = new Bot().use(new TelegramAdapter());
            bot.initBotController(Controller);
            const metric = jest.fn();
            bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), metric });
            bot.setAppConfig({
                diagnostics: {
                    enabled: true,
                    trace: false,
                    slowRequestMs: disableAt === 'slow' ? 0.000001 : 0,
                },
            });
            if (disableAt === 'middleware') {
                bot.use((ctx) => {
                    bot.setAppConfig({ diagnostics: { enabled: false } });
                    ctx.skipAutoReply = true;
                });
            } else {
                bot.onSlowRequest(() => {
                    bot.setAppConfig({ diagnostics: { enabled: false } });
                });
            }
            await bot.run('telegram', update());
            expect(
                metric.mock.calls.filter(([name]) => name === 'umbot_diagnostic_request_end'),
            ).toHaveLength(0);
            await bot.close();
        },
    );

    it('закрытая диагностика не отправляет метрику позднего завершения', async () => {
        const bot = new Bot();
        bot.setAppConfig({ diagnostics: { enabled: true } });
        const diagnostics = bot.getAppContext().ensureDiagnostics();
        const host = diagnostics.create('telegram', 'action');
        await bot.close();
        const metric = jest.fn();
        bot.setLogger({ metric });
        diagnostics.end(host);
        expect(metric).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        'при лимите логов метрики не требуют полного trace, подписчик=%s',
        (subscribed) => {
            const bot = new Bot();
            const metric = jest.fn();
            bot.setLogger({ metric, error: jest.fn(), warn: jest.fn(), log: jest.fn() });
            const factory = jest.fn(() => 'event-id');
            bot.setAppConfig({
                tokens: { telegram: { token: 'local-secret' } },
                diagnostics: {
                    enabled: true,
                    identifiers: 'hash',
                    hashSalt: 'z'.repeat(32),
                    requestIdFactory: factory,
                    logRateLimit: { burst: 0, perMinute: 0 },
                },
            });
            const diagnostics = bot.getAppContext().ensureDiagnostics();
            const host = diagnostics.create('telegram', 'action');
            Object.assign(host, { userId: 42, chatId: 42, commandName: 'local-secret' });
            const events: ISafeDiagnosticEvent[] = [];
            if (subscribed) {
                bot.onDiagnostic((event) => {
                    events.push(event);
                });
            }
            const identifier = jest.spyOn(Redactor.prototype, 'identifier');
            try {
                diagnostics.error(host, 'action', new Error('failure'));
                expect(identifier).toHaveBeenCalledTimes(subscribed ? 2 : 0);
                expect(factory).toHaveBeenCalledTimes(subscribed ? 1 : 0);
                expect(events).toHaveLength(subscribed ? 1 : 0);
                expect(metric).toHaveBeenCalledWith('umbot_diagnostic_action_error', 1, {
                    platform: 'telegram',
                    stage: 'action',
                    outcome: 'error',
                    commandName: '***',
                    intentName: undefined,
                });
                expect(metric).toHaveBeenCalledWith('umbot_diagnostic_error_total', 1, {
                    event: 'action.error',
                });
                expect(JSON.stringify(metric.mock.calls)).not.toMatch(
                    /local-secret|userId|chatId|traceId/,
                );
                if (subscribed) {
                    expect(events[0]?.trace.userId).toMatch(/^h1_/);
                }
            } finally {
                identifier.mockRestore();
            }
        },
    );
});
