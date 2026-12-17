import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppContext, BaseBotController, Card } from '../../../src';
import { SmartAppCard } from '../../../src/plugins';
import { createTestDir, removeTestDir } from '../../helpers/tmpDir';

describe('SmartApp Card', () => {
    it('формирует actions массивом и не отправляет пустые обязательные тексты', async () => {
        const context = new AppContext();
        context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        const card = new Card(context);
        card.addImage('https://example.com/image.jpg', '', '', {
            title: 'Открыть',
            payload: 'open' as unknown as object,
        });

        const result = await card.getCards(
            SmartAppCard.cardProcessing,
            new BaseBotController(context),
        );
        const item = result?.card?.cells?.[0];

        expect(item?.left?.texts?.title.text).toBe('Открыть');
        expect(item?.left).not.toHaveProperty('label');
        expect(item?.left).not.toHaveProperty('icon_and_value');
        expect(item?.actions).toEqual([expect.objectContaining({ text: 'Открыть' })]);
    });

    it('не отправляет локальный путь как URL и использует подпись deep-link разработчика', async () => {
        const dir = createTestDir('smartapp-card');
        const localImage = join(dir, 'image.jpg');
        writeFileSync(localImage, Buffer.from([0xff, 0xd8, 0xff]));
        try {
            const context = new AppContext();
            context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const card = new Card(context);
            card.isOne = true;
            card.addImage(localImage, '', '', {
                title: 'Сайт',
                url: 'https://example.com',
            });

            const result = await card.getCards(
                SmartAppCard.cardProcessing,
                new BaseBotController(context),
            );
            const cells = result?.card?.cells ?? [];

            expect(cells).not.toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'image_cell_view' })]),
            );
            expect(JSON.stringify(cells)).not.toContain('image.jpg');
            const buttonCell = cells.find((cell) =>
                Array.isArray((cell.content as { actions?: unknown }).actions),
            );
            expect(buttonCell?.content).toEqual(
                expect.objectContaining({
                    text: 'Сайт',
                    actions: [
                        {
                            type: 'deep_link',
                            deep_link:
                                'https://example.com?utm_source=umbot&utm_medium=cpc&utm_campaign=phone',
                        },
                    ],
                }),
            );
        } finally {
            await removeTestDir(dir);
        }
    });
});
