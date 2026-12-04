import { AppContext, Bot, BotController, isEventType, type TEventType } from '../../src';
import {
    AlisaAdapter,
    BasePlatformAdapter,
    MarusiaAdapter,
    MaxAdapter,
    SmartAppAdapter,
    TelegramAdapter,
    ViberAdapter,
    VkAdapter,
} from '../../src/plugins';

class TestController extends BotController {
    action(_intentName: string | null): void {
        return;
    }
}

function createContext(): AppContext {
    const context = new AppContext();
    context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    return context;
}

describe('Событийный роутинг (bot.addEvent / controller.eventType)', () => {
    it('реестр событий пуст по умолчанию — конвейер не меняется', () => {
        const context = createContext();
        context.command.addCommand('ping', ['ping'], (_t, ctx) => {
            ctx.text = 'pong';
        });
        const controller = new TestController(context);
        controller.userCommand = 'ping';

        controller.run();

        // Без событий запрос идёт обычным путём и команда срабатывает.
        expect(controller.text).toBe('pong');
    });

    it('eventType по умолчанию — message', () => {
        const controller = new TestController(createContext());
        expect(controller.eventType).toBe('message');
    });

    it('clearStoreData сбрасывает eventType и match', () => {
        const controller = new TestController(createContext());
        controller.eventType = 'photo';
        controller.match = /x/.exec('x');
        controller.clearStoreData();
        expect(controller.eventType).toBe('message');
        expect(controller.match).toBeNull();
    });

    it('хендлер события вызывается до команд и перехватывает обработку', () => {
        const context = createContext();
        let actionIntent: string | null | undefined;
        class Ctrl extends TestController {
            action(intentName: string | null): void {
                actionIntent = intentName;
            }
        }
        const controller = new Ctrl(context);
        context.command.addEvent('photo', (ctx) => {
            ctx.text = 'Отличное фото!';
        });
        controller.eventType = 'photo';
        controller.userCommand = '';
        controller.run();
        expect(controller.text).toBe('Отличное фото!');
        // action вызван с именем события.
        expect(actionIntent).toBe('photo');
    });

    it('хендлер с false передаёт запрос обычному конвейеру команд', () => {
        const context = createContext();
        context.command.addCommand('ping', ['ping'], (_t, ctx) => {
            ctx.text = 'pong';
        });
        context.command.addEvent('message', () => false);
        const controller = new TestController(context);
        controller.eventType = 'message';
        controller.userCommand = 'ping';
        controller.run();
        expect(controller.text).toBe('pong');
    });

    it('skipAutoReply оставляет обработку команды на пользовательском событии', () => {
        const context = createContext();
        context.command.addCommand('ping', ['ping'], (_t, ctx) => {
            ctx.text = 'pong';
        });
        const controller = new TestController(context);
        controller.eventType = 'callback';
        controller.userCommand = 'ping';
        controller.skipAutoReply = true;

        controller.run();

        // Команда выполнилась, но автоответ подавлен.
        expect(controller.text).toBe('pong');
        expect(controller.skipAutoReply).toBe(true);
    });

    it('async-хендлер с false передаёт запрос конвейеру', async () => {
        const context = createContext();
        context.command.addCommand('ping', ['ping'], (_t, ctx) => {
            ctx.text = 'pong';
        });
        context.command.addEvent('message', async (): Promise<false> => false);
        const controller = new TestController(context);
        controller.eventType = 'message';
        controller.userCommand = 'ping';
        await controller.run();
        expect(controller.text).toBe('pong');
    });

    it('async-хендлер может задать текст ответа', async () => {
        const context = createContext();
        context.command.addEvent('callback', async () => 'кнопка нажата');
        const controller = new TestController(context);
        controller.eventType = 'callback';
        await controller.run();
        expect(controller.text).toBe('кнопка нажата');
    });

    it('хендлеры события выполняются по порядку до первого не-false', () => {
        const context = createContext();
        const calls: string[] = [];
        context.command.addEvent('sticker', () => {
            calls.push('first');
            return false;
        });
        context.command.addEvent('sticker', (ctx) => {
            calls.push('second');
            ctx.text = 'стикер!';
        });
        context.command.addEvent('sticker', () => {
            calls.push('third');
        });
        const controller = new TestController(context);
        controller.eventType = 'sticker';
        controller.run();
        expect(calls).toEqual(['first', 'second']);
        expect(controller.text).toBe('стикер!');
    });

    it('ошибка в хендлере логируется и не роняет запрос', () => {
        const context = createContext();
        context.command.addEvent('photo', () => {
            throw new Error('boom');
        });
        const controller = new TestController(context);
        controller.eventType = 'photo';
        expect(() => controller.run()).not.toThrow();
        expect(controller.text).toBe('Не удалось обработать запрос. Попробуйте ещё раз.');
    });

    it('событие без хендлеров не влияет на обычный конвейер', () => {
        const context = createContext();
        context.command.addEvent('photo', (ctx) => {
            ctx.text = 'фото';
        });
        context.command.addCommand('ping', ['ping'], (_t, ctx) => {
            ctx.text = 'pong';
        });
        const controller = new TestController(context);
        // eventType = 'message' (по умолчанию): хендлеров на message нет —
        // событийный слой молча пропускает, работает обычный конвейер.
        controller.userCommand = 'ping';
        controller.run();
        expect(controller.text).toBe('pong');
    });

    it('removeEvent и clearEvents удаляют хендлеры', () => {
        const context = createContext();
        context.command.addEvent('photo', (ctx) => {
            ctx.text = 'фото';
        });
        context.command.removeEvent('photo');
        expect(context.command.events.size).toBe(0);

        context.command.addEvent('video', (ctx) => {
            ctx.text = 'видео';
        });
        context.command.clearEvents();
        expect(context.command.events.size).toBe(0);
    });

    it('async-хендлер с false передаёт событие СЛЕДУЮЩЕМУ хендлеру, а не конвейеру', async () => {
        const context = createContext();
        const calls: string[] = [];
        context.command.addEvent('photo', async (): Promise<false> => {
            calls.push('first');
            return false;
        });
        context.command.addEvent('photo', (ctx) => {
            calls.push('second');
            ctx.text = 'второй хендлер';
        });
        const controller = new TestController(context);
        controller.eventType = 'photo';
        await controller.run();
        expect(calls).toEqual(['first', 'second']);
        expect(controller.text).toBe('второй хендлер');
    });

    it('все async-хендлеры отказались — запрос уходит в обычный конвейер', async () => {
        const context = createContext();
        context.command.addCommand('ping', ['ping'], (_t, ctx) => {
            ctx.text = 'pong';
        });
        context.command.addEvent('message', async (): Promise<false> => false);
        context.command.addEvent('message', async (): Promise<false> => false);
        const controller = new TestController(context);
        controller.eventType = 'message';
        controller.userCommand = 'ping';
        await controller.run();
        expect(controller.text).toBe('pong');
    });

    it('смешанная цепочка: async-false → sync-перехват', async () => {
        const context = createContext();
        const calls: string[] = [];
        context.command.addEvent('callback', async (): Promise<false> => {
            calls.push('async');
            return false;
        });
        context.command.addEvent('callback', (ctx) => {
            calls.push('sync');
            ctx.text = 'перехвачено';
        });
        const controller = new TestController(context);
        controller.eventType = 'callback';
        await controller.run();
        expect(calls).toEqual(['async', 'sync']);
        expect(controller.text).toBe('перехвачено');
    });

    it('hasEvents — readonly-аксессор: флаг синхронен с реестром', () => {
        const context = createContext();
        expect(context.command.hasEvents).toBe(false);
        context.command.addEvent('photo', () => false);
        expect(context.command.hasEvents).toBe(true);
        context.command.removeEvent('photo');
        expect(context.command.hasEvents).toBe(false);
    });

    it('supportedEvents объявлен всеми встроенными адаптерами и состоит из валидных событий', () => {
        const adapters: readonly (readonly string[])[] = [
            new TelegramAdapter().supportedEvents,
            new VkAdapter('t', { vk_load_user_info: false }).supportedEvents,
            new MaxAdapter('t').supportedEvents,
            new ViberAdapter('t').supportedEvents,
            new AlisaAdapter('t').supportedEvents,
            new MarusiaAdapter('t').supportedEvents,
            new SmartAppAdapter().supportedEvents,
        ];
        for (const events of adapters) {
            expect(Array.isArray(events)).toBe(true);
            expect(events.length).toBeGreaterThan(0);
            for (const event of events) {
                expect(isEventType(event)).toBe(true);
            }
            // Каждая платформа поддерживает базовое событие message.
            expect(events).toContain('message');
        }
        // Telegram дополнительно поддерживает медиа и callback/inline.
        expect(new TelegramAdapter().supportedEvents).toContain('photo');
        expect(new TelegramAdapter().supportedEvents).toContain('inline');
        expect(new VkAdapter('t', { vk_load_user_info: false }).supportedEvents).toContain(
            'callback',
        );
    });

    it('BasePlatform по умолчанию объявляет только message — кастомная платформа расширяет сама', () => {
        class MinimalPlatform extends BasePlatformAdapter {
            platformName = 'minimal_platform';

            isPlatformOnQuery(): boolean {
                return false;
            }
            setQueryData(): boolean {
                return true;
            }
            getContent(): string {
                return 'ok';
            }
        }
        expect(new MinimalPlatform().supportedEvents).toEqual(['message']);

        class CustomPlatform extends MinimalPlatform {
            platformName = 'custom_platform';
            supportedEvents: readonly TEventType[] = ['message', 'photo'];
        }
        expect(new CustomPlatform().supportedEvents).toEqual(['message', 'photo']);
    });
});

describe('Bot.addEvent: валидация по supportedEvents подключённых адаптеров', () => {
    class SilentController extends BotController {
        action(): void {
            return;
        }
    }

    function makeBot(): { bot: Bot; warns: string[] } {
        const warns: string[] = [];
        const bot = new Bot();
        bot.initBotController(SilentController);
        bot.setLogger({
            log: () => {},
            error: () => {},
            warn: (msg: string) => warns.push(msg),
        });
        return { bot, warns };
    }

    it('молчит, когда подключённый адаптер поддерживает событие', () => {
        const { bot, warns } = makeBot();
        bot.use(new TelegramAdapter('t'));
        bot.addEvent('photo', (ctx) => {
            ctx.text = 'фото';
        });
        expect(warns).toEqual([]);
        expect(bot.getAppContext().command.events.size).toBe(1);
    });

    it('предупреждает о событии, которого нет ни у одного адаптера', () => {
        const { bot, warns } = makeBot();
        bot.use(new AlisaAdapter('t'));
        bot.addEvent('photo', (ctx) => {
            ctx.text = 'фото';
        });
        // Хендлер всё равно зарегистрирован: после подключения Telegram он заработает.
        expect(bot.getAppContext().command.events.size).toBe(1);
        expect(warns.length).toBe(1);
        expect(warns[0]).toContain('ни один подключённый адаптер');
    });

    it('предупреждает об опечатке в имени события', () => {
        const { bot, warns } = makeBot();
        bot.use(new TelegramAdapter('t'));
        bot.addEvent('fotos' as never, (ctx) => {
            ctx.text = 'фото';
        });
        expect(warns.length).toBe(1);
        // Опечатка не из стандартного перечня и не объявлена адаптером.
        expect(warns[0]).toContain('не из стандартного перечня');
    });

    it('кастомная платформа с собственным supportedEvents закрывает валидацию', () => {
        class CustomPlatform extends BasePlatformAdapter {
            platformName = 'custom_platform';
            supportedEvents: readonly TEventType[] = ['message', 'sticker'];

            isPlatformOnQuery(): boolean {
                return false;
            }
            setQueryData(): boolean {
                return true;
            }
            getContent(): string {
                return 'ok';
            }
        }
        const { bot, warns } = makeBot();
        bot.use(new CustomPlatform());
        bot.addEvent('sticker', (ctx) => {
            ctx.text = 'стикер';
        });
        expect(warns).toEqual([]);
    });
});

describe('Событие start по ссылке-приглашению (Telegram)', () => {
    function makeBot(): { bot: Bot; sent: string[] } {
        const bot = new Bot();
        bot.initBotController(TestController);
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.use(new TelegramAdapter('1:t'));
        const sent: string[] = [];
        bot.getAppContext().httpClient = async (_url, options): Promise<Response> => {
            sent.push(String(options?.body ?? ''));
            return Response.json({ ok: true, result: { message_id: 1 } });
        };
        return { bot, sent };
    }

    const update = (text: string): string =>
        JSON.stringify({
            update_id: 1,
            message: {
                message_id: 1,
                from: { id: 42, is_bot: false, first_name: 'U' },
                chat: { id: 42, type: 'private' },
                text,
            },
        });

    it('обработчик start получает параметр ссылки', async () => {
        const { bot, sent } = makeBot();
        bot.addEvent('start', (ctx) => {
            ctx.text = `Комната ${String(ctx.payload)}`;
        });
        await bot.run('telegram', update('/start K7M2QX'));
        expect(sent.some((body) => body.includes('Комната K7M2QX'))).toBe(true);
        await bot.close();
    });

    it('обработчик start вернул false — срабатывает команда по тексту /start', async () => {
        const { bot, sent } = makeBot();
        bot.addEvent('start', () => false);
        bot.addCommand('start_cmd', ['/start'], (_t, ctx) => {
            ctx.text = 'Команда /start';
        });
        await bot.run('telegram', update('/start K7M2QX'));
        expect(sent.some((body) => body.includes('Команда /start'))).toBe(true);
        await bot.close();
    });
});
