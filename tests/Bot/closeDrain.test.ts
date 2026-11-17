/**
 * A4: close() — запрет новых внешних операций синхронно, дрейн принятых до
 * пустого реестра. Acked-запрос (HTTP-ответ уже отправлен) и остаток batch
 * завершаются до уничтожения зависимостей (плагины, БД).
 */
import {
    AckTestAdapter,
    AckTraceController,
    BatchTestAdapter,
    TraceController,
    ackUpdate,
    batchEnvelope,
    createMockReq,
    createMockRes,
    createTransportBot,
    resetTrace,
    setHandlerDelay,
    trace,
} from '../helpers/transportAdapters';
import { TelegramAdapter } from '../../src/plugins';
import { WebhookServer } from '../../src/core/utils/WebhookServer';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('A4: close() дожидается принятых операций', () => {
    beforeEach(() => {
        resetTrace();
        jest.restoreAllMocks();
    });

    it('не открывает HTTP-сервер после начала close()', async () => {
        const bot = createTransportBot(new AckTestAdapter(), AckTraceController);
        const start = jest.spyOn(WebhookServer.prototype, 'start').mockImplementation(() => {
            throw new Error('HTTP server started');
        });
        const closing = bot.close();
        try {
            expect(() => bot.start()).toThrow(/Bot закрывается/);
            expect(start).not.toHaveBeenCalled();
        } finally {
            start.mockRestore();
            await closing;
        }
    });

    it('ответы на новые запросы с 503 не продлевают drain принятого запроса', async () => {
        const bot = createTransportBot(new AckTestAdapter(), AckTraceController);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let releaseRejected!: () => void;
        const rejectedGate = new Promise<void>((resolve) => {
            releaseRejected = resolve;
        });
        let started!: () => void;
        const callbackStarted = new Promise<void>((resolve) => {
            started = resolve;
        });
        const accepted = bot.webhookHandle(
            createMockReq(ackUpdate(1)),
            createMockRes(),
            async (_req, res, state) => {
                started();
                await gate;
                state.defaultSend(res, state);
            },
        );
        await callbackStarted;
        let closed = false;
        const closing = bot.close().then(() => {
            closed = true;
        });
        const rejectedResponse = createMockRes();
        let rejectedDone: Promise<void> | undefined;
        const rejected = bot.webhookHandle(
            createMockReq(ackUpdate(2)),
            rejectedResponse,
            (_req, res, state) => {
                rejectedDone = rejectedGate.then(() => state.defaultSend(res, state));
                return rejectedDone;
            },
        );
        try {
            release();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(closed).toBe(true);
            expect(rejectedResponse.writableEnded).toBe(false);
            expect(trace).toEqual(['start:1', 'end:1']);
        } finally {
            release();
            releaseRejected();
            await Promise.all([accepted, rejected, rejectedDone, closing]);
        }
        expect(rejectedResponse.statusCode).toBe(503);
    });

    it.each([
        { closeBeforeBody: false, rejectCallback: false },
        { closeBeforeBody: true, rejectCallback: false },
        { closeBeforeBody: true, rejectCallback: true },
    ])('дренирует async responseCb до destroy: %j', async ({ closeBeforeBody, rejectCallback }) => {
        const bot = createTransportBot(new AckTestAdapter(), AckTraceController);
        const events: string[] = [];
        bot.use({
            init: () => {},
            destroy: () => {
                events.push('destroy');
            },
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started!: () => void;
        const callbackStarted = new Promise<void>((resolve) => {
            started = resolve;
        });
        const res = createMockRes();
        const handled = bot.webhookHandle(
            createMockReq(ackUpdate(1)),
            res,
            async (_req, response, state) => {
                started();
                await gate;
                events.push('callback');
                if (rejectCallback) {
                    throw new Error('response callback failed');
                }
                state.defaultSend(response, state);
            },
        );
        if (!closeBeforeBody) {
            await callbackStarted;
        }
        let closed = false;
        const closing = bot.close().then(() => {
            closed = true;
        });
        try {
            await callbackStarted;
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(closed).toBe(false);
            expect(events).toEqual([]);
        } finally {
            release();
            await Promise.all([handled, closing]);
        }
        expect(events).toEqual(['callback', 'destroy']);
        expect(res.ends).toEqual(['ok']);
    });

    it('close() дожидается acked-обработки, чей HTTP-ответ уже отправлен', async () => {
        const adapter = new AckTestAdapter();
        adapter.ackEarly = { when: 'now', body: { early: true } };
        setHandlerDelay(300);
        const bot = createTransportBot(adapter, AckTraceController);
        bot.setLogger({ error: () => {}, warn: () => {} });
        const res = createMockRes();
        let handledDone = false;
        const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res).then(() => {
            handledDone = true;
        });
        await sleep(100);
        // Ack уже отправлен, handler ещё работает: сокет уже не удерживает обработку.
        expect(res.writableEnded).toBe(true);
        expect(handledDone).toBe(false);
        const closePromise = bot.close();
        await closePromise;
        // close() не завершился раньше обработки: зависимости не уничтожены
        // под работающим handler'ом.
        expect(handledDone).toBe(true);
        expect(trace).toEqual(['start:1', 'end:1']);
        await handled;
    });

    it('close() дожидается очереди разговоров и остатка batch', async () => {
        const adapter = new BatchTestAdapter();
        setHandlerDelay(80);
        const bot = createTransportBot(adapter, TraceController);
        bot.setLogger({ error: () => {}, warn: () => {} });
        const res = createMockRes();
        let handledDone = false;
        const handled = bot
            .webhookHandle(
                createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }])),
                res,
            )
            .then(() => {
                handledDone = true;
            });
        await sleep(30);
        // close() начат при незавершённой пачке: e2/e3 — продолжения принятой
        // операции и обязаны выполниться.
        const closePromise = bot.close();
        await closePromise;
        expect(handledDone).toBe(true);
        expect(trace).toEqual(['start:e1', 'end:e1', 'start:e2', 'end:e2', 'start:e3', 'end:e3']);
        await handled;
    });

    it('входящие вебхуки при закрытии получают 503 синхронно', async () => {
        const adapter = new AckTestAdapter();
        const bot = createTransportBot(adapter, AckTraceController);
        bot.setLogger({ error: () => {}, warn: () => {} });
        const closePromise = bot.close();
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res);
        expect(res.statusCode).toBe(503);
        expect(trace).toEqual([]);
        await closePromise;
    });

    it('синхронный throw из responseCb: ответ уходит по умолчанию, платформа без ответа не остаётся', async () => {
        const bot = createTransportBot(new AckTestAdapter(), AckTraceController);
        const error = jest.fn();
        bot.setLogger({ error, warn: () => {} });
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res, () => {
            throw new Error('callback boom');
        });
        expect(res.ends).toEqual(['ok']);
        expect(error).toHaveBeenCalled();
        await bot.close();
    });

    it('webhookEvent при закрытии получает 503, handler не запускается', async () => {
        const bot = createTransportBot(new AckTestAdapter(), AckTraceController);
        bot.setLogger({ error: () => {}, warn: () => {} });
        const closePromise = bot.close();
        const result = await bot.webhookEvent(ackUpdate(1), {});
        expect(result.statusCode).toBe(503);
        expect(trace).toEqual([]);
        await closePromise;
    });

    it('run() и startPolling() после close() отклоняются', async () => {
        const bot = createTransportBot(new AckTestAdapter(), AckTraceController);
        bot.setLogger({ error: () => {}, warn: () => {} });
        await bot.close();
        await expect(bot.run('acktest', {})).rejects.toThrow(/Bot закрывается/);
        await expect(
            bot.startPolling({ appType: 'acktest', adapter: new AckTestAdapter() }),
        ).rejects.toThrow(/Bot закрывается/);
    });

    it('close() идемпотентен: повторный вызов завершается без ошибок', async () => {
        const adapter = new AckTestAdapter();
        const bot = createTransportBot(adapter, AckTraceController);
        bot.setLogger({ error: () => {}, warn: () => {} });
        await bot.close();
        await expect(bot.close()).resolves.toBeUndefined();
    });

    it('дренирует прямые run с синхронным разбором и занятой очередью', async () => {
        setHandlerDelay(50);
        const bot = createTransportBot(new TelegramAdapter('test-token'), TraceController, {
            turnConcurrency: { mode: 'serial' },
        });
        const first = bot.run('telegram', ackUpdate(1));
        const second = bot.run('telegram', ackUpdate(2));
        const closing = bot.close();
        expect(bot.close()).toBe(closing);
        await closing;
        expect(trace).toEqual(['start:msg-1', 'end:msg-1', 'start:msg-2', 'end:msg-2']);
        await Promise.all([first, second]);
    });
});
