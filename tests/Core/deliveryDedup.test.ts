import type { IDelivery } from '../../src/core/utils/DeliveryDedup';
import { DeliveryDedup } from '../../src/core/utils/DeliveryDedup';
import { AckTestAdapter, ackUpdate } from '../helpers/transportAdapters';

describe('DeliveryDedup: ожидания и протокольный ack', () => {
    it('отключённые клиенты освобождают ожидания до завершения исходного handler', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const body = ackUpdate(1);
        const event: unknown = JSON.parse(body);
        const delivery = await dedup.accept(adapter, event, body);
        if (!delivery || 'duplicate' in delivery) {
            throw new Error('первая доставка не принята');
        }
        for (let i = 0; i < 100; i++) {
            const client = new AbortController();
            const waiting = dedup.accept(adapter, event, body, client.signal);
            expect(delivery.waiters?.size).toBe(1);
            client.abort();
            await expect(waiting).resolves.toEqual({ duplicate: true, respond: null });
            expect(delivery.waiters?.size).toBe(0);
        }
        dedup.finish(delivery, true);
    });

    it('повтор сохраняет тело и заголовки раннего ack без ожидания handler', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const body = ackUpdate(1);
        const event: unknown = JSON.parse(body);
        const delivery = await dedup.accept(adapter, event, body);
        if (!delivery || 'duplicate' in delivery) {
            throw new Error('первая доставка не принята');
        }
        const waiting = dedup.accept(adapter, event, body);
        dedup.setDeliveryAck(delivery, {
            when: 'now',
            body: '',
            headers: { 'Content-Type': 'text/custom' },
        });
        await expect(waiting).resolves.toEqual({
            duplicate: true,
            respond: {
                statusCode: 200,
                body: '',
                headers: { 'Content-Type': 'text/custom' },
            },
        });
        dedup.finish(delivery, true);
    });
});

describe('DeliveryDedup: TTL и вытеснение', () => {
    function eventOf(id: number): { body: string; event: unknown } {
        const body = ackUpdate(id);
        return { body, event: JSON.parse(body) as object };
    }

    it('истёкший TTL — повтор обрабатывается как первая доставка', async () => {
        jest.useFakeTimers();
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const first = eventOf(1);
        await dedup.accept(adapter, first.event, first.body);
        // Час TTL истёк: платформа может повторить доставку после долгой паузы
        jest.setSystemTime(Date.now() + 60 * 60 * 1000 + 1);
        const result = await dedup.accept(adapter, first.event, first.body);
        expect(result).not.toHaveProperty('duplicate');
    });

    it('кольцевой буфер: сверх лимита старейшая доставка вытесняется и обрабатывается заново', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const first = eventOf(1);
        const firstResult = await dedup.accept(adapter, first.event, first.body);
        expect(firstResult).not.toHaveProperty('duplicate');
        // Заполняем кольцо: старейшая запись вытесняется за O(1)
        for (let id = 2; id <= 10_002; id++) {
            const { body, event } = eventOf(id);
            await dedup.accept(adapter, event, body);
        }
        const again = await dedup.accept(adapter, first.event, first.body);
        expect(again).not.toHaveProperty('duplicate');
    });

    it('сбой исходной при трёх ожидающих: первый повтор берёт обработку, остальные ждут его', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const body = ackUpdate(1);
        const event = JSON.parse(body) as object;
        const first = (await dedup.accept(adapter, event, body)) as IDelivery;
        const waiting = [
            dedup.accept(adapter, event, body),
            dedup.accept(adapter, event, body),
            dedup.accept(adapter, event, body),
        ];
        dedup.finish(first, false);
        // Первый повтор забирает обработку себе — новая запись, не дубликат
        const takeover = (await waiting[0]) as IDelivery;
        expect(takeover).not.toHaveProperty('duplicate');
        // Остальные ожидающие ждут уже исход обработки первого повтора
        dedup.finish(takeover, true);
        await expect(waiting[1]).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'ok' },
        });
        await expect(waiting[2]).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'ok' },
        });
    });
});
