/**
 * Точный индекс строковых слотов команд (CommandReg.#exactMatchMap).
 *
 * Инварианты поиска по литеральным слотам:
 * 1. Фраза пользователя попадает в ту команду, чей слот совпал, — а не в любую.
 * 2. При одинаковых слотах у двух команд побеждает зарегистрированная первой.
 *
 * Дополнено после мутационной пробы: поломка заполнения индекса ловилась
 * только одним тестом плана поиска.
 */
import { Bot, BotController } from '../../src';
import { AlisaAdapter } from '../../src/plugins';

const T_ALISA = 'alisa';

interface IAlisaTestResponse {
    response: { text?: string; tts?: string; end_session?: boolean };
    version: string;
}

function getContent(query: string, count = 0): string {
    return JSON.stringify({
        meta: { locale: 'ru-Ru', timezone: 'UTC' },
        session: {
            message_id: count,
            session_id: 'local',
            skill_id: 'local_test',
            user_id: 'test',
            new: count === 0,
        },
        request: {
            command: query.toLowerCase(),
            original_utterance: query,
            nlu: {},
            type: 'SimpleUtterance',
        },
        state: {},
        version: '1.0',
    });
}

class IndexController extends BotController {
    action(): void {
        // Логика задаётся в addCommand — контроллер нужен только как носитель.
    }
}

function createBot(): Bot {
    const bot = new Bot();
    bot.use(new AlisaAdapter());
    bot.initBotController(IndexController);
    bot.setAppConfig({ isLocalStorage: true });
    bot.setAppMode('strict_prod');
    return bot;
}

async function ask(bot: Bot, query: string): Promise<string | undefined> {
    const res = (await bot.run(T_ALISA, getContent(query))) as IAlisaTestResponse;
    return res.response?.text;
}

describe('Точный индекс команд: маршрутизация литеральных слотов', () => {
    it('каждая фраза попадает в свою команду, а не в произвольную', async () => {
        const bot = createBot();
        bot.addCommand('weather', ['погода'], (_, ctx) => {
            ctx.text = 'ответ-погода';
        });
        bot.addCommand('time', ['время'], (_, ctx) => {
            ctx.text = 'ответ-время';
        });
        bot.addCommand('joke', ['анекдот'], (_, ctx) => {
            ctx.text = 'ответ-анекдот';
        });
        expect(await ask(bot, 'погода')).toBe('ответ-погода');
        expect(await ask(bot, 'время')).toBe('ответ-время');
        expect(await ask(bot, 'анекдот')).toBe('ответ-анекдот');
    });

    it('при одинаковых слотах побеждает команда, зарегистрированная первой', async () => {
        const bot = createBot();
        bot.addCommand('first', ['привет'], (_, ctx) => {
            ctx.text = 'первая';
        });
        bot.addCommand('second', ['привет'], (_, ctx) => {
            ctx.text = 'вторая';
        });
        expect(await ask(bot, 'привет')).toBe('первая');
    });

    it('литеральный слот срабатывает внутри фразы (подстрока), не теряя команду', async () => {
        const bot = createBot();
        bot.addCommand('menu', ['меню'], (_, ctx) => {
            ctx.text = 'меню-открыто';
        });
        // «покажи меню» содержит слот «меню» — команда должна найтись,
        // даже если быстрый путь точного совпадения не сработал.
        expect(await ask(bot, 'покажи меню')).toBe('меню-открыто');
    });

    it('маршрутизация при ≥16 литеральных командах, когда включается точный индекс', async () => {
        // LITERAL_INDEX_MIN_COMMANDS = 16: с этого порога поиск идёт через
        // LiteralIndex, и поломка его заполнения перестаёт быть невидимой
        // для пользовательского маршрута.
        const bot = createBot();
        const words = [
            'погода',
            'время',
            'анекдот',
            'кот',
            'код',
            'сок',
            'нос',
            'дом',
            'лес',
            'мир',
            'сон',
            'лето',
            'осень',
            'зима',
            'река',
            'море',
            'гора',
            'путь',
        ];
        words.forEach((word, index) => {
            bot.addCommand(`cmd_${index}`, [word], (_, ctx) => {
                ctx.text = `ответ-${index}`;
            });
        });
        for (let index = 0; index < words.length; index++) {
            expect(await ask(bot, words[index] as string)).toBe(`ответ-${index}`);
        }
        // Подстрока при активном индексе: фраза шире слота — команда находится.
        expect(await ask(bot, `покажи ${words[0]}`)).toBe('ответ-0');
    });

    it('точное совпадение строкового слота сильнее зарегистрированной раньше регулярки', async () => {
        const bot = createBot();
        bot.addCommand('regex', [/^код$/], (_, ctx) => {
            ctx.text = 'regex';
        });
        bot.addCommand('literal', ['код'], (_, ctx) => {
            ctx.text = 'literal';
        });
        expect(await ask(bot, 'код')).toBe('literal');
    });

    it('действие кнопки (exact-команда) находится через индекс точных совпадений', async () => {
        // addAction регистрирует exact-команду: она ищется ТОЛЬКО по
        // #exactMatchMap (getExactMatchCommand), минуя план подстрочного поиска.
        // Опустошение индекса ломает нажатие кнопок, оставаясь невидимым для
        // обычных литеральных команд (их выручает план поиска).
        const bot = createBot();
        bot.addAction('купить-сейчас', (_, ctx) => {
            ctx.text = 'куплено';
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'привет-ответ';
        });
        expect(await ask(bot, 'купить-сейчас')).toBe('куплено');
        expect(await ask(bot, 'привет')).toBe('привет-ответ');
    });

    it('точный индекс учитывает новые максимумы длины и дубли после удаления и очистки', async () => {
        const bot = createBot();
        const command = bot.getAppContext().command;
        const longSlot = 'длинный слот 🌍';
        try {
            bot.addCommand('first', [longSlot], () => {});
            bot.addCommand('second', [longSlot], () => {});
            bot.addCommand('short', ['да'], () => {});
            expect(command.getExactMatchCommand(longSlot)).toBe('first');
            expect(command.getExactMatchCommand(longSlot + '!')).toBeUndefined();
            bot.removeCommand('first');
            expect(command.getExactMatchCommand(longSlot)).toBe('second');
            bot.addCommand('second', ['нет'], () => {});
            expect(command.getExactMatchCommand(longSlot)).toBeUndefined();
            expect(command.getExactMatchCommand('да')).toBe('short');
            expect(command.getExactMatchCommand('нет')).toBe('second');
            bot.clearCommands();
            expect(command.getExactMatchCommand('нет')).toBeUndefined();
            bot.addCommand('long', [longSlot], () => {});
            expect(command.getExactMatchCommand(longSlot)).toBe('long');
        } finally {
            await bot.close();
        }
    });
});
