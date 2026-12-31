import fs from 'node:fs';
import * as path from 'path';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const { setupWebhook } = require('../../cli/controllers/WebhookController.js') as {
    setupWebhook: (options: {
        platform: string;
        url: string;
        envPath?: string;
        fetchImpl?: jest.Mock;
    }) => Promise<{ secretCreated: boolean }>;
};

const TG_TOKEN = '123456:telegram-secret-token-value';

function jsonResponse(body: unknown, status = 200): Record<string, unknown> {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe('umbot webhook', () => {
    let dir: string;
    let envPath: string;
    // Токены и секреты из окружения машины подменили бы значения из тестового .env
    const ENV_KEYS = [
        'TELEGRAM_TOKEN',
        'MAX_TOKEN',
        'VK_TOKEN',
        'TELEGRAM_WEBHOOK_SECRET',
        'MAX_WEBHOOK_SECRET',
    ];
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        dir = createTestDir('cli-webhook');
        envPath = path.join(dir, '.env');
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
    });

    afterEach(async () => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        await removeTestDir(dir);
    });

    it('не выводит невалидный URL с секретом и управляющими символами', async () => {
        const fetchImpl = jest.fn();
        await expect(
            setupWebhook({ platform: 'max', url: 'bad\n?token=private', envPath, fetchImpl }),
        ).rejects.toThrow(/^Некорректный адрес вебхука\.$/);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(fs.existsSync(envPath)).toBe(false);
    });

    it('Telegram: генерирует секрет, регистрирует вебхук с ним и сохраняет в .env', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\n`;
        fs.writeFileSync(envPath, original);
        const fetchImpl = jest.fn().mockImplementation(() => {
            expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
            return Promise.resolve(jsonResponse({ ok: true, result: true }));
        });

        const result = await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });

        expect(result.secretCreated).toBe(true);
        const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`https://api.telegram.org/bot${TG_TOKEN}/setWebhook`);
        expect(init.signal).toBeInstanceOf(AbortSignal);
        const body = JSON.parse(String(init.body)) as { url: string; secret_token: string };
        expect(body.url).toBe('https://bot.example.com/');
        // Формат секрета Telegram: 1–256 символов A-Za-z0-9_-
        expect(body.secret_token).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
        const env = fs.readFileSync(envPath, 'utf8');
        expect(env).toContain(`TELEGRAM_TOKEN=${TG_TOKEN}`);
        expect(env).toContain(`TELEGRAM_WEBHOOK_SECRET=${body.secret_token}`);
        expect(fs.readdirSync(dir)).toEqual(['.env']);
    });

    it('берёт действующий секрет, даже если ниже есть пустая строка с тем же ключом', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\nTELEGRAM_WEBHOOK_SECRET=stable\nTELEGRAM_WEBHOOK_SECRET= # placeholder\n`;
        fs.writeFileSync(envPath, original);
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));
        const result = await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });
        expect(result.secretCreated).toBe(false);
        const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toEqual(
            expect.objectContaining({ secret_token: 'stable' }),
        );
        expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
    });

    it('заполняет последнее объявление секрета, которое читает бот', async () => {
        fs.writeFileSync(
            envPath,
            `TELEGRAM_TOKEN=${TG_TOKEN}\nTELEGRAM_WEBHOOK_SECRET=\nTELEGRAM_WEBHOOK_SECRET = ""\n`,
        );
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));
        await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });
        const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
        const { secret_token } = JSON.parse(String(init.body)) as { secret_token: string };
        expect(
            fs.readFileSync(envPath, 'utf8').endsWith(`TELEGRAM_WEBHOOK_SECRET=${secret_token}\n`),
        ).toBe(true);
    });

    it('MAX: секрет уходит в POST /subscriptions, токен — в заголовке Authorization', async () => {
        fs.writeFileSync(envPath, 'MAX_TOKEN=max-token\n');
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ success: true }));

        await setupWebhook({
            platform: 'max',
            url: 'https://bot.example.com/max',
            envPath,
            fetchImpl,
        });

        const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://platform-api2.max.ru/subscriptions');
        expect((init.headers as Record<string, string>).Authorization).toBe('max-token');
        const body = JSON.parse(String(init.body)) as { secret: string };
        // Формат секрета MAX: ^[a-zA-Z0-9_-]{5,256}$
        expect(body.secret).toMatch(/^[a-zA-Z0-9_-]{5,256}$/);
        expect(fs.readFileSync(envPath, 'utf8')).toContain(`MAX_WEBHOOK_SECRET=${body.secret}`);
    });

    it('существующий секрет переиспользуется, .env не переписывается', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\nTELEGRAM_WEBHOOK_SECRET=keep-me\n`;
        fs.writeFileSync(envPath, original);
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true }));

        const result = await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });

        expect(result.secretCreated).toBe(false);
        const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
        expect(body.secret_token).toBe('keep-me');
        expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
    });

    it('секрет из process.env при существующем .env сохраняется в .env', async () => {
        fs.writeFileSync(envPath, `TELEGRAM_TOKEN=${TG_TOKEN}\n`);
        process.env.TELEGRAM_WEBHOOK_SECRET = 'env-secret';
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));

        const result = await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });

        expect(result.secretCreated).toBe(true);
        const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
        expect(body.secret_token).toBe('env-secret');
        expect(fs.readFileSync(envPath, 'utf8')).toContain('TELEGRAM_WEBHOOK_SECRET=env-secret');
    });

    it('токен только в окружении при существующем .env — ошибка до запроса к API', async () => {
        fs.writeFileSync(envPath, '# пусто\n');
        process.env.TELEGRAM_TOKEN = TG_TOKEN;
        const fetchImpl = jest.fn();
        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow("env: 'local'");
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('.env с переводами строк CRLF сохраняет их при дописывании секрета', async () => {
        fs.writeFileSync(envPath, `# Токены\r\nTELEGRAM_TOKEN=${TG_TOKEN}\r\n`);
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true }));

        await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });

        const content = fs.readFileSync(envPath, 'utf8');
        expect(content).toMatch(
            /^# Токены\r\nTELEGRAM_TOKEN=.+\r\nTELEGRAM_WEBHOOK_SECRET=[A-Za-z0-9_-]{43}\r\n$/,
        );
    });

    it('без .env создаёт файл с токенами из окружения и секретом', async () => {
        process.env.TELEGRAM_TOKEN = TG_TOKEN;
        process.env.VK_TOKEN = 'vk-env-token';
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));

        const result = await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });

        expect(result.secretCreated).toBe(true);
        const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
        const content = fs.readFileSync(envPath, 'utf8');
        expect(content).toContain(`TELEGRAM_TOKEN=${TG_TOKEN}`);
        expect(content).toContain('VK_TOKEN=vk-env-token');
        expect(content).toContain(`TELEGRAM_WEBHOOK_SECRET=${body.secret_token}`);
    });

    it('без .env и с секретом в окружении файл не создаётся', async () => {
        process.env.TELEGRAM_TOKEN = TG_TOKEN;
        process.env.TELEGRAM_WEBHOOK_SECRET = 'env-secret';
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));

        const result = await setupWebhook({
            platform: 'telegram',
            url: 'https://bot.example.com/',
            envPath,
            fetchImpl,
        });

        expect(result.secretCreated).toBe(false);
        expect(fs.existsSync(envPath)).toBe(false);
        const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
        expect(body.secret_token).toBe('env-secret');
    });

    it('отказ платформы — ошибка, секрет в .env не пишется (иначе бот отклонял бы вебхук)', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\n`;
        fs.writeFileSync(envPath, original);
        const fetchImpl = jest
            .fn()
            .mockResolvedValue(jsonResponse({ ok: false, description: 'bad webhook' }, 400));

        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow('bad webhook');
        expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
        expect(fs.readdirSync(dir)).toEqual(['.env']);
    });

    it('не меняет настройки платформы, если каталог .env отсутствует', async () => {
        process.env.TELEGRAM_TOKEN = TG_TOKEN;
        const fetchImpl = jest.fn();
        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath: path.join(dir, 'missing', '.env'),
                fetchImpl,
            }),
        ).rejects.toThrow('ENOENT');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('при сбое записи сохраняет старый .env и не вызывает API', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\nKEEP=yes\n`;
        fs.writeFileSync(envPath, original);
        fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
        const write = fs.writeFileSync;
        const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((target, ...args) => {
            if (
                typeof target === 'number' ||
                (typeof target === 'string' && path.basename(target) === '.env')
            ) {
                throw new Error('ENOSPC');
            }
            return write(target, ...args);
        });
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));
        try {
            await expect(
                setupWebhook({
                    platform: 'telegram',
                    url: 'https://bot.example.com/',
                    envPath,
                    fetchImpl,
                }),
            ).rejects.toThrow('ENOSPC');
            expect(fetchImpl).not.toHaveBeenCalled();
            expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
            expect(fs.readdirSync(dir).sort()).toEqual(['.env', '.gitignore']);
        } finally {
            writeSpy.mockRestore();
        }
    });

    it('при сбое замены после регистрации сохраняет исходный .env', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\n`;
        fs.writeFileSync(envPath, original);
        fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
        const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
            throw new Error('file locked');
        });
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));
        try {
            await expect(
                setupWebhook({
                    platform: 'telegram',
                    url: 'https://bot.example.com/',
                    envPath,
                    fetchImpl,
                }),
            ).rejects.toThrow(
                'Telegram подтвердил регистрацию, но секрет вебхука не удалось сохранить',
            );
            expect(fetchImpl).toHaveBeenCalledTimes(1);
            expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
            expect(fs.readdirSync(dir).sort()).toEqual(['.env', '.gitignore']);
        } finally {
            renameSpy.mockRestore();
        }
    });

    it('сохраняет правки .env, сделанные во время обращения к API', async () => {
        const original = `TELEGRAM_TOKEN=${TG_TOKEN}\n`;
        fs.writeFileSync(envPath, original);
        fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
        const updated = `${original}KEEP=yes\n`;
        const fetchImpl = jest.fn().mockImplementation(() => {
            fs.writeFileSync(envPath, updated);
            return Promise.resolve(jsonResponse({ ok: true, result: true }));
        });
        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow('секрет вебхука не удалось сохранить');
        expect(fs.readFileSync(envPath, 'utf8')).toBe(updated);
        expect(fs.readdirSync(dir).sort()).toEqual(['.env', '.gitignore']);
    });

    it('токен не попадает в текст ошибки сети', async () => {
        fs.writeFileSync(envPath, `TELEGRAM_TOKEN=${TG_TOKEN}\n`);
        const fetchImpl = jest.fn().mockRejectedValue(new Error('fetch failed'));

        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining(TG_TOKEN) }),
        );
    });

    it('отклоняет http-адрес, порт не 443 у MAX, отсутствие токена и неизвестную платформу', async () => {
        fs.writeFileSync(envPath, 'MAX_TOKEN=max-token\n');
        const fetchImpl = jest.fn();

        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'http://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow('HTTPS');
        await expect(
            setupWebhook({
                platform: 'max',
                url: 'https://bot.example.com:8443/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow('443');
        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow('TELEGRAM_TOKEN');
        await expect(
            setupWebhook({ platform: 'vk', url: 'https://bot.example.com/', envPath, fetchImpl }),
        ).rejects.toThrow('VK_SECRET_KEY');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('прототипный ключ платформы не проходит как известная (own-check)', async () => {
        const fetchImpl = jest.fn();
        await expect(
            setupWebhook({
                platform: '__proto__',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow('Укажите платформу');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('токен маскируется в ошибке от отказа платформы, а не только в сетевой', async () => {
        fs.writeFileSync(envPath, `TELEGRAM_TOKEN=${TG_TOKEN}\n`);
        const fetchImpl = jest
            .fn()
            .mockResolvedValue(jsonResponse({ ok: false, description: `bad token ${TG_TOKEN}` }));

        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining(TG_TOKEN) }),
        );
    });

    it('маскирует секрет вебхука, если платформа вернула его в тексте ошибки', async () => {
        fs.writeFileSync(envPath, `TELEGRAM_TOKEN=${TG_TOKEN}\n`);
        const fetchImpl = jest.fn((_: string, init: RequestInit) => {
            const { secret_token } = JSON.parse(String(init.body)) as { secret_token: string };
            return Promise.resolve(
                jsonResponse({ ok: false, description: `rejected ${secret_token}` }, 400),
            );
        });
        await expect(
            setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            }),
        ).rejects.toThrow(/^Telegram отклонил регистрацию вебхука: rejected \*\*\*$/);
    });

    it('запись секрета в .env идёт с правами 0600 и предупреждает, если .env вне .gitignore', async () => {
        fs.writeFileSync(envPath, `TELEGRAM_TOKEN=${TG_TOKEN}\n`);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const writeSpy = jest.spyOn(fs, 'renameSync');
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ ok: true, result: true }));
        try {
            await setupWebhook({
                platform: 'telegram',
                url: 'https://bot.example.com/',
                envPath,
                fetchImpl,
            });
            // .gitignore в песочнице нет — предупреждение обязательно и до записи секрета
            expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('.gitignore'))).toBe(true);
            expect(warnSpy.mock.invocationCallOrder[0]).toBeLessThan(
                writeSpy.mock.invocationCallOrder[0]!,
            );
            // Права проверяем только на POSIX: на Windows chmod игнорируется
            if (process.platform !== 'win32') {
                const mode = fs.statSync(envPath).mode & 0o777;
                expect(mode).toBe(0o600);
            }
        } finally {
            warnSpy.mockRestore();
            writeSpy.mockRestore();
        }
    });
});
