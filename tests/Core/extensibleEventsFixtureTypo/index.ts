/**
 * A9: опечатка в кастомном событии отвергается компилятором — расширение
 * реестра сохраняет строгую типизацию (кадр НЕ компилируется намеренно).
 */
import { Bot, BotController, type TEventType } from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

declare module 'umbot' {
    interface IEventTypeRegistry {
        'lab.reaction': { emoji: string };
    }
}

class LabAdapter extends BasePlatformAdapter {
    platformName = 'lab';
    supportedEvents: readonly TEventType[] = ['message', 'lab.reaction'];

    isPlatformOnQuery(query: object): boolean {
        return typeof query === 'object' && query !== null && 'lab' in query;
    }

    setQueryData(_query: object, _controller: BotController): boolean {
        return false;
    }

    getContent(controller: BotController): string {
        void controller;
        return 'ok';
    }
}

const bot = new Bot().use(new LabAdapter());
// TS2345: «lab.reactio» не объявлен в реестре.
bot.addEvent('lab.reactio', (ctx) => {
    ctx.text = 'реакция';
});
void bot;
