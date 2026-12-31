/**
 * Реплей ответа при пользовательском responseCb: колбэк применяется один раз
 * к снимку «до отправки», поэтому повтор отдаёт те же байты. Тело с типом
 * (Buffer, Date) JSON-копией не воспроизводится: повтор обрабатывается заново,
 * а не получает JSON-копию вместо исходного тела.
 */
import { BotController } from '../../src';
import type { TBotResponseCb } from '../../src';
import { BasePlatformAdapter } from '../../src/plugins';
import type { TContent } from '../../src/plugins';
import {
    ackUpdate,
    createMockReq,
    createMockRes,
    createTransportBot,
} from '../helpers/transportAdapters';

class QuietController extends BotController {
    action(): void {
        this.skipAutoReply = true;
    }
}

/** Адаптер с настраиваемым телом ответа: content-платформа без доставки наружу. */
class BodyAdapter extends BasePlatformAdapter {
    platformName = 'bodytest';
    body: TContent = 'ok';
    getContentCalls = 0;

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'update_id' in query;
    }

    getDeliveryId(query: unknown): string | null {
        return String((query as { update_id?: number }).update_id);
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const update = query as { update_id?: number; message?: { text?: string } };
        controller.userId = '42';
        controller.userCommand = String(update.update_id ?? '');
        controller.text = update.message?.text ?? '';
        return true;
    }

    getContent(): TContent {
        this.getContentCalls += 1;
        return this.body;
    }
}

async function createLab(body: TContent): Promise<{
    bot: ReturnType<typeof createTransportBot>;
    adapter: BodyAdapter;
    post: (cb?: TBotResponseCb) => Promise<ReturnType<typeof createMockRes>>;
}> {
    const adapter = new BodyAdapter();
    adapter.body = body;
    const bot = createTransportBot(adapter, QuietController);
    return {
        bot,
        adapter,
        post: async (cb?: TBotResponseCb): Promise<ReturnType<typeof createMockRes>> => {
            const res = createMockRes();
            await bot.webhookHandle(createMockReq(ackUpdate(7)), res, cb);
            return res;
        },
    };
}

describe('реплей ответа: снимок до responseCb и тело с типом', () => {
    it('обёртка тела объектом применяется один раз: повтор — те же байты', async () => {
        const { bot, post } = await createLab('ok');
        const cb: TBotResponseCb = (_req, res, state) => {
            state.body = { wrapped: state.body };
            state.defaultSend(res, state);
        };
        try {
            const first = await post(cb);
            const again = await post(cb);
            expect(String(first.ends[0])).toBe(JSON.stringify({ wrapped: 'ok' }));
            expect(again.ends).toEqual(first.ends);
        } finally {
            await bot.close();
        }
    });

    it('счётчик в теле не накапливается на повторе', async () => {
        const { bot, post } = await createLab({ text: 'ответ', hits: 0 });
        const cb: TBotResponseCb = (_req, res, state) => {
            (state.body as { hits: number }).hits += 1;
            state.defaultSend(res, state);
        };
        try {
            const first = await post(cb);
            const again = await post(cb);
            expect(String(first.ends[0])).toBe(JSON.stringify({ text: 'ответ', hits: 1 }));
            expect(again.ends).toEqual(first.ends);
        } finally {
            await bot.close();
        }
    });

    it('Buffer с responseCb: повтор отдаёт те же сырые байты, а не JSON-копию', async () => {
        const raw = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x41, 0x42]);
        const { bot, post, adapter } = await createLab(raw);
        const cb: TBotResponseCb = (_req, res, state) => {
            const data = Buffer.isBuffer(state.body)
                ? state.body
                : Buffer.from(JSON.stringify(state.body));
            res.statusCode = state.statusCode;
            res.setHeader('Content-Type', 'application/octet-stream');
            res.end(data);
        };
        try {
            const first = await post(cb);
            const again = await post(cb);
            expect(Buffer.from(first.ends[0] as Buffer)).toEqual(raw);
            expect(Buffer.from(again.ends[0] as Buffer)).toEqual(raw);
            // Тело с типом не переживает JSON-снимок: повтор реально переобработан.
            expect(adapter.getContentCalls).toBe(2);
        } finally {
            await bot.close();
        }
    });

    it('экземпляр класса (Date) с responseCb: повтор вызывает метод исходного тела', async () => {
        const { bot, post, adapter } = await createLab(new Date(0));
        const cb: TBotResponseCb = (_req, res, state) => {
            const isDate =
                typeof (state.body as { toISOString?: unknown }).toISOString === 'function';
            res.statusCode = state.statusCode;
            res.end(
                isDate
                    ? (state.body as Date).toISOString()
                    : `NOT-A-DATE:${JSON.stringify(state.body)}`,
            );
        };
        try {
            const first = await post(cb);
            const again = await post(cb);
            expect(first.ends).toEqual(['1970-01-01T00:00:00.000Z']);
            expect(again.ends).toEqual(first.ends);
            expect(adapter.getContentCalls).toBe(2);
        } finally {
            await bot.close();
        }
    });

    it('строка и JSON-объект без responseCb — повтор байт-в-байт (контроль)', async () => {
        for (const body of ['ответ', { text: 'ответ', n: 1 }] as TContent[]) {
            const { bot, post } = await createLab(body);
            try {
                const first = await post();
                const again = await post();
                const expected = typeof body === 'string' ? body : JSON.stringify(body);
                expect(first.ends).toEqual([expected]);
                expect(again.ends).toEqual([expected]);
            } finally {
                await bot.close();
            }
        }
    });

    it('первая отправка и параллельный повтор получают один JSON-снимок', async () => {
        const toJSON = jest.fn().mockReturnValueOnce('ответ').mockReturnValue('другой ответ');
        const { bot, post, adapter } = await createLab({ toJSON });
        try {
            const [first, again] = await Promise.all([post(), post()]);
            expect(first.ends).toEqual(['"ответ"']);
            expect(again.ends).toEqual(first.ends);
            expect(first.headers['Content-Type']).toBe('application/json');
            expect(again.headers).toEqual(first.headers);
            expect(toJSON).toHaveBeenCalledTimes(1);
            expect(adapter.getContentCalls).toBe(1);
        } finally {
            await bot.close();
        }
    });

    it('серверлесс-повтор получает независимый объект из HTTP-снимка', async () => {
        const { bot, post, adapter } = await createLab({ data: { count: 1 } });
        try {
            await post();
            const body = ackUpdate(7);
            const first = await bot.webhookEvent(body);
            expect(first.body).toEqual({ data: { count: 1 } });
            (first.body as { data: { count: number } }).data.count = 2;
            const again = await bot.webhookEvent(body);
            expect(again.body).toEqual({ data: { count: 1 } });
            expect(adapter.getContentCalls).toBe(1);
        } finally {
            await bot.close();
        }
    });

    it('после ошибки сериализации штатного HTTP-ответа повтор обрабатывается заново', async () => {
        const { bot, post, adapter } = await createLab({
            toJSON(): never {
                throw new Error('тело не сериализуется');
            },
        });
        try {
            const first = await post();
            expect(first.statusCode).toBe(500);
            adapter.body = { text: 'ответ' };
            const again = await post();
            expect(again.statusCode).toBe(200);
            expect(again.ends).toEqual(['{"text":"ответ"}']);
            expect(adapter.getContentCalls).toBe(2);
        } finally {
            await bot.close();
        }
    });

    it('тело с бросающим toJSON: ответ всё равно уходит, повтор обрабатывается заново', async () => {
        const body: Record<string, unknown> = { text: 'ответ' };
        Object.defineProperty(body, 'toJSON', {
            enumerable: true,
            get(): never {
                throw new Error('toJSON недоступен');
            },
        });
        const { bot, post, adapter } = await createLab(body as TContent);
        // Статус в теле: без обработки ошибки снимка тест увидел бы 500.
        const cb: TBotResponseCb = (_req, res, state) => {
            res.statusCode = state.statusCode;
            res.end(`status:${state.statusCode}`);
        };
        try {
            const first = await post(cb);
            // Снимок не удался, но исходный ответ 200 отправлен как есть.
            expect(first.ends).toEqual(['status:200']);
            // Запись дедупликации забыта: повтор обрабатывается заново.
            const again = await post(cb);
            expect(again.ends).toEqual(first.ends);
            expect(adapter.getContentCalls).toBe(2);
        } finally {
            await bot.close();
        }
    });
});
