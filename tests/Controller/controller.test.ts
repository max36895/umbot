import { MyController } from './MyController';
import { AppContext, EMetric, WELCOME_INTENT_SLOTS } from '../../src';

const appContext = new AppContext();
appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });

describe('Controller', () => {
    const uController = new MyController(appContext);

    it('метрика поиска содержит имя интента без слотов', () => {
        const context = new AppContext();
        const metric = jest.fn();
        context.setLogger({ metric });
        expect(new MyController(context).testIntent('помощь')).toBe('help');
        expect(metric).toHaveBeenCalledWith(EMetric.GET_INTENT, expect.any(Number), {
            intent: 'help',
            status: true,
        });
    });

    it('MyController default intents', () => {
        expect(uController.testIntents()).toEqual(appContext.platformParams.intents);
        expect(uController.testIntent('привет') === 'welcome').toBe(true);
        expect(uController.testIntent('помощь') === 'help').toBe(true);
        expect(uController.testIntent('test') === null).toBe(true);
        expect(uController.testIntent('start') === null).toBe(true);
        expect(uController.testIntent('go') === null).toBe(true);
        expect(uController.testIntent('by') === null).toBe(true);
    });

    it('MyController null intents', () => {
        appContext.platformParams.intents = null;
        expect(uController.testIntents()).toEqual([]);
        expect(uController.testIntent('test') === null).toBe(true);
        expect(uController.testIntent('start') === null).toBe(true);
        expect(uController.testIntent('go') === null).toBe(true);
        expect(uController.testIntent('by') === null).toBe(true);
    });

    it('MyController user intents', () => {
        const intents = [
            {
                name: 'start',
                slots: ['start', 'go'],
            },
            {
                name: 'by',
                slots: ['by'],
                is_pattern: true,
            },
        ];
        appContext.platformParams.intents = intents;
        expect(uController.testIntents()).toEqual(intents);
        expect(uController.testIntent('test') === null).toBe(true);
        expect(uController.testIntent('start') === 'start').toBe(true);
        expect(uController.testIntent('go') === 'start').toBe(true);
        expect(uController.testIntent('by') === 'by').toBe(true);
        expect(uController.testIntent('bye') === 'by').toBe(true);
    });

    it('MyController addCommand minimum params', () => {
        appContext.platformParams.intents = [];
        appContext.command.addCommand('test', ['start'], () => {});

        uController.userCommand = 'start';
        uController.run();
        expect(uController.actionName).toEqual('test');

        appContext.command.removeCommand('test');
    });

    it('MyController addCommand cb used', () => {
        appContext.platformParams.intents = [];
        let isUsed = false;
        appContext.command.addCommand('cb', ['go'], () => {
            isUsed = true;
        });

        uController.userCommand = 'go cb used';
        uController.run();
        expect(isUsed).toBe(true);
        expect(uController.actionName).toEqual('cb');

        isUsed = false;
        appContext.command.removeCommand('cb');
        uController.userCommand = 'go cb removed command';
        uController.run();
        expect(isUsed).toBe(false);
    });

    it('MyController addCommand cb return string', () => {
        appContext.platformParams.intents = [];
        appContext.command.addCommand('text', ['text'], () => {
            return 'test';
        });

        uController.userCommand = 'text case';
        uController.run();
        expect(uController.text).toEqual('test');
        expect(uController.actionName).toEqual('text');

        appContext.command.removeCommand('text');
    });

    it('clearStoreData сбрасывает технические данные платформы и кэш NLU', () => {
        const controller = new MyController(appContext);
        controller.platformOptions.sendInInit = 'vk-confirmation-token';
        controller.platformOptions.requestData = { telegram: { callbackQueryId: '1' } };
        controller.nlu.setNlu({
            entities: [{ type: 'YANDEX.FIO', value: { first_name: 'Иван' }, tokens: {} }],
        } as never);
        // Прогреваем внутренний кэш разобранных сущностей
        expect(controller.nlu.getFio().status).toBe(true);

        controller.clearStoreData();

        // platformOptions переживал сброс, и, например, VK-подтверждение
        // возвращалось в ответ на любое следующее сообщение.
        expect(controller.platformOptions).toEqual({});
        // Кэш NLU тоже нужно чистить, иначе getFio() отдаёт сущности прошлого запроса.
        expect(controller.nlu.getFio().status).toBe(false);
    });
});

describe('Controller: быстрый путь стандартных интентов', () => {
    const make = (): { context: AppContext; controller: MyController } => {
        const context = new AppContext();
        context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        return { context, controller: new MyController(context) };
    };
    const padding = 'а'.repeat(200);

    it('длинный текст: стандартные слоты, приоритет и регистр', () => {
        const { controller } = make();
        expect(controller.testIntent(`${padding} привет ${padding}`)).toBe('welcome');
        expect(controller.testIntent(`${padding} здравст ${padding}`)).toBe('welcome');
        expect(controller.testIntent(`${padding} помощь ${padding}`)).toBe('help');
        expect(controller.testIntent(`${padding} что ты умеешь ${padding}`)).toBe('help');
        expect(controller.testIntent(`${padding} ПРИВЕТ ${padding}`)).toBeNull();
        // Приоритет интентов: welcome проверяется раньше help, даже если help выше по тексту.
        expect(controller.testIntent(`${padding} помощь привет ${padding}`)).toBe('welcome');
        expect(controller.testIntent(`${padding} ничего подходящего ${padding}`)).toBeNull();
        // Граница быстрого пути: короче минимального слота — общий путь, ровно 6 символов — быстрый.
        expect(controller.testIntent('приве')).toBeNull();
        expect(controller.testIntent('привет')).toBe('welcome');
    });

    it('снимок стандартных слотов защищает быстрый путь от изменения экспортируемого массива', () => {
        const { controller } = make();
        const original = [...WELCOME_INTENT_SLOTS];
        try {
            WELCOME_INTENT_SLOTS[0] = 'хай';
            expect(controller.testIntent(`${padding} хай`)).toBe('welcome');
            expect(controller.testIntent(`${padding} привет`)).toBeNull();
        } finally {
            WELCOME_INTENT_SLOTS.splice(0, WELCOME_INTENT_SLOTS.length, ...original);
        }
    });

    it('кастомные интенты, RegExp-слоты и is_pattern используют общий путь', () => {
        const { context, controller } = make();
        context.setPlatformParams({ welcome_text: 'Привет!' });
        expect(controller.testIntent(`${padding} привет`)).toBe('welcome');

        context.platformParams.intents = [{ name: 'welcome', slots: ['хай'] }];
        expect(controller.testIntent(`${padding} хай`)).toBe('welcome');
        expect(controller.testIntent(`${padding} привет`)).toBeNull();

        context.platformParams.intents = [
            { name: 'helpFirst', slots: ['помощь', 'что ты умеешь'] },
            { name: 'welcomeSecond', slots: ['привет', 'здравст'] },
        ];
        expect(controller.testIntent(`${padding} привет помощь`)).toBe('helpFirst');

        context.platformParams.intents = [
            { name: 'help', slots: ['помощь', 'что ты умеешь'] },
            { name: 'welcome', slots: ['привет', 'здравст'] },
        ];
        expect(controller.testIntent(`${padding} привет помощь`)).toBe('help');

        context.platformParams.intents = [
            { name: 'regexSlot', slots: [/привет/u] },
            { name: 'welcome', slots: ['привет', 'здравст'] },
        ];
        expect(controller.testIntent(`${padding} привет`)).toBe('regexSlot');

        context.platformParams.intents = [
            { name: 'pattern', slots: ['привет', 'здравст'], is_pattern: true },
        ];
        expect(controller.testIntent(`${padding} привет`)).toBe('pattern');

        context.platformParams.intents = [
            { name: 'extra', slots: ['привет', 'здравст', 'помощь'] },
        ];
        expect(controller.testIntent(`${padding} помощь`)).toBe('extra');

        context.platformParams.intents = [{ name: 'reordered', slots: ['здравст', 'привет'] }];
        expect(controller.testIntent(`${padding} привет`)).toBe('reordered');
    });
});
