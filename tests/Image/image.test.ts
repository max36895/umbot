import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getImage, AppContext } from '../../src';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const appContext = new AppContext();
appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
describe('image', () => {
    it('отбрасывает недоступный путь и битый URL, сохраняет явный токен', () => {
        expect(getImage(appContext, './absent.png', 'title')).toBeNull();
        expect(getImage(appContext, 'https://', 'title')).toBeNull();
        expect(getImage(appContext, './absent.png', 'title', '', null, true)?.imageToken).toBe(
            './absent.png',
        );
    });

    it('Image init', () => {
        expect(getImage(appContext, '', '')).toBe(null);

        let image = getImage(appContext, 'test', 'title');
        expect(image?.title).toEqual('title');
        expect(image?.desc).toEqual('');
        expect(image?.imageDir === null).toBe(true);
        expect(image?.imageToken).toEqual('test');

        image = getImage(appContext, 'test', 'title', 'desc');
        expect(image?.desc).toEqual('desc');
        image = getImage(appContext, 'https://google.com/image.png', 'title', 'desc');
        expect(image?.imageToken).toBeNull();
        expect(image?.imageDir).toBe('https://google.com/image.png');
        image = getImage(appContext, 'test', 'title', 'desc', 'btn');
        expect(image?.button?.buttons[0]!.title).toEqual('btn');
        expect(image?.button?.buttons[0]!.url === null).toBe(true);
        image = getImage(appContext, 'test', 'title', 'desc', {
            title: 'btn',
            url: 'https://google.com',
        });
        expect(image?.button?.buttons[0]!.title).toEqual('btn');
        expect(image?.button?.buttons[0]!.url).toEqual('https://google.com');
    });

    it('Image init isToken', () => {
        const image = getImage(
            appContext,
            'https://google.com/image.png',
            'title',
            'desc',
            null,
            true,
        );
        expect(image?.imageToken).toEqual('https://google.com/image.png');
        expect(image?.imageDir).toBeNull();
    });

    it('существующий локальный файл попадает в imageDir, а не в imageToken', async () => {
        const dir = createTestDir('image');
        const filePath = join(dir, 'picture.png');
        writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        try {
            const image = getImage(appContext, filePath, 'title');
            expect(image?.imageDir).toBe(filePath);
            expect(image?.imageToken).toBeNull();
        } finally {
            await removeTestDir(dir);
        }
    });
});
