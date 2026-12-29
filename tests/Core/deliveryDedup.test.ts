import type { AppContext } from '../../src/core/AppContext';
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

    it('при переполнении не подтверждает доставку и позволяет повторить её после ошибки', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const body = ackUpdate(1);
        const event: unknown = JSON.parse(body);
        const delivery = await dedup.accept(adapter, event, body);
        if (!delivery || 'duplicate' in delivery) {
            throw new Error('первая доставка не принята');
        }

        const clients = Array.from({ length: 16 }, () => new AbortController());
        const waits = clients.map(({ signal }) => dedup.accept(adapter, event, body, signal));

        const overflow = await dedup.accept(adapter, event, body);
        clients.forEach((client) => client.abort());
        await Promise.all(waits);
        dedup.finish(delivery, false);

        expect(overflow).toEqual({
            duplicate: true,
            respond: { statusCode: 503, body: 'Service Unavailable' },
        });
        const retry = await dedup.accept(adapter, event, body);
        expect(retry).toHaveProperty('key', delivery.key);
        expect(retry).not.toHaveProperty('duplicate');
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
    afterEach(() => {
        jest.useRealTimers();
    });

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

describe('DeliveryDedup: предел записей и окно дедупликации', () => {
    function eventOf(id: number): { body: string; event: unknown } {
        const body = ackUpdate(id);
        return { body, event: JSON.parse(body) as object };
    }

    /** Контекст с настраиваемым пределом: проверяется конфигурация и лог. */
    function contextWith(size?: number): { appContext: AppContext; logWarn: jest.Mock } {
        const logWarn = jest.fn();
        const appConfig = size === undefined ? {} : { deliveryDedupSize: size };
        return {
            appContext: { appConfig, logWarn } as unknown as AppContext,
            logWarn,
        };
    }

    it('повтор в пределах окна распознаётся', async () => {
        const { appContext } = contextWith(100);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const first = eventOf(1);

        const delivery = (await dedup.accept(adapter, first.event, first.body)) as IDelivery;
        dedup.finish(delivery, true);
        const again = await dedup.accept(adapter, first.event, first.body);

        expect(again).toHaveProperty('duplicate', true);
    });

    it('настроенный предел: живая запись вытесняется, повтор обрабатывается заново', async () => {
        const { appContext, logWarn } = contextWith(100);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const first = eventOf(1);
        await dedup.accept(adapter, first.event, first.body);
        for (let id = 2; id <= 100; id++) {
            const { body, event } = eventOf(id);
            await dedup.accept(adapter, event, body);
        }

        // Предел 100 записей: следующая живая доставка вытесняет первую.
        const extra = eventOf(101);
        await dedup.accept(adapter, extra.event, extra.body);
        const again = await dedup.accept(adapter, first.event, first.body);

        expect(again).not.toHaveProperty('duplicate');
        const capacityWarnings = logWarn.mock.calls.filter((call) =>
            String(call[0]).includes('кэш доставок заполнен'),
        );
        expect(capacityWarnings).toHaveLength(1);
    });

    it('о сокращении окна предупреждаем один раз за процесс', async () => {
        const { appContext, logWarn } = contextWith(100);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        for (let id = 1; id <= 100; id++) {
            const { body, event } = eventOf(id);
            await dedup.accept(adapter, event, body);
        }
        for (let id = 101; id <= 110; id++) {
            const { body, event } = eventOf(id);
            await dedup.accept(adapter, event, body);
        }

        const capacityWarnings = logWarn.mock.calls.filter((call) =>
            String(call[0]).includes('кэш доставок заполнен'),
        );
        expect(capacityWarnings).toHaveLength(1);
    });

    it('неверный предел: предупреждение и предел по умолчанию', async () => {
        const { appContext, logWarn } = contextWith(5);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const first = eventOf(1);

        const delivery = (await dedup.accept(adapter, first.event, first.body)) as IDelivery;
        dedup.finish(delivery, true);
        const again = await dedup.accept(adapter, first.event, first.body);

        expect(again).toHaveProperty('duplicate', true);
        expect(
            logWarn.mock.calls.some((call) => String(call[0]).includes('deliveryDedupSize=5')),
        ).toBe(true);
    });

    it('слишком большой предел не роняет первый вебхук: предупреждение и default', async () => {
        const { appContext, logWarn } = contextWith(10_000_000_000);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const first = eventOf(1);

        const delivery = (await dedup.accept(adapter, first.event, first.body)) as IDelivery;
        dedup.finish(delivery, true);
        const again = await dedup.accept(adapter, first.event, first.body);

        expect(again).toHaveProperty('duplicate', true);
        expect(
            logWarn.mock.calls.some(
                (call) =>
                    String(call[0]).includes('deliveryDedupSize=10000000000') &&
                    String(call[0]).includes('от 100 до 1000000'),
            ),
        ).toBe(true);
    });
});

describe('DeliveryDedup: ответы для повторов', () => {
    function eventOf(id: number): { body: string; event: unknown } {
        const body = ackUpdate(id);
        return { body, event: JSON.parse(body) as object };
    }

    /** Контекст с настраиваемым бюджетом ответов: проверяются предупреждения. */
    function contextWith(bytes?: number): { appContext: AppContext; logWarn: jest.Mock } {
        const logWarn = jest.fn();
        const appConfig = bytes === undefined ? {} : { deliveryDedupResponseBytes: bytes };
        return {
            appContext: { appConfig, logWarn } as unknown as AppContext,
            logWarn,
        };
    }

    async function accept(
        dedup: DeliveryDedup,
        adapter: AckTestAdapter,
        id: number,
    ): Promise<IDelivery> {
        const { body, event } = eventOf(id);
        const delivery = await dedup.accept(adapter, event, body);
        if (!delivery || 'duplicate' in delivery) {
            throw new Error('первая доставка не принята');
        }
        return delivery;
    }

    it('повтор получает сохранённый ответ с телом и заголовками', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const response = {
            statusCode: 201,
            body: { ok: true, n: 1 },
            headers: { 'X-Test': 'yes' },
        };

        dedup.finish(delivery, true, response);
        const again = await dedup.accept(adapter, event, body);

        expect(again).toEqual({ duplicate: true, respond: response });
    });

    it('ожидающий повтор получает ответ после finish', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const waiting = dedup.accept(adapter, event, body);

        dedup.finish(delivery, true, { statusCode: 200, body: 'content' });

        await expect(waiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'content' },
        });
    });

    it('finish без ответа сохраняет прежнее подтверждение 200 ok', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);

        dedup.finish(delivery, true);
        const again = await dedup.accept(adapter, event, body);

        expect(again).toEqual({ duplicate: true, respond: { statusCode: 200, body: 'ok' } });
    });

    it('null — ответ невоспроизводим: ожидающий повтор получает 503, следующий обрабатывается заново', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const waiting = dedup.accept(adapter, event, body);

        dedup.finish(delivery, true, null);

        await expect(waiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 503, body: 'Service Unavailable' },
        });
        const next = await dedup.accept(adapter, event, body);
        expect(next).not.toHaveProperty('duplicate');
    });

    it('снимок ответа не меняется при мутации исходного тела', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const responseBody = { value: 'first' };

        dedup.finish(delivery, true, { statusCode: 200, body: responseBody });
        responseBody.value = 'second';
        const again = await dedup.accept(adapter, event, body);

        expect(again).toMatchObject({
            duplicate: true,
            respond: { body: { value: 'first' } },
        });
    });

    it('ранний ack главнее сохранённого ответа', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);

        dedup.setDeliveryAck(delivery, { when: 'now', body: 'ack' });
        dedup.finish(delivery, true, { statusCode: 200, body: 'content' });
        const again = await dedup.accept(adapter, event, body);

        expect(again).toEqual({ duplicate: true, respond: { statusCode: 200, body: 'ack' } });
    });

    it('ответ больше предела одной записи не сохраняется и предупреждает один раз', async () => {
        const { appContext, logWarn } = contextWith();
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const waiting = dedup.accept(adapter, event, body);

        dedup.finish(delivery, true, { statusCode: 200, body: 'x'.repeat(65 * 1024) });

        await expect(waiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 503, body: 'Service Unavailable' },
        });
        const warnings = logWarn.mock.calls.filter((call) =>
            String(call[0]).includes('ответ больше'),
        );
        expect(warnings).toHaveLength(1);
    });

    it('бюджет 0 отключает содержимое, но подтверждение 200 ok работает', async () => {
        const { appContext, logWarn } = contextWith(0);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const first = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const waiting = dedup.accept(adapter, first.event, first.body);

        dedup.finish(delivery, true, { statusCode: 200, body: 'content' });

        await expect(waiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 503, body: 'Service Unavailable' },
        });
        // 0 — осознанное отключение: это не «исчерпание бюджета» и не повод советовать его увеличить.
        expect(logWarn.mock.calls.some((call) => String(call[0]).includes('бюджет ответов'))).toBe(
            false,
        );

        const second = eventOf(2);
        const okDelivery = await accept(dedup, adapter, 2);
        dedup.finish(okDelivery, true);
        const okRetry = await dedup.accept(adapter, second.event, second.body);
        expect(okRetry).toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'ok' },
        });
    });

    it('вытеснение записи освобождает бюджет для нового ответа', async () => {
        const logWarn = jest.fn();
        const appContext = {
            appConfig: { deliveryDedupSize: 100, deliveryDedupResponseBytes: 100 },
            logWarn,
        } as unknown as AppContext;
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const firstBody = 'a'.repeat(60);
        const first = await accept(dedup, adapter, 1);
        dedup.finish(first, true, { statusCode: 200, body: firstBody });

        // Второй ответ не помещается: 60 + 60 > 100.
        const second = eventOf(2);
        const secondDelivery = await accept(dedup, adapter, 2);
        const secondWaiting = dedup.accept(adapter, second.event, second.body);
        dedup.finish(secondDelivery, true, { statusCode: 200, body: 'b'.repeat(60) });
        await expect(secondWaiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 503, body: 'Service Unavailable' },
        });
        expect(logWarn.mock.calls.some((call) => String(call[0]).includes('бюджет ответов'))).toBe(
            true,
        );

        // Предел 100 записей: 100 новых доставок вытесняют первую и её 60 байт.
        for (let id = 1_000; id < 1_100; id++) {
            await accept(dedup, adapter, id);
        }
        const third = eventOf(3);
        const thirdDelivery = await accept(dedup, adapter, 3);
        dedup.finish(thirdDelivery, true, { statusCode: 200, body: 'c'.repeat(60) });
        const thirdRetry = await dedup.accept(adapter, third.event, third.body);

        expect(thirdRetry).toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'c'.repeat(60) },
        });
    });

    it('вытеснение записи во время обработки не тратит бюджет', async () => {
        const logWarn = jest.fn();
        const appContext = {
            appConfig: { deliveryDedupSize: 100, deliveryDedupResponseBytes: 60 },
            logWarn,
        } as unknown as AppContext;
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const inFlight = await accept(dedup, adapter, 1);

        // Предел 100 записей: 100 новых доставок вытесняют первую до её finish().
        for (let id = 2; id <= 101; id++) {
            await accept(dedup, adapter, id);
        }
        dedup.finish(inFlight, true, { statusCode: 200, body: 'a'.repeat(50) });

        // Вытесненная запись не должна занимать бюджет: второй ответ в 50 байт
        // помещается в 60, даже если первый finish() пришёл после вытеснения.
        const second = eventOf(5_000);
        const secondDelivery = await accept(dedup, adapter, 5_000);
        const secondWaiting = dedup.accept(adapter, second.event, second.body);
        dedup.finish(secondDelivery, true, { statusCode: 200, body: 'b'.repeat(50) });

        await expect(secondWaiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'b'.repeat(50) },
        });
        expect(logWarn.mock.calls.some((call) => String(call[0]).includes('бюджет ответов'))).toBe(
            false,
        );
    });

    it('неверный бюджет предупреждает и использует значение по умолчанию', async () => {
        const { appContext, logWarn } = contextWith(-1);
        const dedup = new DeliveryDedup(appContext);
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);

        dedup.finish(delivery, true, { statusCode: 200, body: 'content' });
        const again = await dedup.accept(adapter, event, body);

        expect(again).toEqual({
            duplicate: true,
            respond: { statusCode: 200, body: 'content' },
        });
        expect(
            logWarn.mock.calls.some((call) =>
                String(call[0]).includes('deliveryDedupResponseBytes=-1'),
            ),
        ).toBe(true);
    });

    it('несериализуемый ответ не сохраняется: ожидающий повтор получает 503', async () => {
        const dedup = new DeliveryDedup();
        const adapter = new AckTestAdapter();
        const { body, event } = eventOf(1);
        const delivery = await accept(dedup, adapter, 1);
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        const waiting = dedup.accept(adapter, event, body);

        dedup.finish(delivery, true, { statusCode: 200, body: circular });

        await expect(waiting).resolves.toEqual({
            duplicate: true,
            respond: { statusCode: 503, body: 'Service Unavailable' },
        });
        const next = await dedup.accept(adapter, event, body);
        expect(next).not.toHaveProperty('duplicate');
    });
});
