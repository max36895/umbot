global.fetch = jest.fn();

jest.mock('../../src/utils', () => ({
    ...jest.requireActual('../../src/utils'),
    fread: jest.fn().mockReturnValue({ success: true, data: new Uint8Array([1, 2, 3]) }),
    isFile: jest.fn().mockReturnValue(true),
}));
jest.mock('fs', () => ({
    ...jest.requireActual('fs'),
    readFileSync: jest.fn().mockReturnValue({ data: new Uint8Array([1, 2, 3]) }),
}));
jest.mock('fs/promises', () => ({
    ...jest.requireActual('fs/promises'),
    readFile: jest.fn().mockReturnValue({ data: new Uint8Array([1, 2, 3]) }),
}));

import { AppContext } from '../../src';
import { VkAdapter, VkRequest } from '../../src/plugins';

const appContext = new AppContext();
appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });

describe('VkRequest', () => {
    let vk: VkRequest;

    beforeEach(() => {
        appContext.appConfig.tokens.vk = { token: 'test-token' };
        vk = new VkRequest(appContext);
        (global.fetch as jest.Mock).mockClear();
        appContext.logError = jest.fn();
    });

    it.each([0, false, null, ''])('call сохраняет значение response %p', async (response) => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response }),
        });
        expect(await vk.call('test')).toBe(response);
    });

    it('отклоняет пустые вложения и возвращает единый объект для отправки и подтверждения', async () => {
        expect(await vk.messagesSend(1, '', { attachments: [] })).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({ ok: true, json: async () => ({ response: 0 }) })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ response: 1 }) });
        expect(await vk.messagesSend(1, 'ok')).toEqual({ response: 0 });
        expect(await vk.sendMessageEvent(1, 'event')).toEqual({ response: 1 });
    });

    it('групповая отправка передаёт user_ids без второго адреса и возвращает результаты по получателям', async () => {
        const response = [
            { peer_id: 1, message_id: 2 },
            { peer_id: 2, message_id: 3 },
        ];
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response }),
        });
        const result = await vk.messagesSend(1, 'ok', { user_ids: [1, 2] });
        expect(result).toEqual({ user_ids: response });
        const adapter = new VkAdapter();
        expect(adapter.getSentMessageId(result)).toBe(2);
        expect(adapter.getSentMessageId({ user_ids: [] })).toBeNull();
        expect(adapter.getSentMessageId({ user_ids: [{ error: {} }, response[1]] })).toBeNull();
        expect(adapter.getSentMessageId(response)).toBe(2);
        expect(adapter.getSentMessageId({ response })).toBe(2);
        const body = new URLSearchParams((global.fetch as jest.Mock).mock.calls[0][1].body);
        expect(body.get('user_ids')).toBe('1,2');
        expect(body.has('peer_id')).toBe(false);
    });

    // === messagesSend ===

    it('числовой id строкой уходит в peer_id, а не в domain', async () => {
        // Регресс: '123' (после escapeString DB-адаптера или bot.send('123', ...))
        // отправлялся как короткий адрес domain=123.
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: 1 }),
        });
        await vk.messagesSend('12345', 'Hi');
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('peer_id=12345');
        expect(body).not.toContain('domain=');
    });

    it('короткий адрес уходит в domain', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: 1 }),
        });
        await vk.messagesSend('durov', 'Hi');
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('domain=durov');
        expect(body).not.toContain('peer_id=');
    });

    it('should add random_id if not provided', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: {} }),
        });

        await vk.messagesSend(12345, 'Hi', {});

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toMatch(/random_id=\d+/);
    });

    it('should use custom random_id if provided', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: {} }),
        });

        await vk.messagesSend(12345, 'Hi', { random_id: 999 });

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(Object.fromEntries(new URLSearchParams(body))).toMatchObject({
            random_id: '999',
            peer_id: '12345',
            message: 'Hi',
            access_token: 'test-token',
        });
    });

    it('should handle attachments', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: {} }),
        });

        await vk.messagesSend(12345, 'Photo', {
            attachments: ['photo123_456', 'doc789_012'],
            random_id: 1761643168159,
        });

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('attachment=photo123_456%2Cdoc789_012');
    });

    it('should enforce the VK 4096 character limit', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: {} }),
        });

        await vk.messagesSend(12345, 'x'.repeat(4097));

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        const params = new URLSearchParams(body);
        expect(params.get('message')).toHaveLength(4096);
    });

    it('should not call VK for a completely empty message', async () => {
        await expect(vk.messagesSend(12345, '', {})).resolves.toBeNull();

        expect(global.fetch).not.toHaveBeenCalled();
    });

    // === usersGet ===

    it('should call users.get with documented user_ids param for numeric id', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: [{ id: 123 }] }),
        });

        const result = await vk.usersGet(123);
        expect(result).toEqual([{ id: 123 }]);
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        // users.get документирует только user_ids: legacy user_id больше не отправляется
        expect(body).toContain('user_ids=123&access_token=test-token');
        expect(body).not.toContain('user_id=123&');
    });

    it('should call users.get with user_ids array', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: [] }),
        });

        await vk.usersGet(['123', '456']);
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('user_ids=123%2C456&access_token=test-token');
    });

    // === photos & docs ===
    it('should get photo upload server', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: { upload_url: 'https://vk.com/upload' } }),
        });

        const result = await vk.photosGetMessagesUploadServer(12345);
        expect(result).toEqual({ upload_url: 'https://vk.com/upload' });
    });

    it('should save photo', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: [{ id: 100 }] }),
        });

        const result = await vk.photosSaveMessagesPhoto('PHOTO', '1', 'HASH');
        expect(result).toEqual([{ id: 100 }]);
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('PHOTO');
    });

    it('should get doc upload server', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: { upload_url: 'https://vk.com/doc' } }),
        });

        const result = await vk.docsGetMessagesUploadServer(12345, 'doc');
        expect(result).toEqual({ upload_url: 'https://vk.com/doc' });
    });

    it('should save doc', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: { id: 200 } }),
        });

        const result = await vk.docsSave('FILE123', 'MyDoc', 'tag1,tag2');
        expect(result).toEqual({ id: 200 });
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('file=FILE123&title=MyDoc&tags=tag1%2Ctag2&access_token=test-token');
    });

    it('should answer message_event through the documented method with peer_id', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ response: 1 }),
        });

        await vk.sendMessageEvent(12345, 'event-1', { type: 'show_snackbar', text: 'Готово' }, 77);

        expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(
            'https://api.vk.ru/method/messages.sendMessageEventAnswer',
        );
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('user_id=12345');
        expect(body).toContain('event_id=event-1');
        expect(body).toContain('peer_id=77');
        expect(body).toContain('event_data=');
    });

    it('should reject non-numeric message_event ids and event_data over 1000 characters', async () => {
        await expect(
            vk.sendMessageEvent('domain', 'event-1', undefined, 'peer'),
        ).resolves.toBeNull();
        await expect(
            vk.sendMessageEvent(1, 'event-1', { type: 'show_snackbar', text: 'x'.repeat(1001) }, 1),
        ).resolves.toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    // === Ошибки ===
    it('should return null on API error', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ error: { error_code: 100 } }),
        });

        const result = await vk.messagesSend(12345, 'Hi');
        expect(result).toBeNull();
        expect(appContext.logError).toHaveBeenCalled();
    });

    it('should return null if no token', async () => {
        appContext.appConfig.tokens.vk = {};
        const localVk = new VkRequest(appContext);
        const result = await localVk.messagesSend(12345, 'Hi');
        expect(result).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    // === upload (наследуется, но проверим) ===
    it('should upload file with FormData', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ file: 'doc123' }),
        });

        const result = await vk.upload('https://vk.com/upload', 'test.pdf');
        expect(result).toEqual({ file: 'doc123' });
        expect(global.fetch).toHaveBeenCalledWith(
            'https://vk.com/upload',
            expect.objectContaining({
                body: expect.any(FormData),
            }),
        );
    });

    it('v2/bulk_upload: отправляет file1 и собирает photo из files.file1', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                files: { file1: { sha: '7e3f', secret: '-179' } },
                hash: 'bd59',
                server: 999,
            }),
        });
        const result = await vk.upload(
            'https://pu.vk.com/gu/photo/v2/bulk_upload?token=secret',
            'photo.jpg',
            'photo',
        );
        expect(result).toMatchObject({
            photo: '7e3f_-179',
            hash: 'bd59',
            server: 999,
        });
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as FormData;
        expect(body.has('file1')).toBe(true);
        expect(body.has('photo')).toBe(false);
    });

    it('старый формат upload с photo остаётся без изменений', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ photo: 'photo-data', server: 1, hash: 'hash' }),
        });
        const result = await vk.upload('https://vk.com/upload', 'photo.jpg', 'photo');
        expect(result).toEqual({ photo: 'photo-data', server: 1, hash: 'hash' });
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as FormData;
        expect(body.has('photo')).toBe(true);
    });

    it('v2/bulk_upload: повторяет загрузку после ошибки VK 6 и сохраняет файл', async () => {
        jest.useFakeTimers();
        try {
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ error: { error_code: 6 } }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({
                        files: { file1: { sha: '7e3f', secret: '-179' } },
                        hash: 'bd59',
                        server: 999,
                    }),
                });
            const pending = vk.upload(
                'https://pu.vk.com/gu/photo/v2/bulk_upload?token=secret',
                'photo.jpg',
                'photo',
            );
            await jest.runAllTimersAsync();
            await expect(pending).resolves.toMatchObject({
                photo: '7e3f_-179',
                hash: 'bd59',
                server: 999,
            });
            expect(global.fetch).toHaveBeenCalledTimes(2);
            const bodies = (global.fetch as jest.Mock).mock.calls.map(
                (call) => call[1]?.body as FormData,
            );
            expect(bodies.every((body) => body.has('file1'))).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    it.each([6, 9])('повторяет запрос после ошибки VK %i с тем же телом', async (errorCode) => {
        jest.useFakeTimers();
        try {
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ error: { error_code: errorCode } }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ response: 42 }),
                });
            const pending = vk.messagesSend(12345, 'Hi');
            await jest.runAllTimersAsync();
            await expect(pending).resolves.toEqual({ response: 42 });
            expect(global.fetch).toHaveBeenCalledTimes(2);
            const calls = (global.fetch as jest.Mock).mock.calls;
            expect(calls[1]?.[1]?.body).toBe(calls[0]?.[1]?.body);
        } finally {
            jest.useRealTimers();
        }
    });

    it('отличает явный отказ по вложению от прочих ошибок запроса', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ error: { error_code: 100, error_msg: 'invalid attachment' } }),
        });
        await expect(vk.messagesSend(12345, 'Hi')).resolves.toBeNull();
        expect(vk.isLastRequestRejected()).toBe(true);

        (global.fetch as jest.Mock).mockResolvedValueOnce(
            new Response('{"error":{"error_code":100,"error_msg":"attachment not found"}}', {
                status: 400,
            }),
        );
        await expect(vk.messagesSend(12345, 'Hi')).resolves.toBeNull();
        expect(vk.isLastRequestRejected()).toBe(true);

        (global.fetch as jest.Mock).mockResolvedValueOnce(
            new Response('{"error":{"error_code":100}}', { status: 400 }),
        );
        await expect(vk.messagesSend(12345, 'Hi')).resolves.toBeNull();
        expect(vk.isLastRequestRejected()).toBe(false);

        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                error: { error_code: 5, error_msg: 'User authorization failed' },
            }),
        });
        await expect(vk.messagesSend(12345, 'Hi')).resolves.toBeNull();
        expect(vk.isLastRequestRejected()).toBe(false);

        (global.fetch as jest.Mock).mockResolvedValueOnce(
            new Response('Bad Gateway', { status: 502 }),
        );
        await expect(vk.messagesSend(12345, 'Hi')).resolves.toBeNull();
        expect(vk.isLastRequestRejected()).toBe(false);

        (global.fetch as jest.Mock).mockRejectedValueOnce(new TypeError('fetch failed'));
        await expect(vk.messagesSend(12345, 'Hi')).resolves.toBeNull();
        expect(vk.isLastRequestRejected()).toBe(false);
    });

    it('не считает отказом исчерпанный повтор лимита VK 6/9', async () => {
        jest.useFakeTimers();
        try {
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ error: { error_code: 9 } }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ error: { error_code: 9 } }),
                });
            const pending = vk.messagesSend(12345, 'Hi');
            await jest.runAllTimersAsync();
            await expect(pending).resolves.toBeNull();
            expect(vk.isLastRequestRejected()).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });
});
