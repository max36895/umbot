import { BotController, ICardInfo, type IImageType } from '../../../src';
import { TelegramCard, TelegramRequest, type ITelegramResultContent } from '../../../src/plugins';
import { getPlatformRequestData } from '../../../src/plugins/platforms/Base/utils';

/**
 * Частичные изображения: cardProcessing читает только заданные поля,
 * отсутствующие imageToken/imageDir остаются undefined, как и в рантайме.
 */
function partialImages(images: Partial<IImageType>[]): IImageType[] {
    return images as IImageType[];
}

// Мокаем утилиты isFile для getImageInDB
jest.mock('../../../src/utils/standard/util', () => ({
    ...jest.requireActual('../../../src/utils/standard/util'),
    isFile: jest.fn().mockResolvedValue(true),
}));

class TestController extends BotController {
    action(): void {
        return;
    }
}

describe('Telegram Card', () => {
    let controller: TestController;

    beforeEach(() => {
        const appContext = new (jest.requireActual('../../../src').AppContext)();
        appContext.appConfig.tokens.telegram = {
            token: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
        };
        // Заглушка логгера: cardProcessing пишет предупреждения о молчаливом
        // усечении медиа-группы, и без заглушки они сыпятся в консоль после тестов
        appContext.setLogger({
            log: () => {},
            warn: () => {},
            error: () => {},
        });
        controller = new TestController(appContext);
        controller.userId = 12345;
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('cardProcessing', () => {
        it('возвращает null для пустого массива изображений', async () => {
            const cardInfo: ICardInfo = {
                usedGallery: false,
                images: [],
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).toBeNull();
        });

        it('возвращает null для одиночного изображения (отправляется через sendPhoto внутри)', async () => {
            const sendPhotoSpy = jest
                .spyOn(TelegramRequest.prototype, 'sendPhoto')
                .mockResolvedValue({
                    ok: true,
                    result: {
                        message_id: 100,
                        photo: [
                            { file_id: 'small', width: 100, height: 100 },
                            { file_id: 'large', width: 800, height: 600 },
                        ],
                    } as never,
                });

            const cardInfo: ICardInfo = {
                usedGallery: false,
                images: partialImages([{ imageToken: 'cached_photo_id', desc: 'Одно фото' }]),
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            // Для одного изображения cardProcessing возвращает null,
            // т.к. sendPhoto вызывается внутри, а не через sendMediaGroup
            expect(result).toBeNull();
            expect(sendPhotoSpy).toHaveBeenCalledWith(12345, 'cached_photo_id', 'Одно фото', null);
        });

        it('отправляет callback-карточку в исходный групповой чат', async () => {
            getPlatformRequestData<{ chatId?: number }>(controller, 'telegram').chatId = -100500;
            const sendPhotoSpy = jest
                .spyOn(TelegramRequest.prototype, 'sendPhoto')
                .mockResolvedValue({ ok: true, result: null });

            await TelegramCard.cardProcessing(
                {
                    usedGallery: false,
                    images: partialImages([{ imageToken: 'cached_photo_id', desc: 'Фото' }]),
                    buttons: controller.buttons,
                    title: null,
                    description: null,
                },
                controller,
            );

            expect(sendPhotoSpy).toHaveBeenCalledWith(-100500, 'cached_photo_id', 'Фото', null);
        });

        it('протактивная отправка: фото уходит адресату send(), а не чату входящего запроса', async () => {
            getPlatformRequestData<{ chatId?: number }>(controller, 'telegram').chatId = -100500;
            controller.platformOptions.isProactive = true;
            const sendPhotoSpy = jest
                .spyOn(TelegramRequest.prototype, 'sendPhoto')
                .mockResolvedValue({ ok: true, result: null });

            await TelegramCard.cardProcessing(
                {
                    usedGallery: false,
                    images: partialImages([{ imageToken: 'cached_photo_id', desc: 'Фото' }]),
                    buttons: controller.buttons,
                    title: null,
                    description: null,
                },
                controller,
            );

            // controller.userId — адресат, которого подставляет BasePlatform.send()
            expect(sendPhotoSpy).toHaveBeenCalledWith(12345, 'cached_photo_id', 'Фото', null);
        });

        it('протактивная отправка URL-картинки: sendPhoto уходит адресату send()', async () => {
            getPlatformRequestData<{ chatId?: number }>(controller, 'telegram').chatId = -100500;
            controller.platformOptions.isProactive = true;
            const sendPhotoSpy = jest
                .spyOn(TelegramRequest.prototype, 'sendPhoto')
                .mockResolvedValue({
                    ok: true,
                    result: {
                        message_id: 100,
                        photo: [{ file_id: 'f1', width: 100, height: 100 }],
                    } as never,
                });

            await TelegramCard.cardProcessing(
                {
                    usedGallery: false,
                    images: partialImages([
                        { imageDir: 'https://example.com/pic.jpg', desc: 'Фото' },
                    ]),
                    buttons: controller.buttons,
                    title: null,
                    description: null,
                },
                controller,
            );

            expect(sendPhotoSpy).toHaveBeenCalledWith(
                12345,
                'https://example.com/pic.jpg',
                'Фото',
                null,
            );
        });

        it('возвращает массив ITelegramMedia для нескольких изображений', async () => {
            const cardInfo: ICardInfo = {
                usedGallery: true,
                images: partialImages([
                    { imageToken: 'file_id_1', desc: 'Фото 1' },
                    { imageToken: 'file_id_2', desc: 'Фото 2' },
                    { imageToken: 'file_id_3', desc: 'Фото 3' },
                ]),
                buttons: controller.buttons,
                title: 'Галерея',
                description: 'Описание галереи',
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).not.toBeNull();
            expect(result).toHaveLength(3);
            expect(result![0]).toEqual({
                type: 'photo',
                media: 'file_id_1',
                caption: 'Галерея\nФото 1',
            });
            expect(result![1]).toEqual({
                type: 'photo',
                media: 'file_id_2',
                caption: 'Фото 2',
            });
        });

        it('ограничивает количество элементов до 10', async () => {
            const images = Array.from({ length: 15 }, (_, i) => ({
                imageToken: `file_id_${i}`,
                desc: `Фото ${i + 1}`,
            }));

            const cardInfo: ICardInfo = {
                usedGallery: true,
                images: partialImages(images),
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).not.toBeNull();
            expect(result).toHaveLength(10);
        });

        it('обрезает caption до 1024 символов для нескольких изображений', async () => {
            const longDesc = 'a'.repeat(2000);
            const cardInfo: ICardInfo = {
                usedGallery: true,
                images: partialImages([
                    { imageToken: 'file_id_1', desc: longDesc },
                    { imageToken: 'file_id_2', desc: 'Короткое описание' },
                ]),
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).not.toBeNull();
            expect(result).toHaveLength(2);
            // Text.resize(longDesc, 1024) = 1021 символ + «...».
            expect(result![0]!.caption).toBe(`${'a'.repeat(1021)}...`);
            expect(result![0]!.caption).toHaveLength(1024);
        });

        it('обрабатывает изображения с imageDir (attach://)', async () => {
            const cardInfo: ICardInfo = {
                usedGallery: true,
                images: partialImages([
                    { imageDir: '/local/path/img.jpg', desc: 'Локальное фото' },
                    { imageToken: 'file_id_remote', desc: 'Удалённое фото' },
                    { imageToken: 'file_id_3', desc: 'Ещё фото' },
                ]),
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).not.toBeNull();
            expect(result).toHaveLength(3);
            expect(result![0]!.media).toBe('attach:///local/path/img.jpg');
            expect(result![1]!.media).toBe('file_id_remote');
            expect(result![2]!.media).toBe('file_id_3');
        });

        it('использует URL из imageDir напрямую в media group', async () => {
            const result = await TelegramCard.cardProcessing(
                {
                    usedGallery: true,
                    images: partialImages([
                        { imageDir: 'https://example.com/one.jpg', desc: 'One' },
                        { imageDir: 'https://example.com/two.jpg', desc: 'Two' },
                    ]),
                    buttons: controller.buttons,
                    title: null,
                    description: null,
                    showOne: false,
                },
                controller,
            );

            expect(result?.map((item) => item.media)).toEqual([
                'https://example.com/one.jpg',
                'https://example.com/two.jpg',
            ]);
        });

        it('пропускает изображения без imageDir и imageToken (если осталось >= 2)', async () => {
            const cardInfo: ICardInfo = {
                usedGallery: true,
                images: partialImages([
                    {},
                    { imageToken: 'valid_id_1', desc: 'Валидное 1' },
                    { imageToken: 'valid_id_2', desc: 'Валидное 2' },
                ]),
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).not.toBeNull();
            expect(result).toHaveLength(2);
            expect(result![0]!.media).toBe('valid_id_1');
            expect(result![1]!.media).toBe('valid_id_2');
        });

        it('снимает префикс attach:// при отправке единственного локального файла через sendPhoto', async () => {
            // Регрессия: если из галереи после фильтрации оставался один локальный
            // файл, в sendPhoto уходила строка attach://path — Telegram трактовал её
            // как file_id и отбивал запрос, картинка терялась.
            const sendPhotoSpy = jest
                .spyOn(TelegramRequest.prototype, 'sendPhoto')
                .mockResolvedValue({
                    ok: true,
                    // Тело ответа не используется: тест проверяет аргументы sendPhoto.
                    result: {} as unknown as ITelegramResultContent,
                });
            const cardInfo: ICardInfo = {
                usedGallery: true,
                images: partialImages([
                    {} as never,
                    { imageDir: '/local/path/img.jpg', desc: 'Локальное фото' },
                ]),
                buttons: controller.buttons,
                title: null,
                description: null,
            };

            const result = await TelegramCard.cardProcessing(cardInfo, controller);

            expect(result).toBeNull();
            expect(sendPhotoSpy).toHaveBeenCalledWith(
                12345,
                '/local/path/img.jpg',
                'Локальное фото',
                null,
            );
        });
    });
});

describe('Telegram Card: кнопки, подписи и текст без изображений', () => {
    let controller: TestController;

    beforeEach(() => {
        const appContext = new (jest.requireActual('../../../src').AppContext)();
        appContext.appConfig.tokens.telegram = {
            token: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
        };
        appContext.setLogger({
            log: () => {},
            warn: () => {},
            error: () => {},
        });
        controller = new TestController(appContext);
        controller.userId = 12345;
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('карточка без изображений уходит одним сообщением с заголовком, описанием и кнопкой карточки', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addButton('Купить');
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: partialImages([
                    { title: 'Товар 1', desc: 'Описание 1' },
                    { title: 'Товар 2' },
                ]),
                buttons: controller.card.button,
                title: 'Каталог',
                description: 'Список',
            },
            controller,
        );
        expect(result).toBeNull();
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const [chatId, text, params] = sendMessage.mock.calls[0] as [
            unknown,
            string,
            { reply_markup?: string } | null,
        ];
        expect(chatId).toBe(12345);
        expect(text).toBe('Каталог\n\nСписок\n\nТовар 1\nОписание 1\n\nТовар 2');
        expect(params?.reply_markup).toContain('Купить');
    });

    it('галерея с общей кнопкой отправляет кнопку отдельным сообщением и возвращает медиагруппу', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addButton('Купить');
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: partialImages([
                    { imageToken: 'file_1', title: 'Фото 1', desc: 'Описание 1' },
                    { imageToken: 'file_2', title: 'Фото 2' },
                ]),
                buttons: controller.card.button,
                title: 'Каталог',
                description: 'Список',
            },
            controller,
        );
        expect(result).toHaveLength(2);
        expect(result?.[0]?.caption).toBe('Фото 1\nОписание 1');
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const [, text, params] = sendMessage.mock.calls[0] as [
            unknown,
            string,
            { reply_markup?: string } | null,
        ];
        expect(text).toBe('Каталог\nСписок');
        expect(params?.reply_markup).toContain('Купить');
    });

    it('элементы списка с собственными кнопками уходят по одному сообщению с фото', async () => {
        const sendPhoto = jest
            .spyOn(TelegramRequest.prototype, 'sendPhoto')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addImage('file_item_1', 'Товар 1', 'Описание 1', 'Купить 1');
        controller.card.addImage('file_item_2', 'Товар 2', 'Описание 2', 'Купить 2');
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: controller.card.images,
                buttons: controller.card.button,
                title: null,
                description: null,
            },
            controller,
        );
        expect(result).toBeNull();
        expect(sendPhoto).toHaveBeenCalledTimes(2);
        expect(
            (sendPhoto.mock.calls[0]?.[3] as { reply_markup?: string } | null)?.reply_markup,
        ).toContain('Купить 1');
        expect(
            (sendPhoto.mock.calls[1]?.[3] as { reply_markup?: string } | null)?.reply_markup,
        ).toContain('Купить 2');
    });

    it('одиночное фото берёт заголовок, описание и кнопку карточки', async () => {
        const sendPhoto = jest
            .spyOn(TelegramRequest.prototype, 'sendPhoto')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addButton('Купить');
        await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: true,
                images: partialImages([{ imageToken: 'photo_id' }]),
                buttons: controller.card.button,
                title: 'Товар',
                description: 'Описание',
            },
            controller,
        );
        expect(sendPhoto).toHaveBeenCalledWith(
            12345,
            'photo_id',
            'Товар\nОписание',
            expect.objectContaining({ reply_markup: expect.stringContaining('Купить') as string }),
        );
    });

    it('элемент без изображения с собственной кнопкой уходит текстом с клавиатурой', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addImage(null, 'Товар', 'Описание', 'Купить');
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: controller.card.images,
                buttons: controller.card.button,
                title: null,
                description: null,
            },
            controller,
        );
        expect(result).toBeNull();
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const [, text, params] = sendMessage.mock.calls[0] as [
            unknown,
            string,
            { reply_markup?: string } | null,
        ];
        expect(text).toBe('Товар\nОписание');
        expect(params?.reply_markup).toContain('Купить');
    });

    it('медиагруппа без общей кнопки переносит заголовок и описание карточки в первую подпись', async () => {
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: partialImages([{ imageToken: 'file_1' }, { imageToken: 'file_2' }]),
                buttons: controller.buttons,
                title: 'Каталог',
                description: 'Список',
            },
            controller,
        );
        expect(result).toHaveLength(2);
        expect(result?.[0]?.caption).toBe('Каталог\nСписок');
        expect(result?.[1]?.caption).toBe('');
    });

    it('длинный список карточек без изображений не обрезается по лимиту медиагруппы', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        const images = Array.from({ length: 12 }, (_, index) => ({
            title: `Элемент ${index + 1}`,
        }));
        await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: partialImages(images),
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const text = sendMessage.mock.calls[0]?.[1] as string;
        expect(text).toContain('Элемент 1');
        expect(text).toContain('Элемент 12');
    });

    it('длинный текст карточки разбивается на несколько сообщений в пределах 4096 символов', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: partialImages([{ title: 'А'.repeat(3000) }, { title: 'Б'.repeat(3000) }]),
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );
        expect(sendMessage).toHaveBeenCalledTimes(2);
        for (const call of sendMessage.mock.calls) {
            expect((call[1] as string).length).toBeLessThanOrEqual(4096);
        }
    });

    it('пустой последний элемент не забирает общую кнопку карточки', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        const sendPhoto = jest
            .spyOn(TelegramRequest.prototype, 'sendPhoto')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addButton('Общая');
        controller.card.addImage('file_own', 'Товар 1', 'Описание', 'Своя');
        controller.card.addImage(null, 'Товар 2', 'Описание');
        controller.card.addImage(null); // пустой элемент пропускается
        await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: controller.card.images,
                buttons: controller.card.button,
                title: null,
                description: null,
            },
            controller,
        );
        expect(sendPhoto).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const text = sendMessage.mock.calls[0]?.[1] as string;
        const params = sendMessage.mock.calls[0]?.[2] as { reply_markup?: string } | null;
        expect(text).toBe('Товар 2\nОписание');
        expect(params?.reply_markup).toContain('Общая');
    });

    it('глобальная клавиатура прикрепляется к свободному элементу списка, а не теряется', async () => {
        const sendPhoto = jest
            .spyOn(TelegramRequest.prototype, 'sendPhoto')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.buttons.addBtn('Глобальная');
        controller.card.addImage('file_1', 'Товар 1', 'Описание');
        controller.card.addImage('file_2', 'Товар 2', 'Описание', 'Своя');
        await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: controller.card.images,
                buttons: controller.card.button,
                title: null,
                description: null,
            },
            controller,
        );
        expect(sendPhoto).toHaveBeenCalledTimes(2);
        const firstParams = sendPhoto.mock.calls[0]?.[3] as { reply_markup?: string } | null;
        expect(firstParams?.reply_markup).toContain('Глобальная');
        const secondParams = sendPhoto.mock.calls[1]?.[3] as { reply_markup?: string } | null;
        expect(secondParams?.reply_markup).toContain('Своя');
    });

    it('глобальная клавиатура при медиагруппе уходит отдельным сообщением с заголовком карточки', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.buttons.addBtn('Глобальная');
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: partialImages([
                    { imageToken: 'file_1', title: 'Фото 1' },
                    { imageToken: 'file_2', title: 'Фото 2' },
                ]),
                buttons: controller.card.button,
                title: 'Каталог',
                description: 'Список',
            },
            controller,
        );
        expect(result).toHaveLength(2);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const [, text, params] = sendMessage.mock.calls[0] as [
            unknown,
            string,
            { reply_markup?: string } | null,
        ];
        expect(text).toBe('Каталог\nСписок');
        expect(params?.reply_markup).toContain('Глобальная');
        // Заголовок уже отправлен отдельным сообщением — в подписях не дублируется.
        expect(result?.[0]?.caption).toBe('Фото 1');
    });

    it('текстовый список >10 с собственной кнопкой не обрезается по лимиту медиагруппы', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        for (let i = 1; i <= 12; i++) {
            controller.card.addImage(null, `Элемент ${i}`, '', i === 1 ? 'Своя' : null);
        }
        await TelegramCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: controller.card.images,
                buttons: controller.card.button,
                title: null,
                description: null,
            },
            controller,
        );
        // Элемент с собственной кнопкой уводит список в поштучную отправку,
        // но лимит 10 из sendMediaGroup к отдельным сообщениям не применяется.
        expect(sendMessage).toHaveBeenCalledTimes(12);
        expect(sendMessage.mock.calls[11]?.[1]).toContain('Элемент 12');
    });

    it('сообщение с общей кнопкой не дублирует подпись первого фото в галерее', async () => {
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: { message_id: 1 } } as never);
        controller.card.addButton('Общая');
        controller.card.addImage('file_1', 'Фото 1', 'Описание 1');
        controller.card.addImage('file_2', 'Фото 2', 'Описание 2');
        const result = await TelegramCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: controller.card.images,
                buttons: controller.card.button,
                title: null,
                description: null,
            },
            controller,
        );
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const [, text, params] = sendMessage.mock.calls[0] as [
            unknown,
            string,
            { reply_markup?: string } | null,
        ];
        expect(text).toBe('Фото 1\nОписание 1');
        expect(params?.reply_markup).toContain('Общая');
        expect(result).toHaveLength(2);
        expect(result?.[0]?.caption).toBe('');
        expect(result?.[1]?.caption).toBe('Фото 2\nОписание 2');
    });
});
