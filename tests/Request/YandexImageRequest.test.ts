global.fetch = jest.fn();

jest.mock('../../src/utils', () => ({
    ...jest.requireActual('../../src/utils'),
    fread: jest.fn().mockReturnValue({ data: new Uint8Array([1, 2, 3]), success: true }),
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
import { YandexImageRequest } from '../../src/plugins';

const appContext = new AppContext();
appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });

describe('YandexImageRequest', () => {
    let imageApi: YandexImageRequest;

    beforeEach(() => {
        appContext.appConfig.tokens.alisa = { token: 'oauth-token' };
        imageApi = new YandexImageRequest(null, 'skill-123', appContext);
        (global.fetch as jest.Mock).mockClear();
    });

    it('should check storage quota', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                images: { quota: { total: 1073741824, used: 1024 } },
            }),
        });

        const quota = await imageApi.checkOutPlace();
        expect(quota).toEqual({ total: 1073741824, used: 1024 });
    });

    it('should upload image from URL', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                image: { id: 'img-1', origUrl: 'https://example.com/img.jpg' },
            }),
        });

        const result = await imageApi.downloadImageUrl('https://example.com/img.jpg');
        expect(result).toEqual({ id: 'img-1', origUrl: 'https://example.com/img.jpg' });
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('/skills/skill-123/images'),
            expect.objectContaining({
                body: expect.stringContaining('https://example.com/img.jpg'),
            }),
        );
    });

    it('should upload image from file', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                image: { id: 'img-2', size: 1024 },
            }),
        });

        const result = await imageApi.downloadImageFile('/path/to/image.jpg');
        expect(result).toEqual({ id: 'img-2', size: 1024 });
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('/skills/skill-123/images'),
            expect.objectContaining({
                body: expect.any(FormData),
            }),
        );
    });

    it('should delete image', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ result: 'ok' }),
        });

        const result = await imageApi.deleteImage('img-1');
        expect(result).toBe('ok');
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('/skills/skill-123/images/img-1'),
            expect.objectContaining({ method: 'DELETE' }),
        );
    });
});

describe('YandexImageRequest: сегмент пути навыка', () => {
    it('skill_id «..» отклоняется до сетевого запроса', async () => {
        const api = new YandexImageRequest(null, '..', appContext);
        (global.fetch as jest.Mock).mockClear();

        await expect(api.downloadImageUrl('https://example.com/img.jpg')).rejects.toThrow(
            'Недопустимый идентификатор',
        );
        expect(global.fetch).not.toHaveBeenCalled();
    });
});
