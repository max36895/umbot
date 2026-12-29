/**
 * расширяемые события — событие стороннего адаптера (объявленное в его
 * supportedEvents) регистрируется без ложных предупреждений, стандартный
 * перечень стабилен, неизвестное имя предупреждает. Типовое расширение через
 * декларацию модуля проверяется компилятором в tests/Core/extensibleEventsFixture.
 */
import { resolve } from 'node:path';
import { ALL_EVENT_TYPES, BaseBotController, Bot, BotController, isEventType } from '../../src';
import type { TEventType } from '../../src';
import { BasePlatformAdapter } from '../../src/plugins';
import { expectProjectToTypeCheck } from '../helpers/typecheck';

/** Кастомное событие стороннего адаптера: вне стандартного реестра регистрируется намеренно. */
const LAB_EVENT = 'lab.reaction' as TEventType;
/** Опечатка в имени события — тоже намеренно. */
const LAB_EVENT_TYPO = 'photo.reactio' as TEventType;

/** Порядок стандартных событий — контракт валидации (дифт роняет тест). */
const STANDARD_EVENT_NAMES = [
    'message',
    'photo',
    'voice',
    'video',
    'document',
    'location',
    'contact',
    'sticker',
    'callback',
    'inline',
    'message_edited',
    'channel_post',
    'start',
    'subscribed',
    'unsubscribed',
    'auth',
    'rating',
];

/** Адаптер, выставляющий кастомное событие «lab.reaction» по payload-метке. */
class LabAdapter extends BasePlatformAdapter {
    platformName = 'lab';
    supportedEvents: readonly TEventType[] = ['message', LAB_EVENT];

    isPlatformOnQuery(query: object): boolean {
        return typeof query === 'object' && query !== null && 'lab' in query;
    }

    setQueryData(query: object, controller: BotController): boolean {
        const source = query as { lab?: { kind?: string } };
        if (!source.lab) {
            return false;
        }
        controller.userId = 'lab-user';
        controller.eventType = source.lab.kind === 'reaction' ? LAB_EVENT : 'message';
        controller.userCommand = 'реакция';
        return true;
    }

    getContent(controller: BotController): string {
        void controller;
        return 'ok';
    }
}

/** Бот с адаптером и перехваченными предупреждениями. */
function makeLabBot(): { bot: Bot; warns: () => string[] } {
    const warn = jest.fn();
    const bot = new Bot();
    bot.setLogger({ error: jest.fn(), warn });
    bot.use(new LabAdapter());
    return { bot, warns: (): string[] => warn.mock.calls.map((call) => String(call[0])) };
}

describe('реестр событий', () => {
    it('стандартный перечень содержит все известные события', () => {
        expect([...ALL_EVENT_TYPES].sort()).toEqual([...STANDARD_EVENT_NAMES].sort());
    });

    it('isEventType знает стандартные события и не знает кастомные', () => {
        expect(isEventType('photo')).toBe(true);
        expect(isEventType('lab.reaction')).toBe(false);
        expect(isEventType('photo.reaction')).toBe(false);
    });

    it('событие, объявленное адаптером, регистрируется без предупреждений', () => {
        const { bot, warns } = makeLabBot();
        bot.addEvent(LAB_EVENT, () => undefined);
        expect(warns()).toEqual([]);
    });

    it('имя, которое не знает ни ядро, ни адаптеры, предупреждает', () => {
        const { bot, warns } = makeLabBot();
        bot.addEvent(LAB_EVENT_TYPO, () => undefined);
        expect(warns().some((text) => text.includes('не из стандартного перечня'))).toBe(true);
    });

    it('стандартное событие без поддерживающего адаптера — прежнее предупреждение', () => {
        const { bot, warns } = makeLabBot();
        bot.addEvent('sticker', () => undefined);
        expect(
            warns().some((text) => text.includes('ни один подключённый адаптер не выставляет')),
        ).toBe(true);
        expect(warns().some((text) => text.includes('не из стандартного перечня'))).toBe(false);
    });

    it('обработчик кастомного события вызывается по controller.eventType', () => {
        const { bot } = makeLabBot();
        let fired = 0;
        bot.addEvent(LAB_EVENT, () => {
            fired += 1;
            return false; // перехватываем: команды не выполняются
        });
        // Тот же контекст, что и у бота: адаптер выставляет eventType,
        // конвейер вызывает зарегистрированный обработчик.
        const controller = new BaseBotController(bot.getAppContext());
        controller.eventType = LAB_EVENT;
        controller.userCommand = 'реакция';
        controller.run();
        expect(fired).toBe(1);
    });
});

describe('типовое расширение реестра (compile fixture)', () => {
    it('декларация модуля делает кастомное событие полноценным для компилятора', () => {
        expectProjectToTypeCheck(resolve(__dirname, 'extensibleEventsFixture'));
    });

    it('опечатка в кастомном событии отвергается компилятором', () => {
        expect(() =>
            expectProjectToTypeCheck(resolve(__dirname, 'extensibleEventsFixtureTypo')),
        ).toThrow(/not assignable|TS2345/);
    });
});
