/**
 * Тесты предупреждения при старте вебхука без проверки подписи и отклонения
 * запросов с неверной подписью.
 *
 * Подпись поддерживают Telegram (заголовок x-telegram-bot-api-secret-token),
 * VK (поле secret в теле), MAX (заголовок x-max-bot-api-secret), Viber
 * (x-viber-content-signature, HMAC от токена) и Маруся
 * (x-marusia-signature, opt-in через marusia_verify_signature).
 * Для Алисы и SmartApp проверка идентификатора навыка или приложения
 * не заменяет проверку источника вебхука.
 */
import { createHmac } from 'node:crypto';
import { Bot, BotController } from '../../src';
import {
    AlisaAdapter,
    MarusiaAdapter,
    MaxAdapter,
    SmartAppAdapter,
    TelegramAdapter,
    ViberAdapter,
    VkAdapter,
} from '../../src/plugins';
import { createMockReq, createMockRes } from '../helpers/transportAdapters';

function createBotWithWarnings(): { bot: Bot; warnings: string[] } {
    const warnings: string[] = [];
    const bot = new Bot();
    bot.setLogger({
        log: () => {},
        error: () => {},
        warn: (msg: string) => warnings.push(msg),
    });
    return { bot, warnings };
}

async function startAndClose(bot: Bot): Promise<void> {
    const server = bot.start('localhost', 0);
    await new Promise<void>((resolve, reject) => {
        server!.once('listening', resolve);
        server!.once('error', reject);
    });
    await bot.close();
}

describe('Предупреждение о вебхуке без подписи', () => {
    it('предупреждает об Алисе и SmartApp даже при настроенном секрете Telegram и проверке ID', async () => {
        const { bot, warnings } = createBotWithWarnings();
        bot.setAppMode('strict_prod');
        bot.setAppConfig({ tokens: { telegram: { webhookSecret: 'tg-secret' } } });
        bot.use(new TelegramAdapter());
        bot.use(new AlisaAdapter(undefined, { alisa_skill_id: 'skill-id' }));
        bot.use(new SmartAppAdapter(undefined, { smartapp_application_id: 'app-id' }));

        await startAndClose(bot);

        const warning = warnings.find((msg) => msg.includes('встроенной проверки источника'));
        expect(warning).toContain('[alisa, smart_app]');
        expect(warning).toContain('Секрет одной платформы защищает только её запросы');
        expect(warnings.join('\n')).not.toContain('БЕЗ проверки подписи');
    });

    it('Маруся без marusia_verify_signature → warning; с опцией и секретом → молчание', async () => {
        const insecure = createBotWithWarnings();
        insecure.bot.use(new MarusiaAdapter());
        await startAndClose(insecure.bot);
        const warn = insecure.warnings.find((w) => w.includes('БЕЗ проверки подписи'));
        expect(warn).toBeDefined();
        expect(warn).toContain('marusia');

        // Без ключа при обязательной проверке адаптер отклоняет запросы.
        const optionWithoutSecret = createBotWithWarnings();
        optionWithoutSecret.bot.use(
            new MarusiaAdapter(undefined, { marusia_verify_signature: true }),
        );
        await startAndClose(optionWithoutSecret.bot);
        expect(optionWithoutSecret.warnings).toContainEqual(
            expect.stringContaining('запросы будут отклонены'),
        );
        expect(optionWithoutSecret.warnings.join('\n')).not.toContain('БЕЗ проверки подписи');

        const secure = createBotWithWarnings();
        secure.bot.getAppContext().setAppConfig({
            tokens: { marusia: { webhookSecret: 'marusia-webhook-secret' } },
        });
        secure.bot.use(new MarusiaAdapter(undefined, { marusia_verify_signature: true }));
        await startAndClose(secure.bot);
        expect(secure.warnings.find((w) => w.includes('БЕЗ проверки подписи'))).toBeUndefined();
    });

    it('MAX без webhookSecret → warning; с секретом → молчание', async () => {
        const insecure = createBotWithWarnings();
        insecure.bot.use(new MaxAdapter('max-token'));
        await startAndClose(insecure.bot);
        const warn = insecure.warnings.find((w) => w.includes('БЕЗ проверки подписи'));
        expect(warn).toBeDefined();
        expect(warn).toContain('max_app');

        const secure = createBotWithWarnings();
        secure.bot.use(new MaxAdapter('max-token', { secret: 'max-secret' }));
        await startAndClose(secure.bot);
        expect(secure.warnings.find((w) => w.includes('БЕЗ проверки подписи'))).toBeUndefined();
    });

    it('Viber без токена → warning; с токеном подпись активна → молчание', async () => {
        const insecure = createBotWithWarnings();
        insecure.bot.use(new ViberAdapter());
        await startAndClose(insecure.bot);
        const warn = insecure.warnings.find((w) => w.includes('БЕЗ проверки подписи'));
        expect(warn).toBeDefined();
        expect(warn).toContain('viber');

        const secure = createBotWithWarnings();
        secure.bot.use(new ViberAdapter('viber-token'));
        await startAndClose(secure.bot);
        expect(secure.warnings.find((w) => w.includes('БЕЗ проверки подписи'))).toBeUndefined();
    });
});

describe('Отклонение запроса с неверной подписью', () => {
    it('в HTTP-логе отказа не сохраняет URL запроса', async () => {
        const { bot } = createBotWithWarnings();
        const error = jest.fn();
        bot.setLogger({ log: jest.fn(), warn: jest.fn(), error });
        bot.setAppConfig({ tokens: { telegram: { webhookSecret: 'tg-secret' } } });
        bot.use(new TelegramAdapter());
        const req = createMockReq(JSON.stringify({ update_id: 1, message: { text: 'привет' } }));
        req.url = '/webhook/path-secret?access_key=query-secret';
        req.headers['x-telegram-bot-api-secret-token'] = 'wrong';
        const res = createMockRes();

        await bot.webhookHandle(req, res);

        expect(res.statusCode).toBe(401);
        expect(error).toHaveBeenCalled();
        expect(JSON.stringify(error.mock.calls)).not.toMatch(/path-secret|query-secret/);
    });

    it('Telegram: неверный x-telegram-bot-api-secret-token → 401, верный → обработка', async () => {
        const { bot } = createBotWithWarnings();
        bot.getAppContext().setAppConfig({
            tokens: { telegram: { webhookSecret: 'tg-secret' } },
        });
        bot.use(new TelegramAdapter('tg-token'));
        const handle = jest.fn();
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            handle();
            ctx.skipAutoReply = true;
        });

        const update = JSON.stringify({
            update_id: 1,
            message: {
                message_id: 1,
                from: { id: 42 },
                chat: { id: 42, type: 'private' },
                date: 1,
                text: 'привет',
            },
        });
        const rejected = await bot.webhookEvent(update, {
            'x-telegram-bot-api-secret-token': 'wrong',
        });
        expect(rejected.statusCode).toBe(401);
        expect(handle).not.toHaveBeenCalled();

        const accepted = await bot.webhookEvent(update, {
            'x-telegram-bot-api-secret-token': 'tg-secret',
        });
        expect(accepted.statusCode).toBe(200);
        expect(handle).toHaveBeenCalledTimes(1);
    });

    it('VK: неверный secret в теле → 401', async () => {
        const { bot } = createBotWithWarnings();
        bot.getAppContext().setAppConfig({
            tokens: { vk: { secret_key: 'vk-secret' } },
        });
        bot.use(new VkAdapter('vk-token'));

        const event = JSON.stringify({
            type: 'message_new',
            group_id: 1,
            secret: 'wrong',
            object: { message: { from_id: 42, text: 'привет' } },
        });
        const rejected = await bot.webhookEvent(event, {});
        expect(rejected.statusCode).toBe(401);
    });

    it('Viber: HMAC подписи x-viber-content-signature от тела → 401 при несовпадении', async () => {
        class SilentController extends BotController {
            action(): void {
                this.skipAutoReply = true;
            }
        }

        const { bot } = createBotWithWarnings();
        bot.initBotController(SilentController);
        bot.use(new ViberAdapter('viber-token'));

        const body = JSON.stringify({
            event: 'message',
            timestamp: 1,
            message_token: 1,
            sender: { id: 'u1', name: 'U', api_version: 8 },
            message: { type: 'text', text: 'привет' },
        });
        const sign = (source: string): string =>
            createHmac('sha256', 'viber-token').update(source).digest('hex');

        const rejected = await bot.webhookEvent(body, {
            'x-viber-content-signature': sign('другое тело'),
        });
        expect(rejected.statusCode).toBe(401);

        const accepted = await bot.webhookEvent(body, { 'x-viber-content-signature': sign(body) });
        expect(accepted.statusCode).toBe(200);
    });

    it.each([
        ['webhookHandle', ViberAdapter],
        ['webhookEvent', ViberAdapter],
        [
            'webhookEvent с переопределённым исходящим ID',
            class extends ViberAdapter {
                override getSentMessageId(): string {
                    return 'outbound-id';
                }
            },
        ],
    ] as const)(
        'Viber %s сохраняет точные message_token подписанных доставок',
        async (transport, Adapter) => {
            const received: [string | null, string | number | null][] = [];
            class RecordingController extends BotController {
                action(): void {
                    received.push([this.originalUserCommand, this.messageId]);
                    this.skipAutoReply = true;
                }
            }

            const { bot } = createBotWithWarnings();
            bot.initBotController(RecordingController);
            bot.use(new Adapter('viber-token'));
            const payload = (token: string, value: string): string =>
                `{"event":"message","timestamp":1,"sender":{"id":"u1"},` +
                `"message":{"type":"text","text":"${value}"},"message_token":${token}}`;
            const first = payload('4912661846655238145', 'первый');
            const second = payload('4912661846655238146', 'второй');

            try {
                for (const body of [first, second, first]) {
                    const headers = {
                        'x-viber-content-signature': createHmac('sha256', 'viber-token')
                            .update(body)
                            .digest('hex'),
                    };
                    if (transport !== 'webhookHandle') {
                        expect(
                            (await bot.webhookEvent(Buffer.from(body), headers)).statusCode,
                        ).toBe(200);
                    } else {
                        const res = createMockRes();
                        await bot.webhookHandle(createMockReq(body, { headers }), res);
                        expect(res.statusCode).toBe(200);
                    }
                }
                expect(received).toEqual([
                    ['первый', '4912661846655238145'],
                    ['второй', '4912661846655238146'],
                ]);
            } finally {
                await bot.close();
            }
        },
    );

    it.each(['viber', 'auto', 'stored'] as const)(
        'Viber run(%s) сохраняет message_token исходной JSON-строки',
        async (mode) => {
            const received: (string | number | null)[] = [];
            class RecordingController extends BotController {
                action(): void {
                    received.push(this.messageId);
                    this.skipAutoReply = true;
                }
            }

            const { bot } = createBotWithWarnings();
            bot.initBotController(RecordingController);
            bot.use(new ViberAdapter());
            try {
                for (const token of ['4912661846655238145', '4912661846655238146', '42']) {
                    const body =
                        `{"event":"message","timestamp":1,"sender":{"id":"u1"},` +
                        `"message":{"type":"text","text":"тест"},"message_token":${token}}`;
                    if (mode === 'stored') {
                        bot.setContent(body);
                        await bot.run('viber');
                    } else {
                        await bot.run(mode, body);
                    }
                }
                expect(received).toEqual(['4912661846655238145', '4912661846655238146', 42]);
            } finally {
                await bot.close();
            }
        },
    );

    it('Viber не склеивает события с небезопасным числовым token в готовом объекте', async () => {
        const action = jest.fn();
        class RecordingController extends BotController {
            action(): void {
                action(this.originalUserCommand);
                this.skipAutoReply = true;
            }
        }

        const { bot } = createBotWithWarnings();
        bot.initBotController(RecordingController);
        bot.use(new ViberAdapter('viber-token'));
        try {
            for (const text of ['первый', 'второй']) {
                const body = {
                    event: 'message',
                    timestamp: 1,
                    sender: { id: 'u1' },
                    message: { type: 'text', text },
                    message_token: Number.MAX_SAFE_INTEGER + 1,
                };
                const signature = createHmac('sha256', 'viber-token')
                    .update(JSON.stringify(body))
                    .digest('hex');
                expect(
                    (await bot.webhookEvent(body, { 'x-viber-content-signature': signature }))
                        .statusCode,
                ).toBe(200);
            }
            expect(action.mock.calls).toEqual([['первый'], ['второй']]);
        } finally {
            await bot.close();
        }
    });
    it('MAX: неверный x-max-bot-api-secret → 401', async () => {
        const { bot } = createBotWithWarnings();
        bot.use(new MaxAdapter('max-token', { secret: 'max-secret' }));

        const update = JSON.stringify({ update_type: 'message_created', timestamp: 1 });
        const rejected = await bot.webhookEvent(update, {
            'x-max-bot-api-secret': 'wrong',
        });
        expect(rejected.statusCode).toBe(401);
    });

    it('Маруся с опцией: подделка через client_id MailRu без подписи → 401, с валидной подписью → обработка', async () => {
        const { bot } = createBotWithWarnings();
        bot.getAppContext().setAppConfig({
            tokens: { marusia: { webhookSecret: 'marusia-webhook-secret' } },
        });
        bot.addCommand('start', ['привет'], (_, ctx) => {
            ctx.text = 'Салют!';
        });
        bot.use(new MarusiaAdapter(undefined, { marusia_verify_signature: true }));

        // Форма запроса из реального вектора подмены: платформа опознаётся по
        // client_id, атакующий полностью контролирует user_id и команду.
        const body = JSON.stringify({
            version: '1.0',
            meta: { client_id: 'MailRu mock client' },
            session: {
                user_id: 'victim-app-1234',
                session_id: 's1',
                message_id: 1,
                application: { application_id: 'victim-app-1234' },
            },
            request: { command: 'привет', original_utterance: 'привет', type: 'SimpleUtterance' },
        });
        const sign = (source: string): string =>
            createHmac('sha256', 'marusia-webhook-secret').update(source).digest('hex');

        const noSignature = await bot.webhookEvent(body, {});
        expect(noSignature.statusCode).toBe(401);

        const fakeSignature = await bot.webhookEvent(body, { 'x-marusia-signature': 'anything' });
        expect(fakeSignature.statusCode).toBe(401);

        const wrongSignature = await bot.webhookEvent(body, {
            'x-marusia-signature': sign('другое тело'),
        });
        expect(wrongSignature.statusCode).toBe(401);

        const accepted = await bot.webhookEvent(body, { 'x-marusia-signature': sign(body) });
        expect(accepted.statusCode).toBe(200);
        expect(JSON.stringify(accepted.body)).toContain('Салют!');
    });

    it('Маруся без опции: legacy-поведение — запросы принимаются без проверки (opt-in по умолчанию выключен)', async () => {
        const { bot } = createBotWithWarnings();
        bot.getAppContext().setAppConfig({
            tokens: { marusia: { token: 'marusia-skill-token' } },
        });
        bot.addCommand('start', ['привет'], (_, ctx) => {
            ctx.text = 'Салют!';
        });
        bot.use(new MarusiaAdapter());

        const body = JSON.stringify({
            version: '1.0',
            meta: { client_id: 'MailRu mock client' },
            session: { user_id: 'u1', session_id: 's', message_id: 1 },
            request: { command: 'привет', original_utterance: 'привет', type: 'SimpleUtterance' },
        });
        const result = await bot.webhookEvent(body, {});
        expect(result.statusCode).toBe(200);
    });
});
