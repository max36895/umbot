/**
 * Регрессионные тесты исправлений аудита 3.2.0 (ядро, модели, утилиты).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppContext, BaseBotController, Bot, Request, Sound, getQueryData } from '../../src';
import { CommandReg } from '../../src/core/utils/CommandReg';
import { isRegexLikelySafe } from '../../src/core/utils/utils';
import { redactUrl } from '../../src/utils/standard/redact';
import { isDirSync } from '../../src/utils/standard/util';
import { BotTest } from '../../src/test';
import { Preload } from '../../src/Preload';
import { AlisaAdapter, T_ALISA, T_TELEGRAM, TelegramAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const logger = {
    error: (): void => {},
    warn: (): void => {},
};

describe('CommandReg: группы и точные совпадения', () => {
    it('после удаления хоста группа остаётся рабочей под новым ключом', () => {
        const reg = new CommandReg(logger, {} as never);
        reg.setCommandGroupMode('group');
        reg.addCommand('a', [/^a-(\d+)$/u], () => {}, true);
        reg.addCommand('b', [/^b-(\d+)$/u], () => {}, true);
        expect(reg.regexpGroup.get('a')?.commands).toEqual(['a', 'b']);

        reg.removeCommand('a');

        expect(reg.regexpGroup.has('a')).toBe(false);
        // Одиночная группа после удаления хоста распускается: команда b
        // получает собственное выражение и не зависит от удалённой группы.
        expect(reg.regexpGroup.has('b')).toBe(false);
        const b = reg.commands.get('b');
        expect(b?.regExp).toBeInstanceOf(RegExp);
        expect(b?.regExp?.test('b-7')).toBe(true);
        expect(b?.regExp?.test('a-1')).toBe(false);

        reg.addCommand('c', [/^c-(\d+)$/u], () => {}, true);
        expect(reg.regexpGroup.get('c')?.commands).toEqual(['c']);
    });

    it('после удаления победителя exact-слота работает следующий зарегистрированный', () => {
        const reg = new CommandReg(logger, {} as never);
        reg.addCommand('act1', ['buy'], () => {}, false, true);
        reg.addCommand('act2', ['buy'], () => {}, false, true);
        expect(reg.getExactMatchCommand('buy')).toBe('act1');

        reg.removeCommand('act1');
        expect(reg.getExactMatchCommand('buy')).toBe('act2');

        reg.removeCommand('act2');
        expect(reg.getExactMatchCommand('buy')).toBeUndefined();
    });

    it('некомпилируемый regex-слот отбрасывается, а оставшиеся безопасные работают', () => {
        const errors: string[] = [];
        const reg = new CommandReg(
            {
                error: (msg): void => {
                    errors.push(String(msg));
                },
                warn: (): void => {},
            },
            {} as never,
        );
        reg.setCommandGroupMode('group');
        reg.addCommand('mix', ['ok', '[bad'], () => {}, true);

        expect(errors.some((msg) => msg.includes('некомпилируемое'))).toBe(true);
        expect(reg.commands.has('mix')).toBe(true);
        expect(reg.commands.get('mix')?.slots).toEqual(['ok']);
    });

    it('команда только с некомпилируемым слотом не регистрируется', () => {
        const errors: string[] = [];
        const warns: string[] = [];
        const reg = new CommandReg(
            {
                error: (msg): void => {
                    errors.push(String(msg));
                },
                warn: (msg): void => {
                    warns.push(String(msg));
                },
            },
            {} as never,
        );
        reg.addCommand('only-bad', ['[bad'], () => {}, true);
        expect(errors.some((msg) => msg.includes('некомпилируемое'))).toBe(true);
        expect(reg.commands.has('only-bad')).toBe(false);
        expect(warns.some((msg) => msg.includes('не зарегистрирована'))).toBe(true);
    });
});

describe('CommandReg: защита от падений на битых и конфликтующих паттернах', () => {
    it('строковый слот с синтаксисом, невалидным под flags ium, отбрасывается без исключения', () => {
        const errors: string[] = [];
        const reg = new CommandReg(
            {
                error: (msg): void => {
                    errors.push(String(msg));
                },
                warn: (): void => {},
            },
            {} as never,
        );
        expect(() => reg.addCommand('bad-brace', ['a{'], () => {}, true)).not.toThrow();
        expect(() => reg.addCommand('bad-escape', ['run\\a'], () => {}, true)).not.toThrow();
        expect(reg.commands.has('bad-brace')).toBe(false);
        expect(reg.commands.has('bad-escape')).toBe(false);
        expect(
            errors.filter((msg) => msg.includes('некомпилируемое')).length,
        ).toBeGreaterThanOrEqual(2);
    });

    it('одинаковые имена захватов в группе не меняют выбранную команду и ctx.match', () => {
        const errors: string[] = [];
        const context = new AppContext();
        context.setLogger({
            ...logger,
            error: (msg): void => {
                errors.push(String(msg));
            },
        });
        const reg = context.command;
        const first = jest.fn();
        let captured: RegExpExecArray | null | undefined;
        reg.setCommandGroupMode('group');
        reg.addCommand('first', [/^x(?<_0>a)$/u], first);
        reg.addCommand('second', [/^y(?<_0>b)$/u], (_, ctx) => {
            captured = ctx.match;
        });
        expect(reg.regexpGroup.get('first')?.commands).toEqual(['first', 'second']);

        const controller = new BaseBotController(context);
        controller.userCommand = 'yb';
        controller.run();
        expect(first).not.toHaveBeenCalled();
        expect(captured?.groups?._0).toBe('b');
        expect(errors).toEqual([]);
    });

    it('pattern-команда не попадает в точный индекс при пересборке слотов', () => {
        const reg = new CommandReg(logger, {} as never);
        reg.addCommand('pat', ['\\d+'], () => {}, true);
        reg.addCommand('tmp', ['\\d+', 'x'], () => {}, false);
        expect(reg.getExactMatchCommand('\\d+')).toBe('tmp');

        reg.addCommand('tmp', ['x'], () => {}, false);
        expect(reg.getExactMatchCommand('\\d+')).toBeUndefined();
        expect(reg.getExactMatchCommand('x')).toBe('tmp');
    });

    it('удаление участников группы не снижает счётчик regex-команд ниже порога группировки', () => {
        const reg = new CommandReg(logger, {} as never);
        reg.setCommandGroupMode('auto');
        for (let i = 0; i < 300; i++) {
            reg.addCommand(`cmd_${i}`, [new RegExp(`^x_${i}$`)], () => {});
        }
        reg.addCommand('host', [/^host$/], () => {});
        expect(reg.regexpGroup.has('host')).toBe(true);
        for (let i = 0; i < 5; i++) {
            reg.addCommand(`member_${i}`, [new RegExp(`^m_${i}$`)], () => {});
        }
        for (let i = 0; i < 5; i++) {
            reg.removeCommand(`member_${i}`);
        }
        reg.addCommand('after', [/^after$/], () => {});
        expect(reg.regexpGroup.get('after')?.commands).toEqual(['after']);
    });
});

describe('CommandReg/BotController: смешанные слоты и match', () => {
    it('mixed-команда сохраняет группы регулярки в ctx.match', () => {
        const context = new AppContext();
        context.setLogger(logger);
        let captured: RegExpExecArray | null | undefined;
        context.command.addCommand('mixed', ['заказ', /(\d+)/] as never, (_text, ctx) => {
            captured = ctx.match;
        });
        const controller = new BaseBotController(context);
        // Строковый слот «заказ» не совпал, команда сработала по RegExp-слоту.
        controller.userCommand = '42';
        controller.run();
        expect(captured?.[1]).toBe('42');

        const stringController = new BaseBotController(context);
        stringController.userCommand = 'заказ';
        stringController.run();
        expect(captured).toBeNull();
    });

    it('строковый isPattern-слот даёт совпадение своей регулярки', () => {
        const context = new AppContext();
        context.setLogger(logger);
        let captured: RegExpExecArray | null | undefined;
        context.command.addCommand(
            'mixed',
            ['заказ', 'код_(\\d+)'] as never,
            (_text, ctx) => {
                captured = ctx.match;
            },
            true,
        );
        const controller = new BaseBotController(context);
        controller.userCommand = 'заказ';
        controller.run();
        expect(captured?.[0]).toBe('заказ');
    });

    it('RegExp-слот pattern-команды из нескольких слотов ищет с флагами ium', () => {
        const context = new AppContext();
        context.setLogger(logger);
        context.command.setCommandGroupMode('group');
        let captured: RegExpExecArray | null | undefined;
        context.command.addCommand(
            'multi',
            [/^ABC(\d+)$/, 'zzz'] as never,
            (_text, ctx) => {
                captured = ctx.match;
            },
            true,
        );
        context.command.addCommand('other', ['^q$'] as never, () => {}, true);
        const controller = new BaseBotController(context);
        controller.userCommand = 'abc42';
        controller.run();
        expect(captured?.[1]).toBe('42');
    });
});

describe('BotController.match: левая альтернатива grouped pattern-команды', () => {
    it('выбирает слот с минимальным index, а не первый по порядку слотов', () => {
        const context = new AppContext();
        context.setLogger(logger);
        context.command.setCommandGroupMode('group');
        let captured: RegExpExecArray | null | undefined;
        context.command.addCommand(
            'grouped',
            ['foo(\\d+)', 'bar(\\d+)'] as never,
            (_, ctx) => {
                captured = ctx.match;
            },
            true,
        );
        // Вторая команда присоединяется к группе и удаляет regExp хоста —
        // match считается ленивым рецептом по слотам.
        context.command.addCommand('other', ['baz(\\d+)'] as never, () => {}, true);
        const controller = new BaseBotController(context);
        controller.userCommand = 'bar2 foo1';
        controller.run();
        expect(captured?.[1]).toBe('2');
    });
});

describe('ReDoS: лестница с якорем конца строки', () => {
    it('a+a+$ распознаётся как опасное выражение', () => {
        expect(isRegexLikelySafe('a+a+$', false)).toBe(false);
        expect(isRegexLikelySafe('a+a+', false)).toBe(true);
    });
});

describe('BotController.clearStoreData', () => {
    it('сбрасывает лениво созданный Sound', () => {
        const context = new AppContext();
        context.setLogger(logger);
        const controller = new BaseBotController(context);
        controller.sound.sounds = [{ key: '#a#', sounds: ['<speaker audio="a">'] }];
        expect(controller.isSoundInit()).toBe(true);
        controller.clearStoreData();
        expect(controller.isSoundInit()).toBe(false);
        expect(controller.sound.sounds).toEqual([]);
    });

    it('сбрасывает API-фасад, но фабрика создаёт новый фасад', () => {
        const context = new AppContext();
        context.setLogger(logger);
        const controller = new BaseBotController(context);
        let calls = 0;
        controller.setApiFactory(() => {
            calls += 1;
            return null;
        });
        expect(controller.api).toBeNull();
        expect(calls).toBe(1);
        controller.clearStoreData();
        expect(controller.api).toBeNull();
        expect(calls).toBe(2);
    });
});

describe('AppContext: сброс устаревшего env-кэша', () => {
    let dir: string;

    beforeEach(() => {
        dir = createTestDir('audit-env');
    });

    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('при пустом process.env и env=local старый файловый кэш не применяется', () => {
        const file = path.join(dir, '.env');
        fs.writeFileSync(file, 'DB_HOST=file-host\nDB_NAME=file-db\n', 'utf8');
        const context = new AppContext();
        context.setLogger(logger);
        context.setAppConfig({ env: file });
        expect(context.appConfig.db.host).toBe('file-host');

        const savedHost = context.appConfig.db.host;
        const savedName = context.appConfig.db.database;
        try {
            context.appConfig.db = { host: 'base-host', database: 'base-db' };
            const prevDbHost = process.env.DB_HOST;
            const prevDbName = process.env.DB_NAME;
            delete process.env.DB_HOST;
            delete process.env.DB_NAME;
            try {
                context.setAppConfig({ env: 'local' });
                expect(context.appConfig.db.host).toBe('base-host');
                expect(context.appConfig.db.database).toBe('base-db');
            } finally {
                if (prevDbHost !== undefined) {
                    process.env.DB_HOST = prevDbHost;
                }
                if (prevDbName !== undefined) {
                    process.env.DB_NAME = prevDbName;
                }
            }
        } finally {
            context.appConfig.db.host = savedHost;
            context.appConfig.db.database = savedName;
        }
    });
});

describe('QueryData: строгий разбор чисел', () => {
    it('каноническое число без кавычек — число, кавычки и ведущие нули — строка', () => {
        expect(
            getQueryData(
                '`a`=42 `b`="42" `c`=007 `d`=0x10 `e`=Infinity `f`=-3.5 `g`=1e3 `h`=1. `i`=+1 `j`=1e999',
            ),
        ).toEqual({
            a: 42,
            b: '42',
            c: '007',
            d: '0x10',
            e: 'Infinity',
            f: -3.5,
            g: 1000,
            h: '1.',
            i: '+1',
            j: '1e999',
        });
    });
});

describe('isDirSync', () => {
    let dir: string;

    beforeEach(() => {
        dir = createTestDir('audit-dir');
    });

    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('возвращает true только для каталога', () => {
        const file = path.join(dir, 'file.txt');
        fs.writeFileSync(file, 'x');
        expect(isDirSync(dir)).toBe(true);
        expect(isDirSync(file)).toBe(false);
        expect(isDirSync(path.join(dir, 'missing'))).toBe(false);
    });
});

describe('Bot.removeForm', () => {
    it('не удаляет шаги другой формы с похожим префиксом имени', () => {
        const bot = new Bot();
        bot.setLogger(logger);
        bot.addForm('user', { fields: [{ name: 'x', prompt: 'X?' }], onComplete: () => {} });
        bot.addForm('user_extra', {
            fields: [{ name: 'y', prompt: 'Y?' }],
            onComplete: () => {},
        });
        bot.addForm('user_2', { fields: [{ name: 'z', prompt: 'Z?' }], onComplete: () => {} });

        bot.removeForm('user');

        const steps = bot.getAppContext().command.steps;
        expect(steps.has('__form_user_0')).toBe(false);
        expect(steps.has('__form_user_extra_0')).toBe(true);
        expect(steps.has('__form_user_2_0')).toBe(true);
    });
});

describe('Request.addAttachFile / getAttachFile', () => {
    it('при ошибке чтения файл не добавляется, getAttachFile возвращает null', async () => {
        const context = new AppContext();
        const errors: string[] = [];
        context.setLogger({ error: (msg) => errors.push(String(msg)), warn: () => {} });
        const request = new Request(context);
        const formData = new FormData();
        await request.addAttachFile(
            formData,
            path.join(process.cwd(), 'missing-attach-file.bin'),
            'document',
        );
        expect(formData.has('document')).toBe(false);
        expect(errors.length).toBeGreaterThan(0);
        expect(
            await request.getAttachFile(path.join(process.cwd(), 'missing-attach.bin')),
        ).toBeNull();
    });
});

describe('redactUrl: составные имена секретных параметров', () => {
    it('маскирует access_token, refresh_token, id_token, x-api-key', () => {
        expect(
            redactUrl(
                'https://api.example.com/cb?access_token=a&refresh_token=r&id_token=i&x-api-key=k&page=2',
            ),
        ).toBe(
            'https://api.example.com/cb?access_token=***&refresh_token=***&id_token=***&x-api-key=***&page=2',
        );
        expect(redactUrl('https://api.example.com/?api-key=secret&tokenizer=keep')).toBe(
            'https://api.example.com/?api-key=***&tokenizer=keep',
        );
        expect(
            redactUrl(
                'https://api.example.com/?secret_key=s&accessToken=a&refreshToken=r&compass=c',
            ),
        ).toBe(
            'https://api.example.com/?secret_key=***&accessToken=***&refreshToken=***&compass=c',
        );
        // Битая относительная ссылка идёт через fallback-ветку и декодирует имя ключа.
        expect(redactUrl('/path?access%5Ftoken=secret&page=1')).toBe(
            '/path?access%5Ftoken=***&page=1',
        );
    });
});

describe('Sound.getSounds: асинхронный falsy-результат', () => {
    it('возвращает исходный текст, если async soundProcessing вернул null', async () => {
        const context = new AppContext();
        context.setLogger(logger);
        const controller = new BaseBotController(context);
        const sound = new Sound();
        const result = await sound.getSounds(
            'исходный текст',
            (() => Promise.resolve(null)) as never,
            controller,
        );
        expect(result).toBe('исходный текст');
    });
});

describe('Preload: удаление только для поддерживающих платформ', () => {
    it('removeImages/removeSounds на Telegram не создают промисов', () => {
        const context = new AppContext();
        context.setLogger(logger);
        context.appConfig.tokens.telegram = { token: 'tg-token' };
        const preload = new Preload(context);
        expect(preload.removeImages(['./img.png'], ['telegram'])).toEqual([]);
        expect(preload.removeSounds(['./snd.mp3'], ['telegram'])).toEqual([]);
    });
});

describe('BotTest.run: объект, auth и clientIp', () => {
    it('принимает объект payload, токен авторизации и IP клиента', async () => {
        const bot = new BotTest();
        bot.setLogger(logger);
        const adapter = new TelegramAdapter('token');
        bot.use(adapter);
        bot.setAppConfig({ isLocalStorage: false });
        let seenToken: string | null | undefined;
        let seenIp: string | undefined;
        let commandCalls = 0;
        bot.addCommand('hello', ['hello'], (_, ctx) => {
            commandCalls += 1;
            seenToken = ctx.userToken;
            seenIp = ctx.platformOptions.clientIp;
            ctx.text = 'ok';
            // Без этого TelegramAdapter ушёл бы в реальный api.telegram.org.
            ctx.skipAutoReply = true;
        });

        const query = adapter.getQueryExample('hello', '42', 0);
        await bot.run(T_TELEGRAM, query, 'auth-token', '10.1.2.3');

        expect(commandCalls).toBe(1);
        expect(seenToken).toBe('auth-token');
        expect(seenIp).toBe('10.1.2.3');
    });

    it('Alisa сохраняет явный auth при isAuthUser и access_token из payload', async () => {
        const bot = new BotTest();
        bot.setLogger(logger);
        bot.setAppConfig({ isLocalStorage: false });
        bot.setPlatformParams({ isAuthUser: true });
        const adapter = new AlisaAdapter('token');
        bot.use(adapter);
        let seenToken: string | null | undefined;
        bot.addCommand('hello', ['hello'], (_, ctx) => {
            seenToken = ctx.userToken;
            ctx.skipAutoReply = true;
        });
        const query = adapter.getQueryExample('hello', '42', 0, {});
        const session = (query.session ?? {}) as Record<string, unknown>;
        await bot.run(
            T_ALISA,
            {
                ...query,
                session: {
                    ...session,
                    user: { user_id: 'u1', access_token: 'payload-token' },
                },
            },
            'auth-token',
        );
        expect(seenToken).toBe('auth-token');
    });
});
