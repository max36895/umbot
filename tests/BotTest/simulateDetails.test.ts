/**
 * BotTest.simulate: опция withDetails (детали ответа) и сброс состояния между
 * вызовами (паритет с интерактивным test()).
 */
import { BotController } from '../../src';
import { BotTest } from '../../src/core/BotTest';
import { TelegramAdapter, T_TELEGRAM } from '../../src/plugins';

class DetailsController extends BotController {
    constructor() {
        super();
    }

    action(): void {
        // Логика задаётся через addCommand/addStep.
    }
}

describe('BotTest.simulate: withDetails и сброс состояния', () => {
    it('withDetails возвращает текст, TTS и кнопки ответа чат-платформы', async () => {
        const bot = new BotTest(T_TELEGRAM);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        bot.use(new TelegramAdapter('test-token'));
        bot.initBotController(DetailsController);
        bot.addCommand('menu', ['меню'], (_, ctx) => {
            ctx.text = 'Выберите:';
            ctx.tts = 'Выберите';
            ctx.buttons.addBtn('Вариант A').addBtn('Вариант B');
        });

        const details = await bot.simulate('меню', { platform: 'telegram', withDetails: true });
        const next = await bot.simulate('другое', { platform: 'telegram', withDetails: true });
        expect(next.buttons).toEqual([]);
        expect(details.result).toBe('ok');
        expect(details.text).toBe('Выберите:');
        expect(details.tts).toBe('Выберите');
        expect(details.buttons.map((b) => b.title)).toEqual(['Вариант A', 'Вариант B']);
    });

    it('без withDetails результат прежний — ответ платформы', async () => {
        const bot = new BotTest(T_TELEGRAM);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        bot.use(new TelegramAdapter('test-token'));
        bot.initBotController(DetailsController);
        bot.addCommand('ping', ['пинг'], (_, ctx) => {
            ctx.text = 'понг';
        });

        expect(await bot.simulate('пинг', { platform: 'telegram' })).toBe('ok');
    });

    it('сбрасывает oldIntentName между вызовами: шаги не циклятся', async () => {
        const bot = new BotTest(T_TELEGRAM);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        bot.use(new TelegramAdapter('test-token'));
        bot.initBotController(DetailsController);
        bot.setAppConfig({ isLocalStorage: true });
        bot.addCommand('go', ['go'], (_, bc) => {
            bc.text = 'команда';
            bc.thisIntentName = 'step_two';
        });
        bot.addStep('step_two', (bc) => {
            bc.text = 'шаг-два';
            bc.thisIntentName = 'step_three';
        });
        bot.addStep('step_three', (bc) => {
            bc.text = 'шаг-три';
            bc.thisIntentName = null;
        });

        expect((await bot.simulate('go', { platform: 'telegram', withDetails: true })).text).toBe(
            'команда',
        );
        // Второй вызов: активный шаг должен подхватиться из userData, а не
        // затениться stale oldIntentName первого вызова.
        expect((await bot.simulate('go', { platform: 'telegram', withDetails: true })).text).toBe(
            'шаг-два',
        );
        expect((await bot.simulate('go', { platform: 'telegram', withDetails: true })).text).toBe(
            'шаг-три',
        );
    });
});
