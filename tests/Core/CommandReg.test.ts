import { CommandReg } from '../../src/core/utils/CommandReg';
import { isRegex } from '../../src/utils/standard/RegExp';
import type { ILogger } from '../../src/core/interfaces/ILogger';
import type { TAppPlugin } from '../../src/core/interfaces/IAppContext';

const logger: ILogger = {
    error: () => {},
    warn: () => {},
};

describe('CommandReg', () => {
    it('регистрирует более 300 pattern-команд с дефисом в имени', () => {
        const commandReg = new CommandReg(logger, {} as TAppPlugin);

        for (let index = 0; index <= 300; index++) {
            commandReg.addCommand(
                `command-${index}`,
                [new RegExp(`^command-${index}$`)],
                () => {},
                true,
            );
        }

        const group = commandReg.regexpGroup.get('command-300');
        expect(group?.commands).toEqual(['command-300']);
        // При подключённом re2 группа компилируется им: объект RE2 не наследует RegExp,
        // поэтому проверяем по интерфейсу test/exec, как это делает сам фреймворк.
        const groupRegExp = group?.regExp;
        expect(isRegex(groupRegExp)).toBe(true);
        if (!isRegex(groupRegExp)) {
            throw new Error('Для первой группы должен быть создан RegExp');
        }

        expect(groupRegExp.exec('command-300')?.groups?._0).toBe('command-300');
    });

    it('закрывает открытую группу перед небезопасной отдельной regexp-командой', () => {
        const commandReg = new CommandReg(logger, {} as TAppPlugin);
        commandReg.setCommandGroupMode('group');
        commandReg.addCommand('safe-1', [/^safe-1$/u], () => {}, true);
        commandReg.addCommand('safe-2', [/^safe-2$/u], () => {}, true);
        // eslint-disable-next-line security/detect-unsafe-regex -- небезопасный шаблон нужен как регресс-вход для non-strict режима
        commandReg.addCommand('unsafe', [/(a+)+$/u], () => {}, true);
        commandReg.addCommand('safe-3', [/^safe-3$/u], () => {}, true);

        // Небезопасная команда закрыла группу: safe-3 не попал в safe-1.
        expect(commandReg.regexpGroup.get('safe-1')?.commands).toEqual(['safe-1', 'safe-2']);
        expect(commandReg.regexpGroup.get('safe-3')?.commands).toEqual(['safe-3']);
    });

    it('предупреждает при достижении лимита команд', () => {
        const warn = jest.fn();
        const commandReg = new CommandReg({ error: (): void => {}, warn }, {} as TAppPlugin);
        // 10 000 команд — первый документированный порог LIMIT_COMMANDS.
        for (let index = 0; index <= 10_000; index++) {
            commandReg.addCommand(`cmd_${index}`, [`cmd_${index}`], () => {});
        }

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('10000 команд'));
    });

    it('предупреждает, если команда регистрируется без слотов', () => {
        const warn = jest.fn();
        const commandReg = new CommandReg({ error: (): void => {}, warn }, {} as TAppPlugin);

        commandReg.addCommand('empty-command', [], () => {});

        expect(commandReg.commands.has('empty-command')).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('никогда не сработает'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('empty-command'));
    });

    it('не предупреждает для fallback-команды без слотов', () => {
        const warn = jest.fn();
        const commandReg = new CommandReg({ error: (): void => {}, warn }, {} as TAppPlugin);

        commandReg.addCommand('*', [], () => {});

        expect(commandReg.commands.has('*')).toBe(true);
        expect(warn).not.toHaveBeenCalled();
    });

    it('предупреждает, если strictMode удалил все слоты ранее зарегистрированной команды', () => {
        const warn = jest.fn();
        const commandReg = new CommandReg({ error: (): void => {}, warn }, {} as TAppPlugin);
        commandReg.addCommand('unsafe-command', ['безопасный'], () => {});
        commandReg.strictMode = true;

        // eslint-disable-next-line security/detect-unsafe-regex -- небезопасный шаблон нужен как регресс-вход
        commandReg.addCommand('unsafe-command', [/(a+)+$/u], () => {});

        expect(commandReg.commands.has('unsafe-command')).toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('удалена'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('unsafe-command'));
    });
});
