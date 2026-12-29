/**
 * Классификация платформ голосовая/чат: единый источник — поле экземпляра
 * `isVoice`. Наборы botPlatforms/voicePlatforms и ядро читают поле, а не
 * статический legacy-метод `isVoice()`.
 */
import { AppContext, BaseBotController, Bot, BotController } from '../../src';
import { BasePlatformAdapter, adapters, botPlatforms, voicePlatforms } from '../../src/plugins';

interface IFieldQuery {
    userId: string;
    text: string;
}

/** Чат-адаптер, задавший только поле isVoice: static isVoice() от BasePlatform — true. */
class FieldOnlyAdapter extends BasePlatformAdapter<IFieldQuery> {
    platformName = 'field_only';
    isVoice = false;

    isPlatformOnQuery(query: IFieldQuery): boolean {
        return typeof query?.userId === 'string';
    }

    setQueryData(query: IFieldQuery, controller: BotController): boolean {
        controller.userId = query.userId;
        controller.originalUserCommand = query.text;
        controller.userCommand = query.text.toLowerCase();
        controller.messageId = 1;
        return true;
    }

    getContent(controller: BotController): { text: string; tts: string | null } {
        return { text: controller.text, tts: controller.tts };
    }
}

function createContext(): AppContext {
    const context = new AppContext();
    context.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    return context;
}

describe('isVoice: классификация платформ по полю экземпляра', () => {
    const originalAdapters = adapters.slice();

    afterEach(() => {
        adapters.splice(0, adapters.length, ...originalAdapters);
    });

    it('botPlatforms подключает чат-платформы, voicePlatforms — голосовые', () => {
        const chatContext = createContext();
        botPlatforms(chatContext);
        for (const name of ['max_app', 'telegram', 'viber', 'vk']) {
            expect(chatContext.platforms[name]).toBeDefined();
        }
        for (const name of ['alisa', 'marusia', 'smart_app']) {
            expect(chatContext.platforms[name]).toBeUndefined();
        }

        const voiceContext = createContext();
        voicePlatforms(voiceContext);
        for (const name of ['alisa', 'marusia', 'smart_app']) {
            expect(voiceContext.platforms[name]).toBeDefined();
        }
        for (const name of ['max_app', 'telegram', 'viber', 'vk']) {
            expect(voiceContext.platforms[name]).toBeUndefined();
        }
    });

    it('адаптер с isVoice = false только полем попадает в botPlatforms, а не в voicePlatforms', () => {
        // Статический метод унаследован от BasePlatformAdapter и возвращает true:
        // пресеты не должны на него опираться.
        expect(FieldOnlyAdapter.isVoice()).toBe(true);
        (adapters as unknown as Array<{ adapter: new () => BasePlatformAdapter }>).push({
            adapter: FieldOnlyAdapter,
        });

        const chatContext = createContext();
        botPlatforms(chatContext);
        expect(chatContext.platforms.field_only).toBeInstanceOf(FieldOnlyAdapter);

        const voiceContext = createContext();
        voicePlatforms(voiceContext);
        expect(voiceContext.platforms.field_only).toBeUndefined();
    });

    it('ядро не подставляет tts для адаптера с isVoice = false, заданным только полем', async () => {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        bot.use(new FieldOnlyAdapter());
        bot.initBotController(BaseBotController);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Привет!';
        });
        try {
            const result = await bot.run(
                'field_only',
                JSON.stringify({ userId: '42', text: 'привет' }),
            );
            expect(result).toEqual({ text: 'Привет!', tts: null });
        } finally {
            await bot.close();
        }
    });
});
