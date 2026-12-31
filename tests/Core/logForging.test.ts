/**
 * Log forging: внешние значения (userId из payload без подписи, текст ошибок
 * платформы) не должны добавлять строки в текстовый журнал.
 *
 * Экранирование выполняется на входе logError/logWarn, поэтому оно действует
 * и для своего логгера с `maskSecrets: false`: это защита формата, а не маскировка.
 */
import { AppContext } from '../../src';

describe('AppContext: защита текста лога от подделки строк', () => {
    it('экранирует перевод строки в logError при maskSecrets: false', () => {
        const ctx = new AppContext();
        const errorSpy = jest.fn();
        ctx.setLogger({ error: errorSpy, maskSecrets: false });

        ctx.logError('Не удалось сохранить данные пользователя "u\n[2026-12-04]: fake error"');

        const [message] = errorSpy.mock.calls[0] as [string];
        expect(message).toContain('u\\u000a[2026-12-04]: fake error');
        expect(message).not.toContain('\n[2026-12-04]');
    });

    it('экранирует CR и ESC в logWarn', () => {
        const ctx = new AppContext();
        const warnSpy = jest.fn();
        ctx.setLogger({ warn: warnSpy, maskSecrets: false });

        ctx.logWarn('ipFilter: блокирован запрос с чёрного IP=\u001b[31m10.0.0.1\r');

        const [message] = warnSpy.mock.calls[0] as [string];
        expect(message).toContain('\\u001b[31m10.0.0.1\\u000d');
        expect(message).not.toContain('\u001b');
    });

    it('оставляет обычный однострочный текст без изменений', () => {
        const ctx = new AppContext();
        const errorSpy = jest.fn();
        ctx.setLogger({ error: errorSpy });

        ctx.logError('Ошибка подключения к БД');

        expect(errorSpy.mock.calls[0]?.[0]).toBe('Ошибка подключения к БД');
    });

    it('экранирует C1 и Unicode-разделители во всех вызовах logWarn', () => {
        const ctx = new AppContext();
        const warnSpy = jest.fn();
        ctx.setLogger({ warn: warnSpy, maskSecrets: false });

        const text = 'А\u007f\u0085\u009f\u2028\u2029\u00a0я😀';
        ctx.logWarn(text);
        ctx.logWarn(text);

        const escaped = 'А\\u007f\\u0085\\u009f\\u2028\\u2029\u00a0я😀';
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([escaped, escaped]);
    });
});
