/**
 * Нормализация отказов API платформ: platformErrorFromRequest() классифицирует
 * HTTP-статус и сетевые сбои в BotPlatformError, сохраняя нативную причину и
 * паузу повтора, а ошибки адаптера всплывают через Bot.sendTo/editMessage.
 */
import {
    Bot,
    BotController,
    BotPlatformError,
    BotUnsupportedError,
    platformErrorFromRequest,
} from '../../../src';
import {
    extractRetryAfterSeconds,
    parseRetryAfterHeader,
} from '../../../src/api/request/PlatformError';
import { BasePlatformAdapter } from '../../../src/plugins';

/** Собирает неуспешный IRequestSend, как его отдаёт Request.send(). */
function failedRequest(
    err: string,
    options: {
        httpStatus?: number;
        errorBody?: string;
        headers?: Readonly<Record<string, string>>;
    } = {},
): { status: false; data: null; err: string } & typeof options {
    return { status: false, data: null, err, ...options };
}

describe('platformErrorFromRequest: классификация статуса', () => {
    it('401 → auth, не повторять', () => {
        const error = platformErrorFromRequest(
            failedRequest('Неверный токен', { httpStatus: 401 }),
        );
        expect(error).toBeInstanceOf(BotPlatformError);
        expect(error.kind).toBe('auth');
        expect(error.retryable).toBe(false);
        expect(error.retryAfterMs).toBeNull();
    });

    it('403 → permission (доступ к ресурсу запрещён)', () => {
        const error = platformErrorFromRequest(
            failedRequest('Bot is not a member', { httpStatus: 403 }),
        );
        expect(error.kind).toBe('permission');
        expect(error.retryable).toBe(false);
    });

    it('429 → rate_limit с retry_after из тела Telegram', () => {
        const error = platformErrorFromRequest(
            failedRequest('Too Many Requests', {
                httpStatus: 429,
                errorBody: '{"parameters":{"retry_after":5}}',
            }),
        );
        expect(error.kind).toBe('rate_limit');
        expect(error.retryable).toBe(true);
        expect(error.retryAfterMs).toBe(5000);
    });

    it('429 → retry_after на верхнем уровне тела', () => {
        const error = platformErrorFromRequest(
            failedRequest('flood', { httpStatus: 429, errorBody: '{"retry_after":2}' }),
        );
        expect(error.retryAfterMs).toBe(2000);
    });

    it('429 без паузы в теле — retryAfterMs пуст, повторяемость сохранена', () => {
        const error = platformErrorFromRequest(
            failedRequest('flood', { httpStatus: 429, errorBody: '<html>slow down</html>' }),
        );
        expect(error.kind).toBe('rate_limit');
        expect(error.retryAfterMs).toBeNull();
        expect(error.retryable).toBe(true);
    });

    it('429 → пауза из заголовка Retry-After (Slack)', () => {
        const error = platformErrorFromRequest(
            failedRequest('ratelimited', {
                httpStatus: 429,
                errorBody: '{"ok":false,"error":"ratelimited"}',
                headers: { 'retry-after': '7' },
            }),
        );
        expect(error.kind).toBe('rate_limit');
        expect(error.retryAfterMs).toBe(7000);
    });

    it('429 → заголовок главнее тела, имя заголовка в любом регистре', () => {
        const error = platformErrorFromRequest(
            failedRequest('flood', {
                httpStatus: 429,
                errorBody: '{"parameters":{"retry_after":1}}',
                headers: { 'Retry-After': '3' },
            }),
        );
        expect(error.retryAfterMs).toBe(3000);
    });

    it('429 → пауза из HTTP-даты Retry-After', () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
        try {
            const error = platformErrorFromRequest(
                failedRequest('flood', {
                    httpStatus: 429,
                    headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' },
                }),
            );
            expect(error.retryAfterMs).toBe(5000);
        } finally {
            jest.useRealTimers();
        }
    });

    it('явный retryAfterMs из опций главнее заголовка', () => {
        const error = platformErrorFromRequest(
            failedRequest('flood', {
                httpStatus: 429,
                headers: { 'retry-after': '9' },
            }),
            { retryAfterMs: 1500 },
        );
        expect(error.retryAfterMs).toBe(1500);
    });

    it('явный retryAfterMs из опций главнее тела ответа', () => {
        const error = platformErrorFromRequest(
            failedRequest('flood', {
                httpStatus: 429,
                errorBody: '{"parameters":{"retry_after":1}}',
            }),
            { retryAfterMs: 3000 },
        );
        expect(error.retryAfterMs).toBe(3000);
    });

    it('прочие 4xx → bad_request, 5xx → server', () => {
        const badRequest = platformErrorFromRequest(
            failedRequest('chat not found', { httpStatus: 400 }),
        );
        const server = platformErrorFromRequest(failedRequest('internal', { httpStatus: 502 }));
        expect(badRequest.kind).toBe('bad_request');
        expect(badRequest.retryable).toBe(false);
        expect(server.kind).toBe('server');
        expect(server.retryable).toBe(true);
    });

    it('неизвестный статус (3xx) → unknown', () => {
        const error = platformErrorFromRequest(failedRequest('redirect', { httpStatus: 302 }));
        expect(error.kind).toBe('unknown');
        expect(error.retryable).toBe(false);
    });

    it('без httpStatus (сеть, тайм-аут) → network и повторяемо', () => {
        const error = platformErrorFromRequest(
            failedRequest('TimeoutError: The operation timed out'),
        );
        expect(error.kind).toBe('network');
        expect(error.retryable).toBe(true);
    });

    it('нативный код, платформа и метод сохраняются; причина в cause', () => {
        const result = failedRequest('Flood control', {
            httpStatus: 429,
            errorBody: '{"error_code":9,"error_msg":"Flood control"}',
        });
        const error = platformErrorFromRequest(result, {
            platform: 'vk',
            action: 'messages.send',
            nativeCode: 9,
        });
        expect(error.platform).toBe('vk');
        expect(error.action).toBe('messages.send');
        expect(error.nativeCode).toBe(9);
        expect(error.message).toContain('vk messages.send');
        expect(error.message).toContain('Flood control');
        expect(error.cause).toBe(result);
    });

    it('успешный результат — ошибка программиста, а не отказ платформы', () => {
        expect(() => platformErrorFromRequest({ status: true, data: { ok: true } })).toThrow(
            'только для status: false',
        );
    });
});

describe('extractRetryAfterSeconds', () => {
    it('читает parameters.retry_after', () => {
        expect(extractRetryAfterSeconds('{"parameters":{"retry_after":3}}')).toBe(3);
    });

    it('читает верхнеуровневый retry_after', () => {
        expect(extractRetryAfterSeconds('{"retry_after":1}')).toBe(1);
    });

    it('отсутствие тела, не-JSON и отрицательные значения дают null', () => {
        expect(extractRetryAfterSeconds(undefined)).toBeNull();
        expect(extractRetryAfterSeconds('<html></html>')).toBeNull();
        expect(extractRetryAfterSeconds('{"parameters":{"retry_after":-2}}')).toBeNull();
    });
});

describe('parseRetryAfterHeader', () => {
    it('секунды переводятся в миллисекунды', () => {
        expect(parseRetryAfterHeader('5')).toBe(5000);
        expect(parseRetryAfterHeader('0')).toBe(0);
    });

    it('HTTP-дата считается от текущего момента', () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
        try {
            expect(parseRetryAfterHeader('Thu, 01 Jan 2026 00:00:10 GMT')).toBe(10000);
            // Дата в прошлом — пауза 0, а не отрицательное число.
            expect(parseRetryAfterHeader('Wed, 31 Dec 2025 00:00:00 GMT')).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it('пустое и неразбираемое значение дают null', () => {
        expect(parseRetryAfterHeader(undefined)).toBeNull();
        expect(parseRetryAfterHeader('')).toBeNull();
        expect(parseRetryAfterHeader('soon')).toBeNull();
        // Отрицательная и бесконечная пауза — некорректны: не превращаем в вечное ожидание.
        expect(parseRetryAfterHeader('-1')).toBeNull();
        expect(parseRetryAfterHeader('Infinity')).toBeNull();
    });
});

/**
 * Минимальный mock-адаптер: getContent бросает переданную ошибку — так путь
 * отправки проверяется без сети (сценарий приёмки F17 «на двух mock адаптерах»).
 */
class FailingSendAdapter extends BasePlatformAdapter {
    public override platformName = 'fail-send';

    constructor(private readonly failure: Error) {
        super();
    }

    public isPlatformOnQuery(): boolean {
        return true;
    }

    public setQueryData(_query: unknown, controller: BotController): boolean {
        controller.userId = 'u1';
        return true;
    }

    public getContent(): string {
        throw this.failure;
    }
}

describe('BotPlatformError проходит путь отправки Bot', () => {
    it('sendTo отдаёт ошибки двух mock-адаптеров различимыми по kind', async () => {
        const rateLimited = new BotPlatformError('fail-send sendMessage: Too Many Requests', {
            kind: 'rate_limit',
            platform: 'fail-send',
            action: 'sendMessage',
            retryAfterMs: 4000,
        });
        const network = new BotPlatformError('fail-send sendMessage: ECONNRESET', {
            kind: 'network',
            platform: 'fail-send',
        });
        const bot = new Bot().use(new FailingSendAdapter(rateLimited));
        const catchSend = (): Promise<unknown> =>
            bot.sendTo({ platform: 'fail-send', userId: 'u1' }, 'Привет').catch((e: unknown) => e);

        const rateError = await catchSend();
        // Адаптеры зарегистрированы под одним именем: второй заменяет первый.
        bot.use(new FailingSendAdapter(network));
        const netError = await catchSend();

        expect(rateError).toBeInstanceOf(BotPlatformError);
        expect((rateError as BotPlatformError).kind).toBe('rate_limit');
        expect((rateError as BotPlatformError).retryAfterMs).toBe(4000);
        expect(netError).toBeInstanceOf(BotPlatformError);
        expect((netError as BotPlatformError).kind).toBe('network');
        expect((netError as BotPlatformError).retryAfterMs).toBeNull();
    });

    it('editMessage отдаёт отказ API платформы, поддерживающий capability', async () => {
        class EditAdapter extends BasePlatformAdapter {
            public override platformName = 'edit-fail';
            public override isVoice = false;

            constructor(private readonly failure: Error) {
                super();
            }

            public isPlatformOnQuery(): boolean {
                return true;
            }

            public setQueryData(_query: unknown, controller: BotController): boolean {
                controller.userId = 'u1';
                return true;
            }

            public getContent(): string {
                return 'ok';
            }

            public async editMessage(): Promise<null> {
                throw this.failure;
            }
        }
        const failure = platformErrorFromRequest(
            failedRequest('message cannot be edited', { httpStatus: 400 }),
            { platform: 'edit-fail', action: 'editMessageText' },
        );
        const bot = new Bot().use(new EditAdapter(failure));

        const error = await bot
            .editMessage({ platform: 'edit-fail', messageId: 1, chatId: 100 }, 'Обновление')
            .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BotPlatformError);
        expect((error as BotPlatformError).kind).toBe('bad_request');
        expect((error as BotPlatformError).action).toBe('editMessageText');
    });

    it('BotPlatformError — не BotUnsupportedError: capability проверяется раньше', async () => {
        const bot = new Bot();

        await expect(
            bot.editMessage({ platform: 'no-adapter', messageId: 1 }, 'Обновление'),
        ).rejects.toThrow(BotUnsupportedError);
    });
});
