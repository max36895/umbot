/**
 * Контракт JSON-пути `webhookEvent`: тело строкой/Buffer/объектом, ошибки
 * разбора, circular-объект и ранний close во время принятой доставки.
 */
import { Bot, BotController } from '../../src';
import { TelegramAdapter } from '../../src/plugins';

class CountingController extends BotController {
    static calls = 0;

    action(): void {
        CountingController.calls++;
        this.text = 'ok';
        this.skipAutoReply = true;
    }
}

function update(id = 1): object {
    return {
        update_id: id,
        message: {
            message_id: id,
            from: { id: 42, first_name: 'U' },
            chat: { id: 42, type: 'private' },
            text: 'hello',
        },
    };
}

function createBot(controller: Parameters<Bot['initBotController']>[0] = CountingController): Bot {
    const bot = new Bot().use(new TelegramAdapter('test-token'));
    bot.setLogger({ error: () => {}, warn: () => {} });
    bot.setAppConfig({ isLocalStorage: true });
    bot.initBotController(controller);
    return bot;
}

beforeEach(() => {
    CountingController.calls = 0;
});

describe('webhookEvent: JSON-путь', () => {
    it('принимает строку, объект и Buffer одинаково', async () => {
        const bot = createBot();
        const first = await bot.webhookEvent(JSON.stringify(update(1)), {});
        const second = await bot.webhookEvent(update(2), {});
        const third = await bot.webhookEvent(Buffer.from(JSON.stringify(update(3))), {});
        await bot.close();

        expect([first.statusCode, second.statusCode, third.statusCode]).toEqual([200, 200, 200]);
        expect([first.body, second.body, third.body]).toEqual(['ok', 'ok', 'ok']);
        expect(CountingController.calls).toBe(3);
    });

    it('возвращает 400 для пустого, невалидного и скалярного JSON', async () => {
        const bot = createBot();
        const empty = await bot.webhookEvent(null, {});
        const invalid = await bot.webhookEvent('не json', {});
        const scalarNull = await bot.webhookEvent('null', {});
        const scalarZero = await bot.webhookEvent('0', {});
        await bot.close();

        expect(empty).toEqual({ statusCode: 400, body: 'Empty request' });
        expect(invalid).toEqual({ statusCode: 400, body: 'Invalid JSON' });
        expect(scalarNull).toEqual({ statusCode: 400, body: 'Empty request' });
        expect(scalarZero).toEqual({ statusCode: 400, body: 'Empty request' });
        expect(CountingController.calls).toBe(0);
    });

    it('с HTTP-метаданными отличает пустой POST от запроса чужим методом', async () => {
        const bot = createBot();
        const emptyPost = await bot.webhookEvent(null, {}, undefined, { method: 'POST' });
        const get = await bot.webhookEvent(null, {}, undefined, { method: 'GET' });
        await bot.close();

        expect(emptyPost).toEqual({ statusCode: 400, body: 'Invalid JSON' });
        expect(get).toEqual({ statusCode: 404, body: 'Not Found' });
        expect(CountingController.calls).toBe(0);
    });

    it('не включает фрагмент невалидного JSON в ошибку логгера', async () => {
        const bot = createBot();
        const error = jest.fn();
        bot.setLogger({ error, warn: jest.fn() });
        const result = await bot.webhookEvent('private-value', {}, undefined, { method: 'POST' });
        await bot.close();

        expect(result).toEqual({ statusCode: 400, body: 'Invalid JSON' });
        expect(error).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(error.mock.calls)).not.toContain('private-value');
    });

    it('circular-объект остаётся ошибкой 500 и не бросает синхронно', async () => {
        const bot = createBot();
        const circular: Record<string, unknown> = {};
        circular.self = circular;

        let promise: Promise<unknown> | undefined;
        expect(() => {
            promise = bot.webhookEvent(circular, {});
        }).not.toThrow();
        const result = await promise;
        await bot.close();

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
    });

    it('POST с HTTP-метаданными отклоняет объект, toJSON которого не возвращает тело', async () => {
        const bot = createBot();
        const data = { ...update(3), toJSON: (): undefined => undefined };
        const result = await bot.webhookEvent(data, {}, undefined, { method: 'POST' });
        await bot.close();

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
        expect(CountingController.calls).toBe(0);
    });

    it('исключение при чтении заголовков становится ответом 500', async () => {
        const bot = createBot();
        const headers = new Proxy(
            {},
            {
                ownKeys(): never {
                    throw new Error('headers boom');
                },
            },
        );

        let promise: Promise<unknown> | undefined;
        expect(() => {
            promise = bot.webhookEvent(JSON.stringify(update()), headers);
        }).not.toThrow();
        const result = await promise;
        await bot.close();

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
    });

    it('повтор доставки подтверждается без второго action', async () => {
        const bot = createBot();
        const body = JSON.stringify(update(10));
        const first = await bot.webhookEvent(body, {});
        const retry = await bot.webhookEvent(body, {});
        await bot.close();

        expect([first.statusCode, retry.statusCode]).toEqual([200, 200]);
        expect(CountingController.calls).toBe(1);
    });

    it.each([
        ['JSON', undefined],
        ['POST с HTTP-метаданными', { method: 'POST', url: '/webhook' }],
    ])('считает объект и текст одного JSON повторами (%s)', async (_name, options) => {
        const bot = createBot();
        const data = update(11);
        // Повторная сериализация дала бы другой ключ доставки.
        const toJSON = jest.fn().mockReturnValueOnce(data).mockReturnValue(update(12));
        const first = await bot.webhookEvent({ ...data, toJSON }, {}, undefined, options);
        const retry = await bot.webhookEvent(JSON.stringify(data), {}, undefined, options);
        await bot.close();

        expect(first.statusCode).toBe(200);
        expect(retry.statusCode).toBe(200);
        expect(CountingController.calls).toBe(1);
        expect(toJSON).toHaveBeenCalledTimes(1);
    });

    it('передаёт внешнему дедупликатору исходный объект', async () => {
        const bot = createBot();
        const accept = jest.fn().mockReturnValue(null);
        bot.setCoordination({
            deliveryDedup: {
                accept,
                acceptEvent: () => null,
                setDeliveryAck: () => {},
                finish: () => {},
            },
        });
        const body = update(12);
        const result = await bot.webhookEvent(body, {}, undefined, { method: 'POST' });
        await bot.close();

        expect(result.statusCode).toBe(200);
        expect(accept).toHaveBeenCalledTimes(1);
        expect(accept.mock.calls[0]?.[2]).toBe(body);
    });

    it('close ждёт обработку, начатую до закрытия', async () => {
        let started!: () => void;
        const actionStarted = new Promise<void>((resolve) => {
            started = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        class SlowController extends BotController {
            async action(): Promise<void> {
                started();
                await gate;
                this.text = 'ok';
                this.skipAutoReply = true;
            }
        }
        const bot = createBot(SlowController);
        const event = bot.webhookEvent(JSON.stringify(update(20)), {});
        await actionStarted;
        let closed = false;
        const closing = bot.close().then(() => {
            closed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(closed).toBe(false);
        release();
        await event;
        await closing;
        expect(closed).toBe(true);
    });

    it('close ждёт дедупликацию, начатую до закрытия', async () => {
        const bot = createBot();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        bot.setCoordination({
            deliveryDedup: {
                accept: () => gate.then(() => null),
                acceptEvent: () => null,
                setDeliveryAck: () => {},
                finish: () => {},
            },
        });
        const event = bot.webhookEvent(JSON.stringify(update(30)), {});
        let closed = false;
        const closing = bot.close().then(() => {
            closed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(closed).toBe(false);
        release();
        const result = await event;
        await closing;

        expect(result.statusCode).toBe(200);
        expect(closed).toBe(true);
    });

    it('освобождает принятую операцию после отказа внешней дедупликации', async () => {
        const bot = createBot();
        let rejectAcceptance!: (error: Error) => void;
        const pending = new Promise<null>((_resolve, reject) => {
            rejectAcceptance = reject;
        });
        bot.setCoordination({
            deliveryDedup: {
                accept: () => pending,
                acceptEvent: () => null,
                setDeliveryAck: () => {},
                finish: () => {},
            },
        });
        const event = bot.webhookEvent(update(31));
        const closing = bot.close();
        rejectAcceptance(new Error('Провайдер недоступен'));

        await expect(event).resolves.toEqual({ statusCode: 500, body: 'Internal Server Error' });
        await expect(closing).resolves.toBeUndefined();
        expect(CountingController.calls).toBe(0);
    });
});
