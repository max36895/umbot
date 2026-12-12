/**
 * Внешняя координация: bot.setCoordination подключает IDeliveryDedup/ITurnQueue,
 * ядро дожидается async-методов, передаёт очереди готовый контекст режима и
 * освобождает провайдеров при close().
 */
import { Bot, BotController } from '../../src';
import type {
    IAckEarly,
    IDeliveryDedup,
    IDeliveryHandle,
    IDeliveryResponse,
    IPlatformAdapter,
    ITurnQueue,
    ITurnQueueContext,
    TDeliveryAcceptance,
    TRunResult,
    TTurnTask,
} from '../../src';
import { BasePlatformAdapter } from '../../src/plugins';
import {
    createTransportBot,
    IngressTestAdapter,
    resetTrace,
    trace,
    TraceController,
} from '../helpers/transportAdapters';

const noopLogger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

/** Дедупликация-заглушка: запоминает вызовы, умеет отвечать повтором. */
class RecordingDedup implements IDeliveryDedup {
    readonly accepted: Array<{ platform: string; body: string | object }> = [];
    readonly finished: Array<{
        processed: boolean;
        handle: IDeliveryHandle | null;
        response: IDeliveryResponse | null | undefined;
    }> = [];
    acked = 0;
    duplicate = false;
    destroyed = false;
    finishDelayMs = 0;

    accept(
        adapter: IPlatformAdapter,
        _query: unknown,
        body: string | object,
    ): Promise<TDeliveryAcceptance> {
        this.accepted.push({ platform: adapter.platformName, body });
        return Promise.resolve(
            this.duplicate
                ? { duplicate: true, respond: { statusCode: 200, body: 'dup' } }
                : { platform: adapter.platformName, key: 'delivery-1' },
        );
    }

    acceptEvent(adapter: IPlatformAdapter, _event: string | object): Promise<TDeliveryAcceptance> {
        return Promise.resolve({ platform: adapter.platformName, key: 'event-1' });
    }

    setDeliveryAck(_delivery: IDeliveryHandle | null, _ack: IAckEarly): void {
        this.acked++;
    }

    async finish(
        delivery: IDeliveryHandle | null,
        processed: boolean,
        response?: IDeliveryResponse | null,
    ): Promise<void> {
        if (this.finishDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, this.finishDelayMs));
        }
        this.finished.push({ processed, handle: delivery, response });
    }

    destroy(): void {
        this.destroyed = true;
    }
}

/** Очередь-заглушка: запоминает контекст и сразу выполняет задачу. */
class RecordingQueue implements ITurnQueue {
    readonly contexts: ITurnQueueContext[] = [];
    released = 0;
    drained = false;
    destroyed = false;

    run(context: ITurnQueueContext, task: TTurnTask): Promise<TRunResult> {
        this.contexts.push(context);
        return task(() => {
            this.released++;
        });
    }

    drain(): Promise<void> {
        this.drained = true;
        return Promise.resolve();
    }

    destroy(): void {
        this.destroyed = true;
    }
}

/** Ingress-адаптер, ответ которого несёт содержимое (content-протокол). */
class ContentIngressAdapter extends IngressTestAdapter {
    public override async getContent(): Promise<string> {
        return 'content';
    }
}

/** Голосовой адаптер с ограниченным сроком ответа. */
class VoiceAdapter extends BasePlatformAdapter {
    public override platformName = 'voice-test';
    public override isVoice = true;

    public isPlatformOnQuery(): boolean {
        return true;
    }

    public setQueryData(_query: unknown, controller: BotController): boolean {
        controller.userId = 'voice-user';
        return true;
    }

    public getContent(): string {
        return 'ok';
    }

    public getResponseTimeout(): number {
        return 3000;
    }

    public getProcessingTime(): number {
        return 1000;
    }
}

describe('bot.setCoordination: дедупликация доставок', () => {
    beforeEach(() => {
        resetTrace();
    });

    it('использует внешний IDeliveryDedup и дожидается async finish', async () => {
        const dedup = new RecordingDedup();
        dedup.finishDelayMs = 5;
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ deliveryDedup: dedup });
        const body = JSON.stringify({
            legacy: true,
            message: { text: 'dedup', chat: { id: 1 } },
        });

        const result = await bot.webhookEvent(body, { 'x-test-ingress': '1' });

        expect(result.statusCode).toBe(200);
        expect(trace).toEqual(['start:dedup', 'end:dedup']);
        expect(dedup.accepted).toEqual([{ platform: 'ingresstest', body }]);
        expect(dedup.finished).toEqual([
            {
                processed: true,
                handle: { platform: 'ingresstest', key: 'delivery-1' },
                // Дефолтный 200 ok не передаётся: провайдер сам считает его ok.
                response: undefined,
            },
        ]);
    });

    it('передаёт внешнему провайдеру ответ с содержимым', async () => {
        const dedup = new RecordingDedup();
        const bot = createTransportBot(new ContentIngressAdapter(), TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ deliveryDedup: dedup });
        const body = JSON.stringify({
            legacy: true,
            message: { text: 'content', chat: { id: 1 } },
        });

        await bot.webhookEvent(body, { 'x-test-ingress': '1' });

        expect(dedup.finished[0]?.response).toEqual({
            statusCode: 200,
            body: 'content',
        });
    });

    it('повтор доставки отвечает готовым ответом провайдера', async () => {
        const dedup = new RecordingDedup();
        dedup.duplicate = true;
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ deliveryDedup: dedup });

        const result = await bot.webhookEvent(
            JSON.stringify({ legacy: true, message: { text: 'dup', chat: { id: 1 } } }),
            { 'x-test-ingress': '1' },
        );

        expect(result).toEqual({ statusCode: 200, body: 'dup' });
        expect(trace).toEqual([]);
    });

    it('close() освобождает провайдера', async () => {
        const dedup = new RecordingDedup();
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ deliveryDedup: dedup });

        await bot.close();

        expect(dedup.destroyed).toBe(true);
    });

    it('setCoordination(null) возвращает встроенные in-memory реализации', async () => {
        const dedup = new RecordingDedup();
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ deliveryDedup: dedup });
        bot.setCoordination(null);

        const body = JSON.stringify({
            legacy: true,
            message: { text: 'reset', chat: { id: 1 } },
        });
        const first = await bot.webhookEvent(body, { 'x-test-ingress': '1' });
        const second = await bot.webhookEvent(body, { 'x-test-ingress': '1' });

        // Обе доставки обработаны штатно, но внешний провайдер больше не вызывается:
        // приёмом занимается встроенная in-memory дедупликация.
        expect(first.statusCode).toBe(200);
        expect(second.statusCode).toBe(200);
        expect(dedup.accepted).toEqual([]);
        expect(trace).toEqual(['start:reset', 'end:reset', 'start:reset', 'end:reset']);
    });
});

describe('bot.setCoordination: очередь разговоров', () => {
    it('отказ приёма доставки возвращает 500 и не запускает handler', async () => {
        resetTrace();
        const dedup = new RecordingDedup();
        jest.spyOn(dedup, 'accept').mockRejectedValue(new Error('хранилище недоступно'));
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ deliveryDedup: dedup });
        try {
            const result = await bot.webhookEvent(
                {
                    legacy: true,
                    message: { text: 'fail', chat: { id: 1 } },
                },
                { 'x-test-ingress': '1' },
            );
            expect(result.statusCode).toBe(500);
            expect(trace).toEqual([]);
        } finally {
            await bot.close();
        }
    });

    it('ошибка сохранения исхода доставки логируется без подмены ответа', async () => {
        const dedup = new RecordingDedup();
        jest.spyOn(dedup, 'finish').mockRejectedValue(new Error('запись недоступна'));
        const error = jest.fn();
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger({ ...noopLogger, error });
        bot.setCoordination({ deliveryDedup: dedup });
        try {
            expect(
                (
                    await bot.webhookEvent(
                        { legacy: true, message: { text: 'ok', chat: { id: 1 } } },
                        { 'x-test-ingress': '1' },
                    )
                ).statusCode,
            ).toBe(200);
            expect(error).toHaveBeenCalledWith(
                expect.stringContaining('не сохранила исход доставки'),
                expect.anything(),
            );
        } finally {
            await bot.close();
        }
    });

    it('close ждёт async release до уничтожения провайдеров', async () => {
        const queue = new RecordingQueue();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        jest.spyOn(queue, 'run').mockImplementation((_context, task) => task(() => gate));
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger(noopLogger);
        bot.setCoordination({ turnQueue: queue });
        const turn = bot.run(
            'ingresstest',
            JSON.stringify({ legacy: true, message: { text: 'wait', chat: { id: 1 } } }),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        const closing = bot.close();
        try {
            expect(queue.destroyed).toBe(false);
        } finally {
            release();
            await Promise.all([turn, closing]);
        }
        expect(queue.destroyed).toBe(true);
    });

    it('отказы release, drain и destroy не мешают ответить и закрыть второй провайдер', async () => {
        const queue = new RecordingQueue();
        const dedup = new RecordingDedup();
        const fail = (): Promise<void> => Promise.reject(new Error('сбой провайдера'));
        jest.spyOn(queue, 'run').mockImplementation((_context, task) => task(fail));
        jest.spyOn(queue, 'drain').mockImplementation(fail);
        jest.spyOn(queue, 'destroy').mockImplementation(fail);
        const error = jest.fn();
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger({ ...noopLogger, error });
        bot.setCoordination({ turnQueue: queue, deliveryDedup: dedup });
        expect(
            await bot.run(
                'ingresstest',
                JSON.stringify({ legacy: true, message: { text: 'ok', chat: { id: 1 } } }),
            ),
        ).toBe('ok');
        await bot.close();
        expect(dedup.destroyed).toBe(true);
        expect(error).toHaveBeenCalledTimes(3);
    });

    it('свободная очередь не вычисляет ответ отказа адаптера', async () => {
        const adapter = new IngressTestAdapter();
        const busy = jest.spyOn(adapter, 'getBusyResponse').mockImplementation(() => {
            throw new Error('ответ отказа не нужен');
        });
        const bot = createTransportBot(adapter, TraceController);
        bot.setLogger(noopLogger);
        try {
            await expect(
                bot.run(
                    'ingresstest',
                    JSON.stringify({
                        legacy: true,
                        message: { text: 'free', chat: { id: 42 } },
                    }),
                ),
            ).resolves.toBe('ok');
            expect(busy).not.toHaveBeenCalled();
        } finally {
            await bot.close();
        }
    });

    beforeEach(() => {
        resetTrace();
    });

    it('передаёт режим, пределы и busy-ответ, освобождает слот', async () => {
        const queue = new RecordingQueue();
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger(noopLogger);
        bot.setAppConfig({ turnConcurrency: { mode: 'serial', maxWait: 1234, maxQueue: 7 } });
        bot.setCoordination({ turnQueue: queue });

        const result = await bot.run(
            'ingresstest',
            JSON.stringify({ legacy: true, message: { text: 'queue', chat: { id: 42 } } }),
        );

        expect(result).toBe('ok');
        expect(queue.contexts).toHaveLength(1);
        const context = queue.contexts[0]!;
        expect(context.mode).toBe('serial');
        expect(context.maxWait).toBe(1234);
        expect(context.maxQueue).toBe(7);
        expect(context.sessionKey).toContain('42');
        expect(context.busyResponse).toBe('ok');
        expect(queue.released).toBe(1);

        await bot.close();
        expect(queue.drained).toBe(true);
        expect(queue.destroyed).toBe(true);
    });

    it('голосовая платформа получает mode=wait и половину оставшегося срока', async () => {
        const queue = new RecordingQueue();
        const bot = new Bot();
        bot.setLogger(noopLogger);
        bot.use(new VoiceAdapter());
        bot.initBotController(TraceController);
        bot.setAppConfig({ turnConcurrency: { mode: 'drop', maxWait: 5000 } });
        bot.setCoordination({ turnQueue: queue });

        await bot.run('voice-test', {});

        expect(queue.contexts).toHaveLength(1);
        expect(queue.contexts[0]!.mode).toBe('wait');
        // getResponseTimeout 3000, getProcessingTime 1000 → (3000 - 1000) / 2.
        expect(queue.contexts[0]!.maxWait).toBe(1000);
    });

    it('после первого запроса провайдеров менять нельзя', async () => {
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);
        bot.setLogger(noopLogger);
        await bot.run(
            'ingresstest',
            JSON.stringify({ legacy: true, message: { text: 'once', chat: { id: 1 } } }),
        );

        expect(() => bot.setCoordination({ turnQueue: new RecordingQueue() })).toThrow(
            'до первого запроса',
        );
    });
});
