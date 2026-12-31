import { BotController, SoundConstants } from '../../src';
import { BotTest, type IBotTestOutgoingDetails } from '../../src/core/BotTest';
import {
    T_ALISA,
    T_MAX_APP,
    T_VK,
    T_VIBER,
    T_TELEGRAM,
    T_MARUSIA,
    T_SMART_APP,
    fullPlatforms,
    FileAdapter,
    MarusiaAdapter,
} from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

it('BotTest.simulate формирует кнопки и карточку Маруси на стандартном запросе', async () => {
    const bot = new BotTest(T_MARUSIA).use(new MarusiaAdapter());
    bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
    bot.addCommand('menu', ['меню'], (_text, ctx) => {
        ctx.text = 'Картинка';
        ctx.card.addImage('12345', 'Заголовок');
        ctx.buttons.addBtn('Кнопка');
    });

    try {
        const { result } = await bot.simulate('меню', { withDetails: true });
        expect(result).toMatchObject({
            response: {
                buttons: [{ title: 'Кнопка' }],
                card: { type: 'ItemsList', items: [{ image_id: 12345 }] },
            },
        });
    } finally {
        await bot.close();
    }
});

class TestBotController extends BotController {
    constructor() {
        super();
    }

    /** Допустимый вид картинки для платформы: Marusia — числовой id, SmartApp — URL. */
    private get imageValue(): string {
        return this.appType === T_SMART_APP
            ? 'https://example.com/img.jpg'
            : this.appType === T_MARUSIA
              ? '12345'
              : 'photo1_1';
    }

    action(intentName: string | null, isCommand?: boolean): void {
        if (isCommand) {
            this.userData.cool = true;
            return;
        }

        if (intentName === 'menu') {
            this.text = 'Header';
            this.card.addImage(this.imageValue, 'Заголовок');
            this.buttons.addBtn('Кнопка');
            return;
        }
        if (intentName === 'gallery') {
            this.text = 'Галерея';
            for (let i = 0; i < 5; i++) {
                this.card.addImage(this.imageValue, `Кадр ${i + 1}`);
            }
            // VK требует валидную кнопку у каждого элемента карусели (кнопка карточки).
            this.card.button.addBtn('Кнопка', 'https://example.com');
            this.buttons.addBtn('Кнопка', 'https://example.com');
            return;
        }
        if (intentName === 'image_btn') {
            this.text = 'Фото';
            this.card.addImage(this.imageValue, 'Заголовок', '', {
                title: 'Кнопка',
                url: 'https://example.com',
            });
            this.card.isOne = true;
            this.buttons.addBtn('Кнопка', null, { command: 'ok' });
            return;
        }
        this.text = 'test';
    }
}

class TestBot extends BotTest {
    constructor() {
        super(undefined, TestBotController);
    }

    public getSkillContent(query: string, count = 0): string {
        return super.getSkillContent(query, count, {}) as string;
    }

    public getText(): string {
        return this._botController.text;
    }

    /** BotTest.run() не очищает контроллер между запросами (как в консольном test()). */
    protected _clearState(): void {
        return;
    }

    public clearState(): void {
        this._botController?.clearStoreData?.();
    }
}

const SKILLS = [T_SMART_APP, T_VIBER, T_TELEGRAM, T_MARUSIA, T_VK, T_MAX_APP, T_ALISA];

/** Текст ответа платформы: готовый JSON голосовых или тела исходящих запросов чата. */
async function renderedResponse(details: IBotTestOutgoingDetails, type: string): Promise<string> {
    if (type === T_ALISA || type === T_MARUSIA || type === T_SMART_APP) {
        return JSON.stringify(details.result);
    }
    const parts: string[] = [];
    for (const request of details.outgoing ?? []) {
        const body = request.body;
        if (typeof body === 'string') {
            try {
                parts.push(decodeURIComponent(body));
            } catch {
                parts.push(body);
            }
            continue;
        }
        if (body instanceof FormData) {
            // Telegram media group отправляется FormData: поле media содержит JSON.
            for (const [key, value] of body.entries()) {
                parts.push(
                    typeof value === 'string'
                        ? `${key}=${value}`
                        : `${key}=${(value as { name?: string }).name ?? ''}`,
                );
            }
            continue;
        }
        parts.push(JSON.stringify(body ?? request.url));
    }
    return parts.join('\n');
}

function expectedImage(type: string): string {
    return type === T_SMART_APP ? 'img.jpg' : type === T_MARUSIA ? '12345' : 'photo1_1';
}

const fileAdapter = new FileAdapter();
let bot: TestBot;
// Дефолтные пути записи (json/, logs/) указывают в cwd — в корень репозитория.
// Перенаправляем их в тестовую папку (tests/.tmp) — путь известен, артефакты
// упавшего прогона можно разобрать (UMBOT_TEST_KEEP).
const TEST_DATA_DIR = createTestDir('bottest');
describe('umbot', () => {
    beforeAll(() => {
        bot = new TestBot();
        bot.setAppConfig({ json: TEST_DATA_DIR, error_log: TEST_DATA_DIR });
        bot.setLogger({
            error: () => {},
        });
        bot.use(fullPlatforms);
        bot.use(fileAdapter);
        bot.setPlatformParams({
            intents: [],
        });
        bot.setAppConfig({
            tokens: {
                vk: { token: '123' },
                telegram: { token: '123' },
                viber: { token: '123', sender: 'Bot' },
                marusia: { token: '123' },
                max_app: { token: '123' },
            },
        });
        bot.getAppContext().httpClient = (): Promise<Response> => {
            return Promise.resolve({
                ok: true,
                json: () => {
                    return Promise.resolve({});
                },
            }) as Promise<Response>;
        };
    });

    beforeEach(() => {
        bot.use(fullPlatforms);
    });

    afterEach(() => {
        bot.clearSteps();
        bot.clearCommands();
        bot.clearUse();
    });

    afterAll(async () => {
        fileAdapter.setCachedFileData('UserData', undefined);
        // close() флашит таблицы FileAdapter в json/: без await removeTestDir
        // удалит папку раньше, чем асинхронная запись пересоздаст её с файлами.
        await bot.close();
        jest.resetAllMocks();
        await removeTestDir(TEST_DATA_DIR);
    });

    describe('run bot test', () => {
        it.each(SKILLS)(
            '%s: getSkillContent → Bot.run и текст доходит до контроллера',
            async (type) => {
                bot.initBotController(TestBotController);
                bot.appType = type;
                bot.setPlatformParams({ intents: [] });
                bot.setAppConfig({ isLocalStorage: true });
                bot.setContent(bot.getSkillContent('привет', 1));
                await bot.run(type);
                expect(bot.getText()).toEqual('test');
                bot.clearState();
            },
        );

        it.each(SKILLS)(
            '%s: карточка, текст и кнопка доходят до ответа платформы',
            async (type) => {
                bot.initBotController(TestBotController);
                bot.appType = type;
                bot.setPlatformParams({
                    intents: [{ name: 'menu', slots: ['меню'] }],
                });
                bot.setAppConfig({ isLocalStorage: true });
                const details = (await bot.simulate('меню', {
                    platform: type,
                    withDetails: true,
                    captureOutgoing: true,
                })) as IBotTestOutgoingDetails;

                expect(details.text).toEqual('Header');
                // Голосовые платформы возвращают готовый JSON-ответ, чат-платформы
                // отправляют содержимое через API — проверяем реальный вывод адаптера.
                const rendered = await renderedResponse(details, type);
                expect(rendered).toContain('Header');
                expect(rendered).toContain('Кнопка');
                expect(rendered).toContain(expectedImage(type));
                bot.clearState();
            },
        );

        it.each(SKILLS)(
            '%s: галерея из 5 изображений доходит до ответа платформы',
            async (type) => {
                bot.initBotController(TestBotController);
                bot.appType = type;
                bot.setPlatformParams({
                    intents: [{ name: 'gallery', slots: ['галерея'] }],
                });
                bot.setAppConfig({ isLocalStorage: true });
                const details = (await bot.simulate('галерея', {
                    platform: type,
                    withDetails: true,
                    captureOutgoing: true,
                })) as IBotTestOutgoingDetails;

                const rendered = await renderedResponse(details, type);
                expect(details.text).toEqual('Галерея');
                expect(rendered).toContain('Галерея');
                if (type === T_VK) {
                    // VK-карусель отдаёт photo_id без префикса photo.
                    expect(rendered.match(/"photo_id":"1_1"/g)).toHaveLength(5);
                } else {
                    const image = expectedImage(type);
                    expect(rendered.split(image).length - 1).toBeGreaterThanOrEqual(5);
                }
                bot.clearState();
            },
        );

        it.each(SKILLS)(
            '%s: изображение с собственной кнопкой доходит до ответа платформы',
            async (type) => {
                bot.initBotController(TestBotController);
                bot.appType = type;
                bot.setPlatformParams({
                    intents: [{ name: 'image_btn', slots: ['фото'] }],
                });
                bot.setAppConfig({ isLocalStorage: true });
                const details = (await bot.simulate('фото', {
                    platform: type,
                    withDetails: true,
                    captureOutgoing: true,
                })) as IBotTestOutgoingDetails;

                const rendered = await renderedResponse(details, type);
                expect(details.text).toEqual('Фото');
                expect(rendered).toContain('Кнопка');
                if (type === T_VK) {
                    expect(rendered).toContain('"photo_id":"1_1"');
                } else {
                    expect(rendered).toContain(expectedImage(type));
                }
                bot.clearState();
            },
        );

        it.each([T_ALISA, T_MARUSIA, T_SMART_APP])(
            '%s: стандартный звук заменяется тегом платформы',
            async (type) => {
                bot.initBotController(TestBotController);
                bot.appType = type;
                bot.setPlatformParams({ intents: [] });
                bot.setAppConfig({ isLocalStorage: true });
                bot.addCommand('sound', ['звук'], (_, botController) => {
                    botController.text = 'Звук';
                    botController.tts = `${SoundConstants.S_AUDIO_GAME_WIN} `.repeat(9).trim();
                });

                const details = await bot.simulate('звук', {
                    platform: type,
                    withDetails: true,
                });

                if (type === T_SMART_APP) {
                    // SmartApp не поддерживает звуки: маркеры вычищаются из TTS.
                    expect(details.tts?.trim()).toBe('');
                } else {
                    const marker =
                        type === T_ALISA
                            ? /<speaker audio="alice-sounds-game-win-\d\.opus">/g
                            : /<speaker audio="marusia-sounds\/game-win-\d">/g;
                    expect(details.tts).not.toContain('#game_win#');
                    expect(details.tts?.match(marker)).toHaveLength(9);
                }
                bot.clearState();
            },
        );

        it.each([T_ALISA, T_MARUSIA])('%s: свои звуки подставляются по ключам', async (type) => {
            bot.initBotController(TestBotController);
            bot.appType = type;
            bot.setPlatformParams({ intents: [] });
            bot.setAppConfig({ isLocalStorage: true });

            bot.addCommand('sound', ['звук'], (_, botController) => {
                botController.text = 'Звук';
                botController.tts = Array.from({ length: 8 }, (_, i) => `$s_${i + 1}`).join(' ');
            });
            bot.use((botController, next) => {
                botController.sound.sounds = [];
                for (let j = 1; j < 15; j++) {
                    botController.sound.sounds.push({
                        key: `$s_${j}`,
                        // Готовые SSML-теги не загружаются: проверяется подстановка своих ключей.
                        sounds: ['<speaker audio="audio1">'],
                    });
                }
                botController.sound.isUsedStandardSound = false;
                return next();
            });

            const details = await bot.simulate('звук', {
                platform: type,
                withDetails: true,
            });

            expect(details.tts).not.toContain('$s_');
            expect(details.tts?.match(/<speaker audio=/g)).toHaveLength(8);
            bot.clearState();
        });

        it.each(SKILLS)('%s: обработка большого количества команд в addCommand', async (type) => {
            bot.initBotController(TestBotController);
            bot.appType = type;
            bot.setPlatformParams({ intents: [] });
            bot.setAppConfig({ isLocalStorage: true });
            for (let j = 0; j < 300; j++) {
                bot.addCommand(`cmd_${j}`, [`команда${j}`], (_, botController) => {
                    botController.text = `cmd_${j}`;
                });
            }

            const details = await bot.simulate('команда150', {
                platform: type,
                withDetails: true,
            });
            bot.clearCommands();

            expect(details.text).toEqual('cmd_150');
            bot.clearState();
        });
    });
});
