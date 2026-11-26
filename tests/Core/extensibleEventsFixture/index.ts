/**
 * A9: сторонний пакет адаптера добавляет событие в реестр декларацией модуля —
 * без правки ядра, any и assertion. Кадр проверяет компилятором, что после
 * расширения `bot.addEvent`, `controller.eventType` и `supportedEvents`
 * типизируются кастомным именем, а стандартный переносимый union стабилен.
 */
import { Bot, BotController, type TEventType, type TStandardEventType } from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

declare module 'umbot' {
    interface IEventTypeRegistry {
        // Пользователь отреагировал на сообщение (emoji-реакция)
        'lab.reaction': { emoji: string };
    }
}

class LabAdapter extends BasePlatformAdapter {
    platformName = 'lab';
    // Кастомное имя — валидный член TEventType: без as, never и расширения типа поля.
    supportedEvents: readonly TEventType[] = ['message', 'lab.reaction'];

    isPlatformOnQuery(query: object): boolean {
        return typeof query === 'object' && query !== null && 'lab' in query;
    }

    setQueryData(query: object, controller: BotController): boolean {
        const source = query as { lab?: { kind?: string } };
        if (!source.lab) {
            return false;
        }
        controller.eventType = 'lab.reaction';
        controller.userId = 'lab-user';
        return true;
    }

    getContent(controller: BotController): string {
        void controller;
        return 'ok';
    }
}

const bot = new Bot().use(new LabAdapter());
bot.addEvent('lab.reaction', (ctx) => {
    ctx.text = 'реакция';
});
void bot;

// Стандартный переносимый union — ровно 17 событий: исчерпывающие проверки
// существующего кода сохраняют контракт.
const standardNames = [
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
] as const;

type IsExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
void standardNames;
const standardIsExact: IsExact<TStandardEventType, (typeof standardNames)[number]> = true;
// Каждый стандартный тип — член расширяемого реестра.
const standardInRegistry: TStandardEventType extends TEventType ? true : never = true;
void standardIsExact;
void standardInRegistry;
