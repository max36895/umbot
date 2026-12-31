global.fetch = jest.fn();

import { AppContext } from '../../src';
import { YandexRequest } from '../../src/plugins';

const appContext = new AppContext();
appContext.setLogger({
    error: () => {},
    warn: () => {},
});

describe('YandexRequest', () => {
    let yandex: YandexRequest;

    beforeEach(() => {
        appContext.appConfig.tokens.alisa = { token: 'test-yandex-token' };
        yandex = new YandexRequest(null, appContext);
        (global.fetch as jest.Mock).mockClear();
    });

    afterEach(() => {
        appContext.close();
    });

    it('не отправляет Authorization со значением OAuth null', async () => {
        yandex.setOAuth(null);
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ result: 'ok' }),
        });

        await yandex.call('https://api.yandex.ru/test');

        const options = (global.fetch as jest.Mock).mock.calls[0][1] as RequestInit;
        expect(new Headers(options.headers).has('Authorization')).toBe(false);
    });

    it('передаёт OAuth-токен в заголовке Authorization', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ result: 'ok' }),
        });

        const result = await yandex.call('https://api.yandex.ru/test');

        expect(result).toEqual({ result: 'ok' });
        const options = (global.fetch as jest.Mock).mock.calls[0][1] as RequestInit;
        expect(new Headers(options.headers).get('Authorization')).toBe('OAuth test-yandex-token');
    });

    it('возвращает тело ошибки API как есть', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ error: 'Invalid token' }),
        });

        const result = await yandex.call('https://api.yandex.ru/test');
        expect(result).toEqual({ error: 'Invalid token' });
    });
});
