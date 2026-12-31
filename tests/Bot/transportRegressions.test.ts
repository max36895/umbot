import {
    BatchTestAdapter,
    TraceController,
    batchEnvelope,
    createMockReq,
    createMockRes,
    createTransportBot,
    resetTrace,
    trace,
} from '../helpers/transportAdapters';
import { EventEmitter } from 'node:events';
import { createAckContext } from '../../src/core/utils/AckContext';
import { WebhookClientSignal } from '../../src/core/utils/WebhookClientSignal';

describe('границы транспортного контракта', () => {
    beforeEach(resetTrace);
    afterEach(() => jest.useRealTimers());

    it('splitDelivery null продолжает одиночную обработку', async () => {
        const adapter = new BatchTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(JSON.stringify({ envelope: true, id: 'single' })),
            res,
        );
        expect(trace).toEqual(['start:single', 'end:single']);
        expect(res.statusCode).toBe(200);
        await bot.close();
    });

    it.each([{ events: [] }, { events: [{ id: 'one' }] }])(
        'быстрая пачка сохраняет протокольный ack: %j',
        async ({ events }) => {
            const adapter = new BatchTestAdapter();
            adapter.envelopeAck = {
                when: 'deadline',
                body: '',
                headers: { 'Content-Type': 'text/custom' },
            };
            const bot = createTransportBot(adapter, TraceController);
            const res = createMockRes();
            await bot.webhookHandle(createMockReq(batchEnvelope(events)), res);
            expect(res.ends).toEqual(['']);
            expect(res.headers['Content-Type']).toBe('text/custom');
            await bot.close();
        },
    );

    it('разрешение после целевого момента отправляет ack в пределах дедлайна', async () => {
        jest.useFakeTimers();
        const receipt = Date.now();
        const context = createAckContext(receipt + 1000, receipt);
        let acked = false;
        void context.promise.then(() => {
            acked = true;
        });
        await jest.advanceTimersByTimeAsync(800);
        expect(acked).toBe(false);
        context.mark({ when: 'deadline' });
        await Promise.resolve();
        expect(acked).toBe(true);
        context.dispose();
    });

    it('async responseCb остаётся единственным владельцем batch-ответа при позднем сбое', async () => {
        const adapter = new BatchTestAdapter();
        adapter.envelopeAck = { when: 'now', body: 'accepted' };
        let checks = 0;
        adapter.isSignatureCheckEnabled = (): boolean => {
            if (++checks === 2) {
                throw new Error('adapter failure');
            }
            return false;
        };
        const bot = createTransportBot(adapter, TraceController);
        const res = createMockRes();
        let rejectResponse!: (error: Error) => void;
        const callback = jest.fn(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectResponse = reject;
                }),
        );
        await bot.webhookHandle(
            createMockReq(batchEnvelope([{ id: 'a' }, { id: 'b' }])),
            res,
            callback,
        );
        expect(callback).toHaveBeenCalledTimes(1);
        rejectResponse(new Error('callback failed'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(res.ends).toEqual(['accepted']);
        await bot.close();
    });

    it('дедлайн истёк до создания контекста: подтверждение не отправляется даже при mark now', async () => {
        jest.useFakeTimers();
        const now = Date.now();
        const context = createAckContext(now - 100, now);
        let acked = false;
        void context.promise.then(() => {
            acked = true;
        });
        context.mark({ when: 'now' });
        await Promise.resolve();
        // Успешное подтверждение ради таймера не отправляется — оно гонится
        // с уже принятым платформой решением о повторе
        expect(acked).toBe(false);
        expect(context.blocked()).toBe(true);
        context.dispose();
    });

    it('WebhookClientSignal: close до конца ответа абортит, после конца — нет', () => {
        const res = new EventEmitter() as EventEmitter & {
            destroyed: boolean;
            writableEnded: boolean;
        };
        res.destroyed = false;
        res.writableEnded = false;
        const signal = new WebhookClientSignal(res as never);
        expect(signal.signal.aborted).toBe(false);
        res.emit('close');
        expect(signal.signal.aborted).toBe(true);
    });

    it('WebhookClientSignal: res уже уничтожен при создании — сигнал сразу aborted', () => {
        const res = new EventEmitter() as EventEmitter & {
            destroyed: boolean;
            writableEnded: boolean;
        };
        res.destroyed = true;
        res.writableEnded = false;
        const signal = new WebhookClientSignal(res as never);
        expect(signal.signal.aborted).toBe(true);
    });

    it('WebhookClientSignal: close после отправки ответа не абортит', () => {
        const res = new EventEmitter() as EventEmitter & {
            destroyed: boolean;
            writableEnded: boolean;
        };
        res.destroyed = false;
        res.writableEnded = true;
        const signal = new WebhookClientSignal(res as never);
        res.emit('close');
        expect(signal.signal.aborted).toBe(false);
    });

    it('WebhookClientSignal: dispose снимает подписку на close', () => {
        const res = new EventEmitter() as EventEmitter & {
            destroyed: boolean;
            writableEnded: boolean;
        };
        res.destroyed = false;
        res.writableEnded = false;
        const signal = new WebhookClientSignal(res as never);
        signal.dispose();
        res.emit('close');
        expect(signal.signal.aborted).toBe(false);
    });
    it('задержка event loop за дедлайн запрещает ранний ack', async () => {
        jest.useFakeTimers();
        const receipt = Date.now();
        const context = createAckContext(receipt + 1000, receipt);
        let acked = false;
        void context.promise.then(() => {
            acked = true;
        });
        context.mark({ when: 'deadline' });
        jest.setSystemTime(receipt + 1001);
        await jest.advanceTimersByTimeAsync(750);
        expect(acked).toBe(false);
        expect(context.blocked()).toBe(true);
        context.dispose();
    });
});
