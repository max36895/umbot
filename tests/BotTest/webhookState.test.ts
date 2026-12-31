/**
 * BotTest переиспользует один контроллер на все запросы. На webhook-путях
 * состояние очищается так же, как у обычного Bot: второй человек не продолжает
 * шаг первого и не получает его личные данные.
 */
global.fetch = jest.fn();

import { readFileSync } from 'fs';
import { join } from 'path';
import { BotController } from '../../src';
import { BotTest } from '../../src/core/BotTest';
import { FileAdapter, BasePlatformAdapter, TelegramAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

class LeakController extends BotController {
    action(): void {
        if (this.userCommand === 'start') {
            this.userData.secret = String(this.userId);
            this.thisIntentName = 'ask';
            this.text = 'как зовут?';
            return;
        }
        if (this.oldIntentName === 'ask') {
            this.userData.name = this.originalUserCommand;
            this.text = 'запомнил';
            return;
        }
        this.userData.seen = this.originalUserCommand;
        this.text = 'нет шага';
    }
}

class InspectableBotTest extends BotTest {
    controller(): BotController {
        return this._botController;
    }
}

/** Адаптер с одноразовым сбоем getContent: имитирует отказ API платформы. */
class FlakyAdapter extends BasePlatformAdapter {
    platformName = 'flaky';
    /** Следующий getContent завершается ошибкой. */
    failNext = true;

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'flakyUser' in query;
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const update = query as { flakyUser?: string; text?: string };
        controller.userId = update.flakyUser ?? '';
        controller.userCommand = update.text ?? '';
        controller.originalUserCommand = update.text ?? '';
        controller.text = update.text ?? '';
        return true;
    }

    getContent(): string {
        if (this.failNext) {
            this.failNext = false;
            throw new Error('API платформы недоступен');
        }
        return 'ok';
    }
}

/** Пишет секрет в userData и проверяет, что он не достался другому человеку. */
class SecretController extends BotController {
    action(): void {
        if (this.userCommand === 'старт') {
            this.userData.secret = String(this.userId);
            return;
        }
        this.userData.observed = String(this.userData.secret ?? 'clean');
    }
}

function update(options: {
    updateId: number;
    userId: number;
    chatId: number;
    text: string;
}): string {
    return JSON.stringify({
        update_id: options.updateId,
        message: {
            message_id: options.updateId,
            from: { id: options.userId, is_bot: false, first_name: 'U' },
            chat: {
                id: options.chatId,
                type: options.chatId === options.userId ? 'private' : 'group',
            },
            date: 1,
            text: options.text,
        },
    });
}

/** Тексты ответов пользователю: Telegram шлёт их через sendMessage. */
function answerTexts(bodies: unknown[]): string[] {
    const texts: string[] = [];
    for (const body of bodies) {
        if (typeof body !== 'string') {
            continue;
        }
        try {
            const parsed = JSON.parse(body) as { text?: unknown };
            if (typeof parsed.text === 'string') {
                texts.push(parsed.text);
            }
        } catch {
            // не JSON-ответ
        }
    }
    return texts;
}

/** Данные записи UsersData по ключу разговора (userId записи). */
function readRecord(dir: string, key: string): Record<string, unknown> | undefined {
    let content: string;
    try {
        content = readFileSync(join(dir, 'UsersData.json'), 'utf-8');
    } catch {
        return undefined;
    }
    const parsed = JSON.parse(content) as Record<
        string,
        { userId?: unknown; data?: unknown; platform?: unknown }
    >;
    for (const record of Object.values(parsed)) {
        if (String(record.userId) !== key) {
            continue;
        }
        const data = typeof record.data === 'string' ? JSON.parse(record.data) : record.data;
        return (data as Record<string, unknown> | null) ?? {};
    }
    return undefined;
}

describe('BotTest: webhook-пути очищают состояние предыдущего разговора', () => {
    let dir: string;
    let bot: InspectableBotTest;
    let sent: unknown[];

    beforeEach(() => {
        dir = createTestDir('bottestwebhook');
        sent = [];
        bot = new InspectableBotTest();
        bot.setLogger({ log: (): void => {}, error: (): void => {}, warn: (): void => {} });
        bot.setAppConfig({
            json: dir,
            error_log: dir,
            tokens: { telegram: { token: '1:x' } },
        });
        bot.use(new TelegramAdapter());
        bot.use(new FileAdapter());
        bot.initBotController(LeakController);
        bot.getAppContext().httpClient = (async (_url: string, init?: RequestInit) => {
            sent.push(init?.body ?? '');
            return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
        }) as typeof fetch;
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(dir);
    });

    it('второй человек не продолжает шаг и не получает данные первого', async () => {
        await bot.webhookEvent(
            update({ updateId: 1, userId: 1001, chatId: -100111, text: 'start' }),
            {},
        );
        // Контроллер переиспользуется, но после webhook-запроса очищен.
        expect(bot.controller().chatId).toBeNull();

        await bot.webhookEvent(
            update({ updateId: 2, userId: 2002, chatId: 2002, text: 'Аня' }),
            {},
        );
        // Первый человек продолжает свой шаг в своей группе.
        await bot.webhookEvent(
            update({ updateId: 3, userId: 1001, chatId: -100111, text: 'Аня' }),
            {},
        );
        await bot.close();

        expect(answerTexts(sent)).toEqual(['как зовут?', 'нет шага', 'запомнил']);
        // Данные группы первого человека остались у него.
        expect(readRecord(dir, '1001_-100111')?.name).toBe('Аня');
        // Запись второго человека создана его обработкой, без чужих ключей.
        const second = readRecord(dir, '2002');
        expect(second?.seen).toBe('Аня');
        expect(second?.secret).toBeUndefined();
        expect(second?.name).toBeUndefined();
    });

    it('после ошибки обработки контроллер тоже очищен: новый человек не видит чужие данные', async () => {
        bot.use(new FlakyAdapter());
        bot.initBotController(SecretController);

        // Первый человек: handler записал secret, отправка ответа упала.
        const failed = await bot.webhookEvent(
            JSON.stringify({ flakyUser: 'alice', text: 'старт' }),
            {},
        );
        expect(failed.statusCode).toBe(500);
        // Общий контроллер не сохранил данные упавшего запроса.
        expect(bot.controller().userData).toEqual({});

        // Второй (новый) человек получает пустой профиль, а не данные первого.
        await bot.webhookEvent(JSON.stringify({ flakyUser: 'bob', text: 'проверка' }), {});
        await bot.close();

        const saved = readRecord(dir, 'bob');
        expect(saved?.observed).toBe('clean');
        expect(saved?.secret).toBeUndefined();
    });
});
