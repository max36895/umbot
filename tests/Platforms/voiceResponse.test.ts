/**
 * Ответ голосовых адаптеров: без звука и карточки `getContent` возвращает готовый
 * объект сразу, с ними — промис; лимит state проверяется оценкой размера без
 * сериализации, а точный размер считается только там, где оценка не решила исход.
 */
import { AppContext } from '../../src/core/AppContext';
import { BotController } from '../../src/controller/BotController';
import { AlisaAdapter, MarusiaAdapter } from '../../src/plugins';
import { stateWithinLimit } from '../../src/plugins/platforms/Base/stateSize';

type TPlatform = 'alisa' | 'marusia';

type TVoiceAdapter = AlisaAdapter | MarusiaAdapter;

const platforms: readonly (readonly [string, TPlatform])[] = [
    ['Алисы', 'alisa'],
    ['Маруси', 'marusia'],
];

/** Лимит state API платформы, байт. */
const STATE_LIMIT: Record<TPlatform, number> = { alisa: 1024, marusia: 3584 };

class TestController extends BotController {
    action(): void {
        return;
    }
}

function createContext(): AppContext {
    const context = new AppContext();
    context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    return context;
}

function createAdapter(platform: TPlatform, context = createContext()): TVoiceAdapter {
    const adapter = platform === 'alisa' ? new AlisaAdapter() : new MarusiaAdapter();
    adapter.init(context);
    return adapter;
}

function createController(context: AppContext, text = 'Ответ'): TestController {
    const controller = new TestController(context);
    controller.text = text;
    controller.tts = text;
    return controller;
}

/** Звук обрабатывается асинхронно и меняет tts уже после вызова getContent. */
function createSoundAdapter(platform: TPlatform): TVoiceAdapter {
    const context = createContext();
    const sound = (controller: BotController): Promise<void> =>
        Promise.resolve().then(() => {
            controller.tts = 'Голос после обработки';
        });
    class SoundAlisa extends AlisaAdapter {
        protected _initTTS(controller: BotController): Promise<void> {
            return sound(controller);
        }
    }
    class SoundMarusia extends MarusiaAdapter {
        protected _initTTS(controller: BotController): Promise<void> {
            return sound(controller);
        }
    }
    const adapter = platform === 'alisa' ? new SoundAlisa() : new SoundMarusia();
    adapter.init(context);
    return adapter;
}

/** Ответ собирается асинхронно — как с карточкой, для которой загружается картинка. */
function createSlowAdapter(platform: TPlatform): TVoiceAdapter {
    const context = createContext();
    class SlowAlisa extends AlisaAdapter {
        protected _getResponse(
            controller: BotController,
        ): Promise<Awaited<ReturnType<AlisaAdapter['_getResponse']>>> {
            return Promise.resolve(super._getResponse(controller));
        }
    }
    class SlowMarusia extends MarusiaAdapter {
        protected _getResponse(
            controller: BotController,
        ): Promise<Awaited<ReturnType<MarusiaAdapter['_getResponse']>>> {
            return Promise.resolve(super._getResponse(controller));
        }
    }
    const adapter = platform === 'alisa' ? new SlowAlisa() : new SlowMarusia();
    adapter.init(context);
    return adapter;
}

/** Ответ без ожидания: промис здесь означал бы, что адаптер ждёт то, чего ждать не нужно. */
function syncContent(
    adapter: TVoiceAdapter,
    controller: BotController,
    stateData?: Record<string, unknown>,
): Record<string, unknown> {
    const content = adapter.getContent(controller, stateData);
    if (content instanceof Promise) {
        throw new Error('getContent вернул промис, хотя ждать нечего');
    }
    return content as unknown as Record<string, unknown>;
}

afterEach(() => {
    jest.restoreAllMocks();
});

/** Детерминированный генератор случайных чисел: воспроизводимо и без зависимостей. */
function createRandom(seed: number): () => number {
    let state = seed;
    return (): number => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

describe('Оценка размера state без сериализации', () => {
    /**
     * Произвольное значение JSON: строки из `chars`, числа любыми 64 битами,
     * логические значения, null, объекты и массивы до пяти элементов.
     */
    function jsonValue(rnd: () => number, chars: readonly string[], depth: number): unknown {
        const string = (): string => {
            let result = '';
            for (let i = Math.floor(rnd() * 8); i > 0; i--) {
                result += chars[Math.floor(rnd() * chars.length)] as string;
            }
            return result;
        };
        const r = rnd();
        if (r < 0.4 || depth >= 4) {
            return string();
        }
        if (r < 0.55) {
            // Произвольные 64 бита: попадаются NaN, бесконечности и субнормальные числа.
            const buffer = new DataView(new ArrayBuffer(8));
            for (let i = 0; i < 8; i++) {
                buffer.setUint8(i, Math.floor(rnd() * 256));
            }
            return buffer.getFloat64(0);
        }
        if (r < 0.62) {
            return rnd() < 0.5;
        }
        if (r < 0.66) {
            return null;
        }
        const count = Math.floor(rnd() * 5);
        if (r < 0.85) {
            const object: Record<string, unknown> = {};
            for (let i = count; i > 0; i--) {
                object[string()] = jsonValue(rnd, chars, depth + 1);
            }
            if (rnd() < 0.2) {
                object.undefined = undefined;
            }
            return object;
        }
        const array: unknown[] = [];
        for (let i = count; i > 0; i--) {
            array.push(jsonValue(rnd, chars, depth + 1));
        }
        if (rnd() < 0.2) {
            array[2] = undefined;
        }
        return array;
    }

    it('не ниже точного размера JSON: лимит на байт меньше точного не пропускает state', () => {
        const rnd = createRandom(20261220);
        // Кавычка, слеш, управляющие символы, суррогаты и многобайтовые символы.
        const chars = [
            'a',
            'Z',
            '0',
            ' ',
            '"',
            '\\',
            '\n',
            '\u0000',
            'ю',
            '😀',
            '\ud83d',
            '\u2028',
            '_',
            '-',
        ];
        for (let k = 0; k < 5000; k++) {
            const candidate = jsonValue(rnd, chars, 0);
            const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
            // Оценка сверху: раз она пропускает state, тот помещается в лимит.
            expect(stateWithinLimit(candidate as object, bytes - 1)).toBe(false);
        }
    });

    it('обычное state получает конечную оценку, завышенную не более чем в 32 раза', () => {
        const rnd = createRandom(20261221);
        const chars = ['a', 'Z', '0', ' ', '-', '_'];
        for (let k = 0; k < 5000; k++) {
            const candidate = jsonValue(rnd, chars, 0);
            const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
            // Бесконечная оценка (значение «не понял») отправила бы на сериализацию всё подряд.
            expect(stateWithinLimit(candidate as object, bytes * 32 + 64)).toBe(true);
        }
    });
});

describe('Лимит state в ответе', () => {
    it.each(platforms)('%s: обычное state отправляется без сериализации', (_name, platform) => {
        const adapter = createAdapter(platform);
        const controller = createController(createContext());
        controller.platformOptions.stateName = 'session_state';
        const state = { oldIntentName: 'order', step: 'ask_name', counter: 3 };
        const stringify = jest.spyOn(JSON, 'stringify');

        const content = syncContent(adapter, controller, state);

        expect(content.session_state).toBe(state);
        expect(stringify).not.toHaveBeenCalled();
    });

    it.each(platforms)(
        '%s: крупное state проверяется точным размером и отправляется, пока помещается',
        (_name, platform) => {
            const adapter = createAdapter(platform);
            const controller = createController(createContext());
            controller.platformOptions.stateName = 'session_state';
            // `{"value":"…"}` — 12 байт обрамления; оценка в 6 байт на символ выше лимита.
            const state = { value: 'x'.repeat(STATE_LIMIT[platform] - 24) };
            const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8');
            const stringify = jest.spyOn(JSON, 'stringify');

            const content = syncContent(adapter, controller, state);

            expect(bytes).toBeLessThanOrEqual(STATE_LIMIT[platform]);
            expect(stateWithinLimit(state, STATE_LIMIT[platform])).toBe(false);
            expect(content.session_state).toBe(state);
            expect(stringify).toHaveBeenCalledTimes(1);
        },
    );

    it.each(platforms)(
        '%s: state сверх лимита не отправляется, ошибка — с точным размером',
        (_name, platform) => {
            const context = createContext();
            const logError = jest.spyOn(context, 'logError').mockImplementation(() => {});
            const adapter = createAdapter(platform, context);
            const controller = createController(context);
            controller.platformOptions.stateName = 'session_state';
            const state = { value: 'x'.repeat(STATE_LIMIT[platform]) };

            const content = syncContent(adapter, controller, state);

            expect(content).not.toHaveProperty('session_state');
            expect(logError).toHaveBeenCalledTimes(1);
            expect(logError).toHaveBeenCalledWith(
                expect.stringContaining(`(${STATE_LIMIT[platform] + 12} байт) превышает лимит API`),
            );
        },
    );

    it('кириллица занимает два байта на символ: точный размер отличает его от оценки', () => {
        const adapter = createAdapter('alisa');
        const fits = { text: 'я'.repeat(500) };
        const over = { text: 'я'.repeat(520) };
        // Оценка для обоих выше лимита Алисы, точный размер — только у второго.
        expect(stateWithinLimit(fits, STATE_LIMIT.alisa)).toBe(false);
        expect(Buffer.byteLength(JSON.stringify(fits), 'utf8')).toBeLessThan(STATE_LIMIT.alisa);
        expect(Buffer.byteLength(JSON.stringify(over), 'utf8')).toBeGreaterThan(STATE_LIMIT.alisa);

        const controller = createController(createContext());
        controller.platformOptions.stateName = 'session_state';
        expect(syncContent(adapter, controller, fits).session_state).toBe(fits);
        expect(syncContent(adapter, controller, over)).not.toHaveProperty('session_state');
    });

    it('экзотические значения проверяются точным размером', () => {
        const adapter = createAdapter('alisa');
        const controller = createController(createContext());
        controller.platformOptions.stateName = 'session_state';
        class Moment {
            public at: number;
            constructor(at: number) {
                this.at = at;
            }
        }
        const deep: Record<string, unknown> = {};
        let cursor = deep;
        for (let i = 0; i < 40; i++) {
            cursor.next = {};
            cursor = cursor.next as Record<string, unknown>;
        }
        const withToJson = { toJSON: (): string => 'x'.repeat(2000) };

        // Класс без toJSON сериализуется полями, Date — датой, вложенность любая: всё помещается.
        expect(
            syncContent(adapter, controller, { at: new Date(0), moment: new Moment(1), deep }),
        ).toHaveProperty('session_state');
        expect(syncContent(adapter, controller, { withToJson })).not.toHaveProperty(
            'session_state',
        );
    });

    it.each(platforms)('%s: состояние с падающим геттером не роняет ответ', (_name, platform) => {
        const context = createContext();
        const logError = jest.spyOn(context, 'logError').mockImplementation(() => {});
        const adapter = createAdapter(platform, context);
        const controller = createController(context);
        controller.platformOptions.stateName = 'session_state';
        const state = {
            get boom(): never {
                throw new Error('геттер упал');
            },
        };

        const content = syncContent(adapter, controller, state);

        expect(content).not.toHaveProperty('session_state');
        expect(content).toEqual(
            expect.objectContaining({ response: expect.objectContaining({ text: 'Ответ' }) }),
        );
        expect(logError).toHaveBeenCalledTimes(1);
    });
});

describe('Голосовой ответ без ожидания', () => {
    it.each(platforms)(
        '%s: без звука и карточки getContent возвращает готовый ответ объектом',
        (_name, platform) => {
            const adapter = createAdapter(platform);
            const controller = createController(createContext());
            controller.isScreen = true;

            const content = syncContent(adapter, controller);

            expect(content).toEqual(
                expect.objectContaining({
                    version: '1.0',
                    response: expect.objectContaining({ text: 'Ответ', tts: 'Ответ', buttons: [] }),
                }),
            );
        },
    );

    it.each(platforms)(
        '%s: с асинхронным звуком ответ — промис и собирается после обработки',
        async (_name, platform) => {
            const adapter = createSoundAdapter(platform);
            const controller = createController(createContext());

            const content = adapter.getContent(controller);

            expect(content).toBeInstanceOf(Promise);
            await expect(content).resolves.toEqual(
                expect.objectContaining({
                    response: expect.objectContaining({ tts: 'Голос после обработки' }),
                }),
            );
        },
    );

    it.each(platforms)(
        '%s: с асинхронной сборкой ответа промис дожидается и кнопки сохраняются',
        async (_name, platform) => {
            const adapter = createSlowAdapter(platform);
            const controller = createController(createContext());
            controller.isScreen = true;
            controller.buttons.addBtn('Дальше', '', 'next');

            const content = adapter.getContent(controller);

            expect(content).toBeInstanceOf(Promise);
            const ready = (await content) as { response: { text: string; buttons: unknown[] } };
            expect(ready.response.text).toBe('Ответ');
            expect(ready.response.buttons).toHaveLength(1);
        },
    );
});
