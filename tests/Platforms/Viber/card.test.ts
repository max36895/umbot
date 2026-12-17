import { AppContext, BotController, type IImageType } from '../../../src';
import { ViberCard } from '../../../src/plugins';

/**
 * Частичные изображения: cardProcessing читает только заданные поля,
 * отсутствующие imageToken/desc остаются undefined, как и в рантайме.
 */
function partialImages(images: Partial<IImageType>[]): IImageType[] {
    return images as IImageType[];
}

class TestController extends BotController {
    action(): void {
        return;
    }
}

describe('Viber Card', () => {
    it('пропускает локальные файлы вместо создания пустых ячеек', () => {
        const appContext = new AppContext();
        const logWarn = jest.fn();
        appContext.setLogger({ warn: logWarn, error: () => {}, log: () => {} });
        const controller = new TestController(appContext);

        const result = ViberCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: partialImages([
                    { imageDir: 'C:\\private\\image.jpg', title: 'Локальная' },
                    { imageDir: 'https://example.com/image.jpg', title: 'Публичная' },
                ]),
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );

        expect(Array.isArray(result)).toBe(false);
        expect(result).toEqual(expect.objectContaining({ Image: 'https://example.com/image.jpg' }));
        expect(logWarn).toHaveBeenCalledWith(
            expect.stringContaining('Локальные изображения'),
            undefined,
        );
    });

    it('предупреждает при сокращении галереи до шести карточек', () => {
        const appContext = new AppContext();
        const logWarn = jest.fn();
        appContext.setLogger({ warn: logWarn, error: () => {}, log: () => {} });
        const controller = new TestController(appContext);
        const images = Array.from({ length: 7 }, (_, index) => ({
            imageDir: `https://example.com/${index}.jpg`,
        }));

        const result = ViberCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: partialImages(images),
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );

        expect(result).toHaveLength(6);
        expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('6 карточками'), undefined);
    });

    it('сохраняет заголовок и описание карточки без кнопки', () => {
        // Регрессия: Text заполнялся только в ветке с кнопкой, и карточка
        // с ActionType 'none' молча теряла title/description.
        const appContext = new AppContext();
        appContext.setLogger({ warn: () => {}, error: () => {}, log: () => {} });
        const controller = new TestController(appContext);

        const result = ViberCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: partialImages([
                    {
                        imageDir: 'https://example.com/image.jpg',
                        title: 'Заголовок',
                        desc: 'Описание',
                    },
                ]),
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );

        expect(result).toEqual(
            expect.objectContaining({
                ActionType: 'none',
                Text: expect.stringContaining('Заголовок'),
            }),
        );
        expect((result as { Text: string }).Text).toContain('Описание');
    });

    it('не добавляет пустой Text карточке без кнопки и без текста', () => {
        const appContext = new AppContext();
        appContext.setLogger({ warn: () => {}, error: () => {}, log: () => {} });
        const controller = new TestController(appContext);

        const result = ViberCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: partialImages([{ imageDir: 'https://example.com/image.jpg' }]),
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );

        expect(result).toEqual(expect.objectContaining({ ActionType: 'none' }));
        expect((result as { Text?: string }).Text).toBeUndefined();
    });

    it('в галерее передаёт заголовок и описание карточки только первой ячейке', () => {
        const appContext = new AppContext();
        appContext.setLogger({ warn: () => {}, error: () => {}, log: () => {} });
        const controller = new TestController(appContext);

        const result = ViberCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: partialImages([
                    { imageDir: 'https://example.com/1.jpg' },
                    { imageDir: 'https://example.com/2.jpg' },
                ]),
                buttons: controller.buttons,
                title: 'Каталог',
                description: 'Список',
            },
            controller,
        );

        expect(Array.isArray(result)).toBe(true);
        const cards = result as Array<{ Text?: string }>;
        expect(cards).toHaveLength(2);
        expect(cards[0]?.Text).toContain('Каталог');
        expect(cards[0]?.Text).toContain('Список');
        expect(cards[1]?.Text).toBeUndefined();
    });
});
